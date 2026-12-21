package dev.liquidglass.engine

import android.graphics.Bitmap
import android.graphics.Canvas
import android.graphics.Color
import android.graphics.Rect
import android.view.View
import androidx.test.platform.app.InstrumentationRegistry
import com.facebook.react.bridge.BridgeReactContext
import com.facebook.react.uimanager.PointerEvents
import expo.modules.core.ModuleRegistry
import expo.modules.kotlin.AppContext
import expo.modules.kotlin.ModulesProvider
import expo.modules.kotlin.modules.Module
import java.lang.ref.WeakReference
import org.junit.Assert.assertEquals
import org.junit.Test

class GlassLayoutTest {
  @Suppress("DEPRECATION") // Lightweight RN test context. No JS runtime or Catalyst instance.
  private fun withOverlay(test: (GlassOpticsView) -> Unit) {
    val instrumentation = InstrumentationRegistry.getInstrumentation()
    instrumentation.runOnMainSync {
      val context = instrumentation.targetContext
      val react = BridgeReactContext(context)
      val modules = AppContext(object : ModulesProvider {
        override fun getModulesMap(): Map<Class<out Module>, String?> = emptyMap()
      }, ModuleRegistry(emptyList(), emptyList()), WeakReference(react))
      test(GlassOpticsView(context, modules))
    }
  }

  @Test
  fun windowOverlayKeepsFabricPlacementAndPassesOutsideTapsThrough() {
    withOverlay { overlay ->
      assertEquals(PointerEvents.NONE, overlay.pointerEvents)
      overlay.projectContent = true
      assertEquals(PointerEvents.BOX_NONE, overlay.pointerEvents)
      overlay.projectionSource = "control"
      assertEquals(PointerEvents.BOX_NONE, overlay.pointerEvents)
      val rows = View(overlay.context)
      overlay.addView(rows, 501, 615)
      fun exact(value: Int) = View.MeasureSpec.makeMeasureSpec(value, View.MeasureSpec.EXACTLY)
      // A Fabric mount and an Android root layout can occur in either order.
      for (top in listOf(184, 713, 184)) {
        overlay.forceLayout()
        overlay.measure(exact(720), exact(1560))
        rows.layout(85, top, 586, top + 615)
        overlay.layout(0, 0, 720, 1560)
        val hit = Rect()
        rows.getHitRect(hit)
        assertEquals(Rect(85, top, 586, top + 615), hit)
      }
    }
  }

  @Test
  fun frameChannelReplaysTheLatestPendingFrameAndStopsAfterRelease() {
    withOverlay { view ->
      val channel = GlassFrameChannel()
      view.captureEnabled = false
      view.fallbackColor = Color.RED
      view.layout(0, 0, 128, 128)
      // Only synthetic geometry in the opaque fallback, with no source or window.
      val target = Bitmap.createBitmap(128, 128, Bitmap.Config.ARGB_8888)
      fun pixel(): Int {
        target.eraseColor(Color.TRANSPARENT)
        view.draw(Canvas(target))
        return target.getPixel(5, 5)
      }
      fun write(visible: Boolean) {
        val geometry = MutableList(7) { 0.0 }
        if (visible) geometry.addAll(listOf(0.0, 0.0, 80.0, 80.0, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0))
        channel.write(geometry, List(22) { 0.0 }, List(7) { 0.0 }, emptyList(), 0.0, 0.0)
      }
      write(false)
      write(true)
      channel.attach(view)
      assertEquals(Color.RED, pixel())
      channel.detach(view)
      write(false)
      assertEquals(Color.RED, pixel())
      channel.attach(view)
      assertEquals(Color.TRANSPARENT, pixel())
      channel.detach(view)
      write(true)
      channel.sharedObjectDidRelease()
      channel.attach(view)
      write(true)
      assertEquals(Color.TRANSPARENT, pixel())
      target.recycle()
    }
  }
}
