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

    Class(GlassFrameChannel::class) {
      Constructor { GlassFrameChannel() }
      Function("write") { channel: GlassFrameChannel, geometry: List<Double>, material: List<Double>,
                          effects: List<Double>, projection: List<Double>, blur: Double, coating: Double ->
        channel.write(geometry, material, effects, projection, blur, coating)
      }
    }

    View(LiquidAbsorptionView::class) {
      Name("LiquidAbsorptionView")
      Prop("scrollTag") { view: LiquidAbsorptionView, tag: Int -> view.setScrollSource(tag) }
      Prop("geometry") { view: LiquidAbsorptionView, values: List<Double> -> view.setGeometry(values) }
      Prop("texture") { view: LiquidAbsorptionView, texture: String? -> view.setTexture(texture) }
      Prop("drawEnabled", false) { view: LiquidAbsorptionView, value: Boolean -> view.setDrawEnabled(value) }
    }

    View(GlassBackdropView::class) {
      Name("GlassBackdropView")
      Events("onAnchorChange")
      Prop("projectable", false) { view: GlassBackdropView, value: Boolean -> view.projectable = value }
      Prop("trackPosition", false) { view: GlassBackdropView, value: Boolean -> view.trackPosition = value }
      Prop("sourceId") { view: GlassBackdropView, sourceId: String? ->
        view.sourceId = sourceId
      }
    }

    View(GlassOpticsView::class) {
      Name("GlassOpticsView")
      Prop("frameChannel") { view: GlassOpticsView, channel: GlassFrameChannel? -> view.frameChannel = channel }
      Prop("sourceId") { view: GlassOpticsView, sourceId: String? -> view.sourceId = sourceId }
      Prop("captureEnabled", true) { view: GlassOpticsView, enabled: Boolean -> view.captureEnabled = enabled }
      Prop("coatingProgress", 0.0) { view: GlassOpticsView, progress: Double -> view.setCoatingProgress(progress) }
      Prop("refractContent", false) { view: GlassOpticsView, refract: Boolean -> view.refractContent = refract }
      Prop("clipContent", false) { view: GlassOpticsView, clip: Boolean -> view.clipContent = clip }
      Prop("effects") { view: GlassOpticsView, values: List<Double>? -> view.setEffects(values) }
      Prop("projectionSource") { view: GlassOpticsView, id: String? -> view.projectionSource = id }
      Prop("projectContent", false) { view: GlassOpticsView, enabled: Boolean -> view.projectContent = enabled }
      Prop("projection") { view: GlassOpticsView, values: List<Double>? -> view.setProjection(values) }
      Prop("backdropBlurRadius", 0.0) { view: GlassOpticsView, radius: Double -> view.setBackdropBlur(radius) }
      Prop("geometry") { view: GlassOpticsView, values: List<Double> -> view.setGeometry(values) }
      Prop("optics") { view: GlassOpticsView, values: List<Double> -> view.setOptics(values) }
      Prop("opaqueColor") { view: GlassOpticsView, color: Int? -> view.fallbackColor = color ?: Color.DKGRAY }
      OnViewDidUpdateProps { view: GlassOpticsView -> view.commit() }
    }
  }
}
