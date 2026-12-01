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
  private val shader by lazy(LazyThreadSafetyMode.NONE) { absorptionShader(context) }
  private val paint = Paint(Paint.FILTER_BITMAP_FLAG)
  private var observer: ViewTreeObserver? = null
  private var scrollView: ScrollView? = null
  private var scrollTag = View.NO_ID
  private var travelPixels = 1f
  private var progress = -1f
  private var hasTexture = false
  private var hasGeometry = false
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
      updateProgress()
    }
  }

  fun setDrawEnabled(value: Boolean) {
    enabled = value
    updateProgress()
  }

  fun setGeometry(values: List<Double>) {
    if (values.size != 9 || values.any { !it.isFinite() } ||
      listOf(2, 3, 6, 7, 8).any { values[it] <= 0 }) return
    val px = FloatArray(8) { values[it].toFloat() * density }
    shader.setFloatUniform("source", px[0], px[1], px[2], px[3])
    shader.setFloatUniform("sink", px[4], px[5], px[6], px[7])
    shader.setFloatUniform("antialias", 0.65f)
    travelPixels = max(1f, values[8].toFloat() * density)
    hasGeometry = true
    updateProgress()
    invalidate()
  }

  fun setTexture(encoded: String?) {
    hasTexture = false
    if (!encoded.isNullOrEmpty()) {
      val bitmap = runCatching {
        val data = Base64.decode(encoded, Base64.DEFAULT)
        BitmapFactory.decodeByteArray(data, 0, data.size)
      }.getOrNull()
      if (bitmap != null) {
        val image = BitmapShader(bitmap, Shader.TileMode.CLAMP, Shader.TileMode.CLAMP)
        image.setFilterMode(BitmapShader.FILTER_MODE_LINEAR)
        shader.setInputShader("image", image)
        shader.setFloatUniform("textureSize", bitmap.width.toFloat(), bitmap.height.toFloat())
        paint.shader = shader
        hasTexture = true
      }
    }
    invalidate()
  }

  override fun onAttachedToWindow() {
    super.onAttachedToWindow()
    observer = viewTreeObserver
    observer?.addOnPreDrawListener(beforeDraw)
  }

  override fun onDetachedFromWindow() {
    observer?.takeIf { it.isAlive }?.removeOnPreDrawListener(beforeDraw)
    observer = null
    scrollView = null
    super.onDetachedFromWindow()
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
    if (!canvas.isHardwareAccelerated || !hasGeometry || !hasTexture || progress < 0f || progress >= 1f) return
    shader.setFloatUniform("progress", progress)
    canvas.drawRect(0f, 0f, width.toFloat(), height.toFloat(), paint)
  }
}
