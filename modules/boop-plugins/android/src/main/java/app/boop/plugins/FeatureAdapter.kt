package app.boop.plugins

import android.content.Context

data class FeatureAccess(val foreground: Boolean, val secureWindow: Boolean)

/** Android behavior owned by one installable feature. */
interface FeatureAdapter {
  fun load(context: Context): Int

  fun execute(context: Context, scope: String, request: String, access: FeatureAccess): String

  fun release(context: Context, scope: String) = Unit

  fun openStream(context: Context, scope: String, requestId: String, size: Long): String? = null

  fun closeStream(context: Context, scope: String, uri: String) = Unit

  // Revoke synchronously and move expensive retirement off the UI thread.
  fun onBackground(context: Context, force: Boolean, secureWindow: Boolean) = Unit

  fun onUninstall(context: Context) = Unit
}

/** Entries are generated from extensions/registry.json by the Android Gradle build. */
internal object FeatureAdapters {
  private val instances = java.util.concurrent.ConcurrentHashMap<String, FeatureAdapter>()

  fun descriptor(module: String): FeatureDescriptor =
    GeneratedFeatureRegistry.features[module] ?: error("Unknown plugin module")

  fun get(module: String): FeatureAdapter = instances.computeIfAbsent(module) {
    descriptor(module).factory()
  }
}
