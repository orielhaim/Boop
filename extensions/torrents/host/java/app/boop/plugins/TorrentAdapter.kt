package app.boop.plugins

import android.content.Context
import android.net.Uri
import expo.modules.video.ManagedDataSourceRegistry
import java.io.File
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.Executors
import java.util.concurrent.atomic.AtomicLong
import org.json.JSONObject

internal object TorrentNative {
  @JvmStatic external fun version(): Int
  @JvmStatic external fun execute(root: String, scope: String, request: String): String
  @JvmStatic external fun openTorrentStream(root: String, scope: String, requestId: String, size: Long): String?
  @JvmStatic external fun openReader(token: String, position: Long, length: Long): Long
  @JvmStatic external fun torrentStreamSize(token: String): Long
  @JvmStatic external fun torrentStreamCompleted(token: String): Boolean
  @JvmStatic external fun read(readerId: Long, destination: ByteArray, offset: Int, length: Int): Int
  @JvmStatic external fun cancelReader(readerId: Long)
  @JvmStatic external fun closeReader(readerId: Long)
  @JvmStatic external fun closeTorrentStream(uri: String)
}

private data class ActiveTorrentRequest(val scope: String, val requestId: String)
private data class TorrentStreamLease(val scope: String, val requestId: String, val registration: AutoCloseable)

class TorrentAdapter : FeatureAdapter {
  private val commands = Any()
  private val activeRequests = ConcurrentHashMap<String, ActiveTorrentRequest>()
  private val streamLeases = ConcurrentHashMap<String, TorrentStreamLease>()
  private val retirement = Executors.newSingleThreadExecutor()
  private val retirementGeneration = AtomicLong()
  @Volatile private var scope: String? = null
  @Volatile private var retiring = false
  @Volatile private var filesDirectory: File? = null
  @Volatile private var nativeLoaded = false

  override fun load(context: Context): Int = synchronized(commands) {
    check(TorrentNative.version() == 1) { "Unsupported torrent adapter ABI" }
    filesDirectory = context.applicationContext.filesDir
    nativeLoaded = true
    1
  }

  override fun execute(context: Context, scope: String, request: String, access: FeatureAccess): String {
    require(request.length <= 725_000)
    val command = JSONObject(request)
    val operation = command.getString("kind")
    val requestId = command.optString("requestId")
    val allowBackground = operation == "start" && command.optBoolean("allowBackground", false)
    return synchronized(commands) {
      if (operation in setOf("resolve", "start")) {
        check(access.foreground && !retiring)
        check(this.scope == null || this.scope == scope)
        this.scope = scope
      }
      if (operation == "poll") {
        TorrentTransferJobs.pollOverride(scope, requestId)?.let {
          activeRequests.remove(requestKey(scope, requestId))
          return it
        }
      }
      if (operation == "shutdown") {
        revokeScope(context, scope)
        if (this.scope != scope) return """{"kind":"stopped"}"""
      }
      if (operation == "cancel" || operation == "stop") {
        TorrentTransferJobs.finish(context, scope, requestId)
      }

      if (this.scope != scope) {
        if (operation == "cancel" || operation == "stop") activeRequests.remove(requestKey(scope, requestId))
        return """{"kind":"stopped"}"""
      }

      val response = executeNative(scope, request)
      val resultKind = JSONObject(response).optString("kind")
      if (operation == "start" && allowBackground && !access.secureWindow &&
        resultKind in setOf("pending", "progress")
      ) {
        try {
          val root = File(requireNotNull(filesDirectory), "torrent-downloads").absolutePath
          TorrentTransferJobs.begin(context, scope, requestId, command.optLong("size", 0L)) { kind ->
            val control = JSONObject().put("kind", kind).put("requestId", requestId)
            TorrentNative.execute(root, scope, control.toString())
          }
        } catch (_: Exception) {
          // The foreground transfer remains usable; background admission is best-effort.
        }
      }

      when {
        operation in setOf("start", "resolve") && resultKind in setOf("pending", "progress") ->
          activeRequests[requestKey(scope, requestId)] = ActiveTorrentRequest(scope, requestId)
        operation in setOf("cancel", "stop", "shutdown") ||
          (operation in setOf("poll", "start", "resolve") && resultKind !in setOf("pending", "progress")) -> {
          if (requestId.isNotEmpty()) activeRequests.remove(requestKey(scope, requestId))
        }
      }
      if (operation in setOf("poll", "start") && resultKind !in setOf("pending", "progress")) {
        TorrentTransferJobs.finish(context, scope, requestId)
      }
      if (operation == "shutdown") this.scope = null
      response
    }
  }

  override fun release(context: Context, scope: String) {
    execute(context, scope, """{"kind":"shutdown"}""", FeatureAccess(false, true))
  }

  override fun openStream(context: Context, scope: String, requestId: String, size: Long): String? {
    require(requestId.length in 1..128 && requestId.all {
      it in 'a'..'z' || it in 'A'..'Z' || it in '0'..'9' || it == '-' || it == '_'
    })
    require(size > 0)
    synchronized(commands) {
      if (this.scope != scope || retiring) {
        return null
      }
      val root = File(requireNotNull(filesDirectory), "torrent-downloads")
      val uri = TorrentNative.openTorrentStream(root.absolutePath, scope, requestId, size)
        ?: return null
      val registration = try {
        ManagedDataSourceRegistry.register(Uri.parse(uri)) { TorrentManagedMediaDataSource() }
      } catch (error: Exception) {
        TorrentNative.closeTorrentStream(uri)
        throw error
      }
      streamLeases[uri] = TorrentStreamLease(scope, requestId, registration)
      return uri
    }
  }

  override fun closeStream(context: Context, scope: String, uri: String) {
    synchronized(commands) {
      if (streamLeases[uri]?.scope == scope) revokeStream(uri)
    }
  }

  private fun revokeStream(uri: String) {
    val lease = streamLeases.remove(uri) ?: return
    lease.registration.close()
    if (nativeLoaded) TorrentNative.closeTorrentStream(uri)
  }

  override fun onBackground(context: Context, force: Boolean, secureWindow: Boolean) {
    if (filesDirectory == null) return
    retiring = true
    val protect = force || secureWindow
    val generation = retirementGeneration.incrementAndGet()
    retirement.execute {
      synchronized(commands) {
        try {
          val current = scope
          if (current != null) {
            if (protect) {
              revokeScope(context, current)
            } else {
              activeRequests.values.filter {
                it.scope == current && !TorrentTransferJobs.isAdmitted(current, it.requestId)
              }.forEach { request ->
                runCatching { executeNative(current, """{"kind":"cancel","requestId":"${request.requestId}"}""") }
                activeRequests.remove(requestKey(current, request.requestId))
              }
              streamLeases.entries.filter { it.value.scope == current }.forEach { (uri, lease) ->
                val completed = runCatching { TorrentNative.torrentStreamCompleted(uri) }.getOrDefault(false)
                val admitted = TorrentTransferJobs.isAdmitted(current, lease.requestId)
                if (!completed && !admitted) {
                  runCatching { revokeStream(uri) }
                }
              }
            }
            val keepNativeSession = !protect && (
              TorrentTransferJobs.hasActiveScope(current) || streamLeases.values.any { it.scope == current }
            )
            if (!keepNativeSession) {
              executeNative(current, """{"kind":"shutdown"}""")
              scope = null
            }
          }
        } finally {
          if (retirementGeneration.get() == generation) retiring = false
        }
      }
    }
  }

  override fun onUninstall(context: Context) {
    synchronized(commands) {
      scope?.let { revokeScope(context, it) }
      scope?.let { runCatching { executeNative(it, """{"kind":"shutdown"}""") } }
      scope = null
      filesDirectory = null
      nativeLoaded = false
    }
  }

  private fun executeNative(scope: String, request: String): String {
    val root = File(requireNotNull(filesDirectory), "torrent-downloads")
    return try {
      TorrentNative.execute(root.absolutePath, scope, request)
    } catch (_: LinkageError) {
      """{"kind":"failed","code":"unavailable"}"""
    }
  }

  private fun requestKey(scope: String, requestId: String) = "$scope:$requestId"

  private fun revokeScope(context: Context, scope: String) {
    TorrentTransferJobs.revokeScope(context, scope)
    activeRequests.values.filter { it.scope == scope }.forEach { request ->
      runCatching { executeNative(scope, """{"kind":"cancel","requestId":"${request.requestId}"}""") }
      activeRequests.remove(requestKey(scope, request.requestId))
    }
    streamLeases.entries.filter { it.value.scope == scope }.forEach { (uri, _) ->
      runCatching { revokeStream(uri) }
    }
  }

}
