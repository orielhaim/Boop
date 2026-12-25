package app.boop.plugins

import android.net.Uri
import androidx.media3.common.C
import androidx.media3.common.PlaybackException
import androidx.media3.datasource.BaseDataSource
import androidx.media3.datasource.DataSourceException
import androidx.media3.datasource.DataSpec
import androidx.media3.common.util.UnstableApi
import java.io.IOException
import java.io.InterruptedIOException
import java.util.concurrent.ArrayBlockingQueue
import java.util.concurrent.ExecutionException
import java.util.concurrent.Future
import java.util.concurrent.ThreadPoolExecutor
import java.util.concurrent.TimeUnit

private const val MAX_NATIVE_READ_BYTES = 64 * 1024

private val nativeReads = ThreadPoolExecutor(
  2,
  4,
  30,
  TimeUnit.SECONDS,
  ArrayBlockingQueue(4),
  { task -> Thread(task, "BoopTorrentMediaRead").apply { isDaemon = true } },
  ThreadPoolExecutor.AbortPolicy(),
)

internal interface TorrentReaderBridge {
  fun size(token: String): Long
  fun open(token: String, position: Long, length: Long): Long
  fun read(readerId: Long, destination: ByteArray, offset: Int, length: Int): Int
  fun cancel(readerId: Long)
  /** Cancel any in-flight read and release its native handle. */
  fun close(readerId: Long)
}

private object JniTorrentReaderBridge : TorrentReaderBridge {
  override fun size(token: String) = TorrentNative.torrentStreamSize(token)
  override fun open(token: String, position: Long, length: Long) = TorrentNative.openReader(token, position, length)
  override fun read(readerId: Long, destination: ByteArray, offset: Int, length: Int) =
    TorrentNative.read(readerId, destination, offset, length)
  override fun cancel(readerId: Long) = TorrentNative.cancelReader(readerId)
  override fun close(readerId: Long) = TorrentNative.closeReader(readerId)
}

@androidx.annotation.OptIn(UnstableApi::class)
internal class TorrentManagedMediaDataSource(
  private val reader: TorrentReaderBridge = JniTorrentReaderBridge,
) : BaseDataSource(false) {
  private class ReaderSession(val uri: Uri, val id: Long?, var remaining: Long) {
    val scratch = ByteArray(minOf(remaining, MAX_NATIVE_READ_BYTES.toLong()).toInt())
    var reading = false
  }

  private var active: ReaderSession? = null

  @Synchronized
  override fun open(dataSpec: DataSpec): Long {
    close()
    transferInitializing(dataSpec)
    val uri = dataSpec.uri
    val token = uri.host
    if (
      uri.scheme != "boop-media" || token.isNullOrBlank() ||
      uri.userInfo != null || uri.port != -1 || uri.query != null || uri.fragment != null ||
      uri.path.orEmpty().let { it.isNotEmpty() && it != "/" }
    ) {
      throw IOException("Invalid managed media URI")
    }

    val size = reader.size(token)
    if (size < 0) throw IOException("Managed media size is unavailable")
    if (dataSpec.position > size) {
      throw DataSourceException(PlaybackException.ERROR_CODE_IO_READ_POSITION_OUT_OF_RANGE)
    }
    val available = size - dataSpec.position
    val length = dataSpec.length.takeUnless { it == C.LENGTH_UNSET.toLong() } ?: available
    val readable = minOf(length, available)
    val id = if (readable == 0L) null else {
      reader.open(token, dataSpec.position, dataSpec.length).takeIf { it > 0 }
        ?: throw IOException("Managed media lease is unavailable")
    }
    active = ReaderSession(uri, id, readable)
    transferStarted(dataSpec)
    return length
  }

  override fun read(buffer: ByteArray, offset: Int, length: Int): Int {
    if (length == 0) return 0
    if (offset < 0 || length < 0 || offset.toLong() + length > buffer.size) {
      throw IOException("Invalid managed media read buffer")
    }
    val session = synchronized(this) {
      val current = active ?: throw IOException("Managed media reader is closed")
      if (current.remaining == 0L) return C.RESULT_END_OF_INPUT
      if (current.reading) throw IOException("Concurrent media reads are unsupported")
      current.reading = true
      current
    }
    // Never hold the source lock while waiting for verified pieces. A close or
    // seek must be able to cancel this read without publishing stale bytes.
    try {
      val id = checkNotNull(session.id)
      val requested = minOf(length.toLong(), session.scratch.size.toLong(), session.remaining).toInt()
      val future = try {
        nativeReads.submit<Int> { reader.read(id, session.scratch, 0, requested) }
      } catch (error: java.util.concurrent.RejectedExecutionException) {
        throw IOException("Managed media reader is busy", error)
      }
      val count = awaitRead(id, future)
      synchronized(this) {
        if (active !== session) throw InterruptedIOException("Managed media reader was closed")
        if (count < 0) throw IOException("Managed media read failed (code $count)")
        if (count == 0) throw IOException("Managed media reader ended before the requested range")
        if (count > requested) throw IOException("Managed media reader returned an invalid byte count")
        session.scratch.copyInto(buffer, offset, 0, count)
        session.remaining -= count
        bytesTransferred(count)
      }
      return count
    } finally {
      synchronized(this) { session.reading = false }
    }
  }

  private fun awaitRead(id: Long, future: Future<Int>): Int = try {
    future.get()
  } catch (error: InterruptedException) {
    reader.cancel(id)
    future.cancel(true)
    Thread.currentThread().interrupt()
    throw InterruptedIOException("Managed media read was interrupted").apply { initCause(error) }
  } catch (error: ExecutionException) {
    throw IOException("Managed media read failed", error.cause)
  }

  @Synchronized
  override fun getUri(): Uri? = active?.uri

  @Synchronized
  override fun close() {
    val session = active ?: return
    active = null
    try {
      session.id?.let(reader::close)
    } finally {
      transferEnded()
    }
  }
}
