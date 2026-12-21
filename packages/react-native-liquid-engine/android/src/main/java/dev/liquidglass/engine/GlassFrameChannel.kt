package dev.liquidglass.engine

import android.os.Handler
import android.os.Looper
import android.os.Trace
import expo.modules.kotlin.sharedobjects.SharedObject
import java.lang.ref.WeakReference

/**
 * UI-worklet transport for a single live surface. Only numeric drawing
 * parameters pass through this object. Window identity, capture and the
 * React subtree stay under the view manager's control.
 */
internal class GlassFrameChannel : SharedObject() {
  override val releasesAfterPendingViewUpdates = true
  private var consumer: WeakReference<GlassOpticsView>? = null
  private var pending: Frame? = null
  @Volatile private var released = false

  fun attach(view: GlassOpticsView) {
    if (released) return
    consumer = WeakReference(view)
    pending?.let { view.applyFrame(it.geometry, it.material, it.effects, it.projection, it.blur, it.coating) }
    pending = null
  }

  fun detach(view: GlassOpticsView) {
    if (consumer?.get() === view) consumer = null
  }

  override fun sharedObjectDidRelease() {
    released = true
    // The registry may release the proxy on a runtime thread. Frame state
    // and attachment are otherwise owned exclusively by the main looper.
    val main = Looper.getMainLooper()
    if (main.isCurrentThread) clear() else Handler(main).post { clear() }
  }

  private fun clear() {
    consumer = null
    pending = null
  }

  fun write(geometry: List<Double>, material: List<Double>, effects: List<Double>,
            projection: List<Double>, blur: Double, coating: Double) {
    check(Looper.getMainLooper().isCurrentThread)
    if (released) return
    val view = consumer?.get()
    if (view == null) {
      // React may attach the view after the UI mapper's first evaluation.
      pending = Frame(geometry, material, effects, projection, blur, coating)
    } else {
      Trace.beginSection("Boop/Glass/frameChannel")
      try {
        view.applyFrame(geometry, material, effects, projection, blur, coating)
      } finally {
        Trace.endSection()
      }
    }
  }

  private data class Frame(
    val geometry: List<Double>,
    val material: List<Double>,
    val effects: List<Double>,
    val projection: List<Double>,
    val blur: Double,
    val coating: Double,
  )
}
