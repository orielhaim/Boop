package app.boop.plugins

import android.content.Context
import java.io.File
import java.nio.file.Files
import java.util.concurrent.Executors
import java.util.concurrent.atomic.AtomicLong
import org.json.JSONObject

internal object GuardianAngelNative {
  @JvmStatic external fun version(): Int
  @JvmStatic external fun execute(scope: String, request: String): String
}

/** A foreground-only host for short, local Guardian Angel assessments. */
class GuardianAngelAdapter : FeatureAdapter {
  private val lock = Any()
  private val retirement = Executors.newSingleThreadExecutor()
  private val epoch = AtomicLong()
  private var activeGeneration = 0L
  private var activeScope: String? = null
  @Volatile private var loaded = false

  override fun load(context: Context): Int {
    check(GuardianAngelNative.version() == DELIVERY_ABI) { "Unsupported Guardian Angel adapter ABI" }
    loaded = true
    return DELIVERY_ABI
  }

  override fun execute(context: Context, scope: String, request: String, access: FeatureAccess): String {
    val generation = epoch.get()
    require(request.length <= MAX_REQUEST_CHARS) { "Assessment request is too large" }
    val command = JSONObject(request)
    val kind = command.getString("kind")
    check(access.foreground)
    when (kind) {
      "link" -> {
        require(command.opt("url") is String)
        require(!command.has("path"))
        val url = command.getString("url")
        require(url.length <= MAX_URL_CHARS)
        if (command.has("label")) require(command.opt("label") is String)
      }
      "file" -> {
        require(command.opt("name") is String)
        require(command.opt("type") is String)
        require(command.opt("mode") is String)
        if (command.has("path")) {
          require(command.opt("path") is String)
          command.put("path", privateFile(context, command.getString("path")))
        }
      }
      else -> error("Unsupported Guardian Angel request")
    }
    synchronized(lock) {
      check(loaded) { "Guardian Angel is not loaded" }
      check(generation == epoch.get())
      // A new foreground command can beat a queued retirement to the lock.
      if (activeGeneration != generation) retireLocked()
      check(activeScope == null || activeScope == scope)
      activeGeneration = generation
      activeScope = scope
      val result = GuardianAngelNative.execute(scope, command.toString())
      check(generation == epoch.get())
      return result
    }
  }

  override fun release(context: Context, scope: String) {
    synchronized(lock) {
      if (activeScope == scope) retireLocked()
    }
  }

  override fun onBackground(context: Context, force: Boolean, secureWindow: Boolean) {
    val retired = epoch.getAndIncrement()
    retirement.execute {
      synchronized(lock) {
        if (activeGeneration <= retired) retireLocked()
      }
    }
  }

  override fun onUninstall(context: Context) {
    epoch.incrementAndGet()
    synchronized(lock) {
      retireLocked()
      loaded = false
    }
  }

  private fun privateFile(context: Context, rawPath: String): String {
    require(rawPath.isNotBlank() && rawPath.length <= MAX_PATH_CHARS)
    val file = File(rawPath)
    require(file.isAbsolute && file.toPath().normalize() == file.toPath() && !Files.isSymbolicLink(file.toPath()))
    // Android may alias /data/user/0 and /data/data. Compare canonical
    // directories and forward only the checked absolute path to the reader.
    val candidate = file.canonicalFile
    val privateRoots = listOf(context.filesDir, context.cacheDir, context.noBackupFilesDir)
      .map { it.canonicalFile }
    require(privateRoots.any { root ->
      val rootPath = root.path.trimEnd(File.separatorChar) + File.separator
      candidate.path.startsWith(rootPath) && candidate != root
    }) {
      "Guardian Angel accepts only app-private files"
    }
    require(candidate.isFile) {
      "Guardian Angel file lease is not a regular file"
    }
    return candidate.path
  }

  private fun retireLocked() {
    val scope = activeScope ?: return
    activeScope = null
    GuardianAngelNative.execute(scope, """{"kind":"shutdown"}""")
  }

  private companion object {
    const val DELIVERY_ABI = 1
    const val MAX_REQUEST_CHARS = 64 * 1024
    const val MAX_URL_CHARS = 16 * 1024
    const val MAX_PATH_CHARS = 4 * 1024
  }
}
