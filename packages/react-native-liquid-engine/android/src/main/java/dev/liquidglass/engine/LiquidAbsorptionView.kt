package dev.liquidglass.engine

import android.content.Context
import android.graphics.BitmapFactory
import android.graphics.BitmapShader
import android.graphics.Canvas
import android.graphics.Paint
import android.graphics.RuntimeShader
import android.graphics.Shader
import android.util.Base64
import android.view.View
import android.view.ViewTreeObserver
import android.widget.ScrollView
import expo.modules.kotlin.AppContext
import expo.modules.kotlin.views.ExpoView
import kotlin.math.max

internal fun absorptionShader(context: Context): RuntimeShader =
  context.assets.open("dev.liquidglass.absorption.agsl").bufferedReader().use {
    RuntimeShader(it.readText())
  }

internal class LiquidAbsorptionView(context: Context, appContext: AppContext) :
  ExpoView(context, appContext) {
  private val density = resources.displayMetrics.density
  private var shader: RuntimeShader? = null
  private var geometry: FloatArray? = null
  private val paint = Paint(Paint.FILTER_BITMAP_FLAG)
  private var observer: ViewTreeObserver? = null
  private var scrollView: ScrollView? = null
  private var scrollTag = View.NO_ID
  private var travelPixels = 1f
  private var progress = -1f
  private var enabled = false

  private val beforeDraw = ViewTreeObserver.OnPreDrawListener {
    updateProgress()
    true
  }

  init {
    setWillNotDraw(false)
  }

  fun setScrollSource(tag: Int) {
    if (scrollTag != tag) {
      scrollTag = tag
      scrollView = null
      syncObservation()
    }
  }

  fun setDrawEnabled(value: Boolean) {
    if (enabled == value) return
    enabled = value
    syncObservation()
  }

  fun setGeometry(values: List<Double>) {
    if (values.size != 9 || values.any { !it.isFinite() } ||
      listOf(2, 3, 6, 7, 8).any { values[it] <= 0 }) return
    val positions = FloatArray(8) { values[it].toFloat() * density }
    geometry = positions
    shader?.setGeometryUniforms(positions)
    travelPixels = max(1f, values[8].toFloat() * density)
    syncObservation()
    invalidate()
  }

  fun setTexture(encoded: String?) {
    paint.shader = null
    val previous = shader
    shader = null
    if (!encoded.isNullOrEmpty()) {
      val bitmap = runCatching {
        val data = Base64.decode(encoded, Base64.DEFAULT)
        BitmapFactory.decodeByteArray(data, 0, data.size)
      }.getOrNull()
      if (bitmap != null) {
        val image = BitmapShader(bitmap, Shader.TileMode.CLAMP, Shader.TileMode.CLAMP)
        image.setFilterMode(BitmapShader.FILTER_MODE_LINEAR)
        val next = previous ?: absorptionShader(context)
        next.setInputShader("image", image)
        next.setFloatUniform("textureSize", bitmap.width.toFloat(), bitmap.height.toFloat())
        geometry?.let { next.setGeometryUniforms(it) }
        shader = next
        paint.shader = next
      }
    }
    syncObservation()
    invalidate()
  }

  override fun onAttachedToWindow() {
    super.onAttachedToWindow()
    syncObservation()
  }

  override fun onDetachedFromWindow() {
    stopObserving()
    super.onDetachedFromWindow()
  }

  override fun onVisibilityAggregated(isVisible: Boolean) {
    super.onVisibilityAggregated(isVisible)
    if (isAttachedToWindow) syncObservation()
  }

  private fun RuntimeShader.setGeometryUniforms(positions: FloatArray) {
    setFloatUniform("source", positions[0], positions[1], positions[2], positions[3])
    setFloatUniform("sink", positions[4], positions[5], positions[6], positions[7])
    setFloatUniform("antialias", 0.65f)
  }

  private fun syncObservation() {
    if (enabled && shader != null && geometry != null && isAttachedToWindow && isShown &&
        windowVisibility == View.VISIBLE) {
      if (observer == null) {
        observer = viewTreeObserver
        observer?.addOnPreDrawListener(beforeDraw)
      }
      updateProgress()
    } else {
      stopObserving()
    }
  }

  private fun stopObserving() {
    observer?.takeIf { it.isAlive }?.removeOnPreDrawListener(beforeDraw)
    observer = null
    scrollView = null
    if (progress >= 0f) {
      progress = -1f
      invalidate()
    }
  }

  private fun updateProgress() {
    if (scrollView?.isAttachedToWindow != true && isAttachedToWindow && scrollTag != View.NO_ID) {
      scrollView = rootView.findViewById<View>(scrollTag) as? ScrollView
    }
    val scroll = scrollView
    val next = if (enabled && scroll != null) (scroll.scrollY / travelPixels).coerceIn(0f, 1f) else -1f
    if (next == progress) return
    progress = next
    invalidate()
  }

  override fun onDraw(canvas: Canvas) {
    super.onDraw(canvas)
    val current = shader ?: return
    if (!canvas.isHardwareAccelerated || geometry == null || progress < 0f || progress >= 1f) return
    current.setFloatUniform("progress", progress)
    canvas.drawRect(0f, 0f, width.toFloat(), height.toFloat(), paint)
  }
}
