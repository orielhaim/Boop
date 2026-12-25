package app.boop.plugins

import android.content.Context
import com.facebook.react.bridge.ReactContext
import com.facebook.react.common.LifecycleState
import com.getkeepsafe.relinker.ReLinker
import com.google.android.gms.tasks.Tasks
import com.google.android.play.core.splitcompat.SplitCompat
import com.google.android.play.core.splitinstall.SplitInstallException
import com.google.android.play.core.splitinstall.SplitInstallManagerFactory
import com.google.android.play.core.splitinstall.SplitInstallRequest
import com.google.android.play.core.splitinstall.SplitInstallSessionState
import com.google.android.play.core.splitinstall.SplitInstallStateUpdatedListener
import com.google.android.play.core.splitinstall.model.SplitInstallSessionStatus
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.ExecutionException
import java.util.concurrent.TimeUnit

class PluginDeliveryModule : Module() {
  private val context: Context get() = requireNotNull(appContext.reactContext).applicationContext
  private val manager by lazy { SplitInstallManagerFactory.create(context) }
  private val preferences by lazy { context.getSharedPreferences("boop_plugin_delivery", Context.MODE_PRIVATE) }
  private val latest = ConcurrentHashMap<String, SplitInstallSessionState>()
  private val loaded = ConcurrentHashMap<String, Int>()
  @Volatile private var foreground = true

  private val listener = SplitInstallStateUpdatedListener { state ->
    state.moduleNames().forEach { module ->
      if (GeneratedFeatureRegistry.features.containsKey(module)) {
        latest[module] = state
        sendEvent("onDeliveryChanged", mapOf("module" to module))
      }
    }
  }

  override fun definition() = ModuleDefinition {
    Name("BoopPluginDelivery")
    Events("onDeliveryChanged")

    OnStartObserving { manager.registerListener(listener) }
    OnStopObserving { manager.unregisterListener(listener) }
    OnActivityEntersForeground { foreground = true }
    OnActivityEntersBackground { retireRuntime(force = false) }
    OnDestroy {
      retireRuntime(force = true)
    }

    AsyncFunction("status") { module: String ->
      descriptor(module)
      if (module in manager.installedModules) return@AsyncFunction snapshot(module, null)
      val session = try {
        await(manager.sessionStates).lastOrNull { module in it.moduleNames() && !it.hasTerminalStatus() }
      } catch (_: Exception) {
        null
      } ?: latest[module]
      snapshot(module, session)
    }

    AsyncFunction("install") { module: String ->
      descriptor(module)
      if (module in manager.installedModules) {
        snapshot(module, null)
      } else {
        try {
          val id = await(manager.startInstall(SplitInstallRequest.newBuilder().addModule(module).build()))
          mapOf("kind" to "installing", "sessionId" to id, "received" to 0, "total" to 0)
        } catch (error: Exception) {
          val code = ((error as? ExecutionException)?.cause as? SplitInstallException)?.errorCode
          mapOf("kind" to "failed", "errorCode" to (code ?: 0))
        }
      }
    }

    AsyncFunction("cancel") { module: String, id: Int ->
      descriptor(module)
      val state = await(manager.getSessionState(id))
      if (module in state.moduleNames()) await(manager.cancelInstall(id))
      Unit
    }

    AsyncFunction("confirm") { module: String, id: Int, promise: expo.modules.kotlin.Promise ->
      descriptor(module)
      val state = await(manager.getSessionState(id))
      val activity = appContext.currentActivity
      if (activity == null || module !in state.moduleNames()) {
        promise.resolve(false)
      } else {
        activity.runOnUiThread {
          try {
            promise.resolve(manager.startConfirmationDialogForResult(state, activity, 8231))
          } catch (_: Exception) {
            promise.resolve(false)
          }
        }
      }
    }

    AsyncFunction("uninstall") { module: String ->
      descriptor(module)
      runCatching { FeatureAdapters.get(module).onUninstall(context) }
      loaded.remove(module)
      await(manager.deferredUninstall(listOf(module)))
      preferences.edit().putBoolean(pendingRemovalKey(module), true).apply()
      Unit
    }

    AsyncFunction("load") { module: String ->
      val feature = descriptor(module)
      check(module in manager.installedModules && !pendingRemoval(module))
      check(SplitCompat.install(context))
      try {
        loaded.computeIfAbsent(module) {
          ReLinker.recursively().loadLibrary(context, feature.library)
          FeatureAdapters.get(module).load(context)
        }
      } catch (_: LinkageError) {
        error("Native plugin could not load")
      }
    }

    AsyncFunction("execute") { module: String, scope: String, request: String ->
      readyAdapter(module, scope).execute(context, scope, request, FeatureAccess(inForeground(), secureWindow()))
    }

    AsyncFunction("release") { module: String, scope: String ->
      if (loaded.containsKey(module)) scopedAdapter(module, scope).release(context, scope)
      Unit
    }

    AsyncFunction("openStream") { module: String, scope: String, requestId: String, size: Long ->
      check(inForeground())
      readyAdapter(module, scope).openStream(context, scope, requestId, size)
    }

    AsyncFunction("closeStream") { module: String, scope: String, uri: String ->
      if (loaded.containsKey(module)) scopedAdapter(module, scope).closeStream(context, scope, uri)
      Unit
    }
  }

  private fun descriptor(module: String): FeatureDescriptor = FeatureAdapters.descriptor(module)

  private fun scopedAdapter(module: String, scope: String): FeatureAdapter {
    require(scope.length == 64 && scope.all { it in '0'..'9' || it in 'a'..'f' })
    return FeatureAdapters.get(module)
  }

  private fun readyAdapter(module: String, scope: String): FeatureAdapter {
    check(loaded.containsKey(module) && module in manager.installedModules && !pendingRemoval(module)) {
      "Plugin unavailable"
    }
    return scopedAdapter(module, scope)
  }

  private fun inForeground() = foreground &&
    (appContext.reactContext as? ReactContext)?.lifecycleState == LifecycleState.RESUMED

  private fun pendingRemovalKey(module: String) =
    descriptor(module).pendingRemovalKey ?: "pendingRemoval:$module"

  private fun pendingRemoval(module: String): Boolean {
    val pending = preferences.getBoolean(pendingRemovalKey(module), false)
    if (pending && module !in manager.installedModules) {
      preferences.edit().remove(pendingRemovalKey(module)).apply()
      return false
    }
    return pending
  }

  private fun snapshot(module: String, state: SplitInstallSessionState?): Map<String, Any> {
    if (pendingRemoval(module)) return mapOf("kind" to "pendingRemoval")
    if (module in manager.installedModules) return mapOf("kind" to "installed")
    return when (state?.status()) {
      SplitInstallSessionStatus.FAILED -> mapOf("kind" to "failed", "errorCode" to state.errorCode())
      SplitInstallSessionStatus.REQUIRES_USER_CONFIRMATION ->
        mapOf("kind" to "confirmation", "sessionId" to state.sessionId())
      SplitInstallSessionStatus.PENDING, SplitInstallSessionStatus.DOWNLOADING,
      SplitInstallSessionStatus.DOWNLOADED, SplitInstallSessionStatus.INSTALLING,
      SplitInstallSessionStatus.CANCELING -> mapOf(
        "kind" to "installing", "sessionId" to state.sessionId(),
        "received" to state.bytesDownloaded(), "total" to state.totalBytesToDownload(),
      )
      else -> mapOf("kind" to "notInstalled")
    }
  }

  private fun retireRuntime(force: Boolean) {
    foreground = false
    val secure = secureWindow()
    loaded.keys.forEach { module ->
      runCatching { FeatureAdapters.get(module).onBackground(context, force, secure) }
    }
  }

  private fun secureWindow(): Boolean = runCatching {
    val flags = appContext.currentActivity?.window?.attributes?.flags
    flags == null || (flags and android.view.WindowManager.LayoutParams.FLAG_SECURE) != 0
  }.getOrDefault(true)

  private fun <T> await(task: com.google.android.gms.tasks.Task<T>): T =
    Tasks.await(task, 15, TimeUnit.SECONDS)
}

private fun SplitInstallSessionState.hasTerminalStatus() = when (status()) {
  SplitInstallSessionStatus.FAILED, SplitInstallSessionStatus.CANCELED,
  SplitInstallSessionStatus.INSTALLED -> true
  else -> false
}
