package dev.liquidglass.engine

import android.graphics.Color
import android.os.Build
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition

class LiquidGlassModule : Module() {
  override fun definition() = ModuleDefinition {
    Name("LiquidGlassEngine")

    Constant("supportsRecordedBackdrop") { Build.VERSION.SDK_INT >= 33 }
    Constant("supportsDirectAbsorption") { Build.VERSION.SDK_INT >= 33 }

    View(LiquidAbsorptionView::class) {
      Name("LiquidAbsorptionView")
      Prop("scrollTag") { view: LiquidAbsorptionView, tag: Int -> view.setScrollSource(tag) }
      Prop("geometry") { view: LiquidAbsorptionView, values: List<Double> -> view.setGeometry(values) }
      Prop("texture") { view: LiquidAbsorptionView, texture: String? -> view.setTexture(texture) }
      Prop("drawEnabled", false) { view: LiquidAbsorptionView, value: Boolean -> view.setDrawEnabled(value) }
    }

    View(GlassBackdropView::class) {
      Name("GlassBackdropView")
      Prop("sourceId") { view: GlassBackdropView, sourceId: String? ->
        view.sourceId = sourceId
      }
    }

    View(GlassOpticsView::class) {
      Name("GlassOpticsView")
      Prop("sourceId") { view: GlassOpticsView, sourceId: String? -> view.sourceId = sourceId }
      Prop("captureEnabled", true) { view: GlassOpticsView, enabled: Boolean -> view.captureEnabled = enabled }
      Prop("coatingProgress", 0.0) { view: GlassOpticsView, progress: Double -> view.setCoatingProgress(progress) }
      Prop("refractContent", false) { view: GlassOpticsView, refract: Boolean -> view.refractContent = refract }
      Prop("backdropBlurRadius", 0.0) { view: GlassOpticsView, radius: Double -> view.setBackdropBlur(radius) }
      Prop("geometry") { view: GlassOpticsView, values: List<Double> -> view.setGeometry(values) }
      Prop("optics") { view: GlassOpticsView, values: List<Double> -> view.setOptics(values) }
      Prop("opaqueColor") { view: GlassOpticsView, color: Int? -> view.fallbackColor = color ?: Color.DKGRAY }
      OnViewDidUpdateProps { view: GlassOpticsView -> view.commit() }
    }
  }
}
