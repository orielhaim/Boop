package dev.liquidglass.engine

import android.content.Context
import android.graphics.Canvas
import android.graphics.Color
import android.graphics.Matrix
import android.graphics.Paint
import android.graphics.Path
import android.graphics.Rect
import android.graphics.RectF
import android.graphics.RenderEffect
import android.graphics.RenderNode
import android.graphics.RuntimeShader
import android.graphics.Shader
import android.os.Build
import android.os.Trace
import android.util.Log
import android.util.LruCache
import android.view.ViewTreeObserver
import expo.modules.kotlin.AppContext
import expo.modules.kotlin.views.ExpoView
import kotlin.math.abs
import kotlin.math.ceil
import kotlin.math.cos
import kotlin.math.floor
import kotlin.math.max
import kotlin.math.min
import kotlin.math.sin

private const val MaxShapes = 8
private const val SceneHeader = 7
private const val ShapeStride = 10
private const val MaterialStride = 22
private const val MaterialUniforms = 24
private const val EngineTag = "LiquidGlassEngine"

internal class GlassOpticsView(context: Context, private val modules: AppContext) :
  ExpoView(context, modules) {
  var sourceId: String? = null
  var captureEnabled = true
  private var coatingProgress = 0f
  private val translucent get() = coatingProgress >= 1f

  fun setCoatingProgress(value: Double) {
    val progress = value.finiteFloat(0f).coerceIn(0f, 1f)
    if (coatingProgress == progress) return
    val wasTranslucent = translucent
    coatingProgress = progress
    effectDirty = true
    if (wasTranslucent != translucent) {
      boundsDirty = true
      // Animated props may arrive independently of a React view transaction.
      // Stop observing the source on the exact frame sampling reaches zero.
      commit()
    } else {
      invalidate()
    }
  }
  var refractContent = false
  private var contentEffectActive = false
  var fallbackColor = Color.rgb(32, 34, 40)
    set(value) {
      if (field == value) return
      field = value
      effectDirty = true
    }

  private val density = resources.displayMetrics.density
  private var backdropBlurRadius = 0f
  private var backdropBlur: RenderEffect? = null
  private var effectNode: RenderNode? = null
  private val optics by lazy(LazyThreadSafetyMode.NONE) { loadShader(false) }
  private val coating by lazy(LazyThreadSafetyMode.NONE) { loadShader(true) }
  private val coatingPaint = Paint()
  private val fallbackPaint = Paint(Paint.ANTI_ALIAS_FLAG)
  private val path = Path()
  private val cornerRadii = FloatArray(8)
  private val shapeRect = RectF()
  private val sampleBounds = Rect()
  private val outputBounds = Rect()
  private val previousBounds = Rect()
  private val sourceToRenderer = Matrix()
  private val nextTransform = Matrix()
  private val rendererToGlobal = Matrix()
  private val globalToRenderer = Matrix()
  private val rectUniform = FloatArray(MaxShapes * 4)
  private val cornerUniform = FloatArray(MaxShapes * 4)
  private val transformUniform = FloatArray(MaxShapes * 4)
  private val shapeMaterials = FloatArray(MaxShapes * MaterialUniforms)
  private val baseMaterial = FloatArray(MaterialUniforms)
  private val materialUniform = FloatArray(4)

  private var source: GlassBackdropView? = null
  private var effectDirty = true
  private var boundsDirty = true
  private var sourceTransformDirty = true
  private var lastFallback = 0
  private var failed = false
  private var scene = FloatArray(SceneHeader)
  private var material = FloatArray(MaterialStride)
  private var observer: ViewTreeObserver? = null
  private val count get() = (scene.size - SceneHeader) / ShapeStride

  init {
    setWillNotDraw(false)
  }

  fun setGeometry(value: List<Double>) {
    if (value.size < SceneHeader || value.size > SceneHeader + MaxShapes * ShapeStride ||
        (value.size - SceneHeader) % ShapeStride != 0) return
    if (scene.matches(value)) return
    if (scene.size != value.size) scene = FloatArray(value.size)
    for (i in scene.indices) scene[i] = value[i].finiteFloat(0f)
    effectDirty = true
    boundsDirty = true
    invalidate()
  }

  fun setOptics(value: List<Double>) {
    if (value.size < MaterialStride || value.size > MaterialStride * (MaxShapes + 1) ||
        value.size % MaterialStride != 0) return
    if (material.matches(value)) return
    if (material.size != value.size) material = FloatArray(value.size)
    for (i in material.indices) material[i] = value[i].finiteFloat(0f)
    effectDirty = true
    boundsDirty = true
    invalidate()
  }

  fun setBackdropBlur(radius: Double) {
    val pixels = radius.finiteFloat(0f).coerceIn(0f, 36f) * density
    if (pixels == backdropBlurRadius) return
    backdropBlurRadius = pixels
    boundsDirty = true
    effectDirty = true
    backdropBlur = null
  }

  override fun onSizeChanged(w: Int, h: Int, oldw: Int, oldh: Int) {
    super.onSizeChanged(w, h, oldw, oldh)
    boundsDirty = true
  }

  private val preDraw = ViewTreeObserver.OnPreDrawListener {
    updateSource()
    true
  }

  fun sourceAvailabilityChanged() {
    forgetRegion()
    invalidate()
  }

  override fun onAttachedToWindow() {
    super.onAttachedToWindow()
    commit()
  }

  override fun onDetachedFromWindow() {
    observeSource(false)
    bindSource(null)
    clearContentEffect()
    forgetRegion()
    super.onDetachedFromWindow()
  }

  override fun onWindowVisibilityChanged(visibility: Int) {
    super.onWindowVisibilityChanged(visibility)
    if (visibility != VISIBLE) {
      observeSource(false)
      clearContentEffect()
      bindSource(null)
      forgetRegion()
    } else {
      commit()
    }
  }

  override fun onVisibilityAggregated(isVisible: Boolean) {
    super.onVisibilityAggregated(isVisible)
    if (isAttachedToWindow) commit()
  }

  fun commit() {
    val needsObservation = isAttachedToWindow && isShown && windowVisibility == VISIBLE &&
      captureEnabled && count > 0 && !failed && !translucent &&
      (sourceId != null || refractContent)
    observeSource(needsObservation)
    if (!needsObservation) {
      bindSource(null)
      clearContentEffect()
    }
    invalidate()
  }

  private fun observeSource(enabled: Boolean) {
    if (enabled == (observer != null)) return
    if (enabled) {
      observer = viewTreeObserver
      observer?.addOnPreDrawListener(preDraw)
    } else {
      observer?.takeIf { it.isAlive }?.removeOnPreDrawListener(preDraw)
      observer = null
    }
  }

  private fun forgetRegion() {
    val node = effectNode ?: return
    node.setRenderEffect(null)
    node.discardDisplayList()
    effectNode = null
    previousBounds.setEmpty()
    effectDirty = true
  }

  private fun bindSource(next: GlassBackdropView?) {
    if (source === next) return
    source?.release(this)
    source = next
    source?.acquire(this)
    forgetRegion()
    invalidate()
  }

  private fun updateSource() {
    val allowed = captureEnabled && !translucent && Build.VERSION.SDK_INT >= 33 && !failed &&
      count > 0 && allowsGlass(modules)
    if (refractContent) {
      bindSource(null)
      val shader = if (allowed) optics else null
      if (shader == null || count == 0) {
        clearContentEffect()
      } else if (effectDirty || !contentEffectActive) {
        try {
          updateUniforms(shader, count, 0, 0)
          setRenderEffect(RenderEffect.createRuntimeShaderEffect(shader, "backdrop"))
          contentEffectActive = true
          effectDirty = false
        } catch (error: Exception) {
          Log.w(EngineTag, "Unable to refract glass content", error)
          failed = true
          clearContentEffect()
        }
      }
      return
    }
    clearContentEffect()
    val id = sourceId
    if (!allowed || id == null) {
      bindSource(null)
      return
    }

    val candidate = backdropInWindow(id)?.takeIf { it.allowsGlass(modules) }
    bindSource(candidate)
    if (candidate == null) return

    rendererToGlobal.reset()
    transformMatrixToGlobal(rendererToGlobal)
    if (!rendererToGlobal.invert(globalToRenderer)) {
      bindSource(null)
      return
    }
    nextTransform.reset()
    candidate.transformMatrixToGlobal(nextTransform)
    nextTransform.postConcat(globalToRenderer)
    if (nextTransform != sourceToRenderer) {
      sourceToRenderer.set(nextTransform)
      sourceTransformDirty = true
      invalidate()
    }
  }

  private fun clearContentEffect() {
    if (!contentEffectActive) return
    setRenderEffect(null)
    contentEffectActive = false
  }

  override fun onDraw(canvas: Canvas) {
    super.onDraw(canvas)
    if (refractContent) return
    if (count == 0) return

    val backdrop = source?.recording
    val ready = backdrop?.hasDisplayList() == true
    val render = canvas.isHardwareAccelerated && !failed && captureEnabled && allowsGlass(modules)
    // On the first frame back the source may not yet have a display list.
    // Keep the same coating until its first valid capture is available.
    if (render && (translucent || (!ready && coatingProgress > 0f)) && drawCoating(canvas)) return
    if (render && !translucent && ready) {
      Trace.beginSection("Boop/Glass/sourceOptics")
      try {
        if (drawOptics(canvas, backdrop, count)) return
      } finally {
        Trace.endSection()
      }
    }

    drawFallback(canvas, count)
  }

  private fun drawCoating(canvas: Canvas): Boolean {
    val shader = coating ?: return false
    updateCoatingBounds()
    if (outputBounds.isEmpty) return true
    Trace.beginSection("Boop/Glass/translucent")
    try {
      if (effectDirty || coatingPaint.shader == null) {
        updateUniforms(shader, count, 0, 0)
        coatingPaint.shader = shader
        effectDirty = false
      }
      canvas.drawRect(outputBounds.left.toFloat(), outputBounds.top.toFloat(),
        outputBounds.right.toFloat(), outputBounds.bottom.toFloat(), coatingPaint)
    } finally {
      Trace.endSection()
    }
    return true
  }

  private fun updateCoatingBounds() {
    if (!boundsDirty) return
    boundsDirty = false
    outputBounds.setEmpty()
    // Each smooth union extends the contour by at most a quarter of its radius.
    val spread = density * (14f + scene[0].coerceIn(0f, 80f) * (count - 1) * 0.25f) + 2f
    for (index in 0 until count) {
      val n = SceneHeader + index * ShapeStride
      if (scene[n + 9] == 1f) {
        // Eccentric ellipses use an approximate distance without a Euclidean bound.
        outputBounds.set(0, 0, width, height)
        return
      }
      val halfWidth = scene[n + 2].coerceAtLeast(0f) * density / 2
      val halfHeight = scene[n + 3].coerceAtLeast(0f) * density / 2
      val centerX = scene[n] * density + halfWidth
      val centerY = scene[n + 1] * density + halfHeight
      val c = abs(cos(scene[n + 8]))
      val s = abs(sin(scene[n + 8]))
      val margin = if (scene[n + 9] == 2f) spread * 1.19f else spread
      val boundX = c * halfWidth + s * halfHeight + margin
      val boundY = s * halfWidth + c * halfHeight + margin
      outputBounds.union(floor(centerX - boundX).toInt(), floor(centerY - boundY).toInt(),
        ceil(centerX + boundX).toInt(), ceil(centerY + boundY).toInt())
    }
    if (!outputBounds.intersect(0, 0, width, height)) outputBounds.setEmpty()
  }

  private fun updateSampleBounds(count: Int) {
    if (!boundsDirty) return
    boundsDirty = false
    var sampleRadius = 0f
    for (i in material.indices step MaterialStride) {
      val radius = material[i].coerceIn(0f, 36f) + abs(material[i + 1]).coerceAtMost(2f) *
        material[i + 3].coerceIn(0f, 36f) * (1 + material[i + 4].coerceIn(0f, 0.6f)) +
        abs(material[i + 5]).coerceAtMost(1f) * material[i + 2].coerceIn(0f, 80f)
      sampleRadius = max(sampleRadius, radius)
    }
    val merge = scene[0].coerceIn(0f, 80f)
    val padding = density * (max(18f, sampleRadius) + merge * 0.25f) + 3f * backdropBlurRadius
    // HWUI uses the canvas clip to size the filter output. For settled rounded
    // boxes, this margin contains the shader's shadow and every shifted sample,
    // including antialiasing and interpolation. Blur still has the padded input.
    val outputPadding = density * max(14f, sampleRadius) + 2f
    var cropOutput = merge == 0f && outputPadding < padding
    sampleBounds.setEmpty()
    outputBounds.setEmpty()
    for (index in 0 until count) {
      val n = SceneHeader + index * ShapeStride
      val halfWidth = scene[n + 2].coerceAtLeast(0f) * density / 2
      val halfHeight = scene[n + 3].coerceAtLeast(0f) * density / 2
      val angle = scene[n + 8]
      val centerX = scene[n] * density + halfWidth
      val centerY = scene[n + 1] * density + halfHeight
      val c = cos(angle)
      val s = sin(angle)
      val boundX = abs(c) * halfWidth + abs(s) * halfHeight + padding
      val boundY = abs(s) * halfWidth + abs(c) * halfHeight + padding
      sampleBounds.union(floor(centerX - boundX).toInt(), floor(centerY - boundY).toInt(),
        ceil(centerX + boundX).toInt(), ceil(centerY + boundY).toInt())
      cropOutput = cropOutput && angle == 0f && scene[n + 9] != 1f
      if (cropOutput) {
        outputBounds.union(
          floor(centerX - halfWidth - outputPadding).toInt(),
          floor(centerY - halfHeight - outputPadding).toInt(),
          ceil(centerX + halfWidth + outputPadding).toInt(),
          ceil(centerY + halfHeight + outputPadding).toInt(),
        )
      }
    }
    if (!sampleBounds.intersect(-padding.toInt(), -padding.toInt(),
        width + padding.toInt(), height + padding.toInt())) sampleBounds.setEmpty()
    if (!cropOutput || !outputBounds.intersect(sampleBounds)) outputBounds.setEmpty()
  }

  private fun drawOptics(canvas: Canvas, backdrop: RenderNode?, count: Int): Boolean {
    val shader = optics
    if (shader == null) {
      failed = true
      bindSource(null)
      return false
    }
    try {
      updateSampleBounds(count)
      if (sampleBounds.isEmpty) {
        forgetRegion()
        return true
      }
      val node = effectNode ?: RenderNode("Glass region").also { effectNode = it }

      if (sampleBounds != previousBounds || sourceTransformDirty ||
          !node.hasDisplayList() || lastFallback != fallbackColor) {
        val originChanged = previousBounds.left != sampleBounds.left || previousBounds.top != sampleBounds.top
        node.setPosition(sampleBounds.left, sampleBounds.top, sampleBounds.right, sampleBounds.bottom)
        val recording = node.beginRecording()
        try {
          recording.drawColor(fallbackColor)
          recording.translate(-sampleBounds.left.toFloat(), -sampleBounds.top.toFloat())
          recording.concat(sourceToRenderer)
          if (backdrop != null) recording.drawRenderNode(backdrop)
        } finally {
          node.endRecording()
        }
        previousBounds.set(sampleBounds)
        lastFallback = fallbackColor
        sourceTransformDirty = false
        effectDirty = effectDirty || originChanged
      }

      if (effectDirty) {
        updateUniforms(shader, count, sampleBounds.left, sampleBounds.top)
        val opticsEffect = RenderEffect.createRuntimeShaderEffect(shader, "backdrop")
        if (backdropBlur == null && backdropBlurRadius > 0f) {
          backdropBlur = gaussianBlur(backdropBlurRadius)
        }
        node.setRenderEffect(backdropBlur?.let { RenderEffect.createChainEffect(opticsEffect, it) } ?: opticsEffect)
        effectDirty = false
      }
      if (!outputBounds.isEmpty && outputBounds != sampleBounds) {
        val save = canvas.save()
        canvas.clipRect(outputBounds)
        canvas.drawRenderNode(node)
        canvas.restoreToCount(save)
      } else {
        canvas.drawRenderNode(node)
      }
      return true
    } catch (error: Exception) {
      Log.w(EngineTag, "Unable to render glass", error)
      failed = true
      bindSource(null)
      forgetRegion()
      return false
    }
  }

  private fun updateUniforms(shader: RuntimeShader, count: Int, originX: Int, originY: Int) {
    for (index in 0 until count) {
      val n = SceneHeader + index * ShapeStride
      val halfWidth = scene[n + 2].coerceAtLeast(0f) * density / 2
      val halfHeight = scene[n + 3].coerceAtLeast(0f) * density / 2
      val i = index * 4
      rectUniform[i] = scene[n] * density + halfWidth - originX
      rectUniform[i + 1] = scene[n + 1] * density + halfHeight - originY
      rectUniform[i + 2] = halfWidth
      rectUniform[i + 3] = halfHeight
      for (corner in 0..3) {
        cornerUniform[i + corner] = (scene[n + 4 + corner] * density).coerceIn(0f, min(halfWidth, halfHeight))
      }
      transformUniform[i] = cos(scene[n + 8])
      transformUniform[i + 1] = sin(scene[n + 8])
      transformUniform[i + 2] = scene[n + 9]
    }
    shader.setFloatUniform("shapeRect", rectUniform)
    shader.setFloatUniform("shapeRadii", cornerUniform)
    shader.setFloatUniform("shapeTransform", transformUniform)
    shader.setIntUniform("shapeCount", count)
    shader.setFloatUniform("coatingProgress", coatingProgress)
    shader.setIntUniform("refractContent", if (refractContent) 1 else 0)
    shader.setFloatUniform("mergeRadius", scene[0].coerceIn(0f, 80f) * density)
    applyMaterial(shader, count)
    shader.setFloatUniform("fallback", Color.red(fallbackColor) / 255f,
      Color.green(fallbackColor) / 255f, Color.blue(fallbackColor) / 255f, 1f)
    shader.setFloatUniform("lightA", scene[1] * density - originX,
      scene[2] * density - originY, scene[3].coerceIn(0f, 2f))
    shader.setFloatUniform("lightB", scene[4] * density - originX,
      scene[5] * density - originY, scene[6].coerceIn(0f, 2f))
  }

  private fun loadShader(translucent: Boolean): RuntimeShader? =
    runCatching { RuntimeShader(shaderSource(context, translucent)) }.onFailure {
      Log.w(EngineTag, "Unable to compile glass shader", it)
    }.getOrNull()

  private fun applyMaterial(shader: RuntimeShader, count: Int) {
    writeMaterial(0, baseMaterial, 0)
    for ((index, name) in MaterialNames.withIndex()) {
      baseMaterial.copyInto(materialUniform, 0, index * 4, index * 4 + 4)
      shader.setFloatUniform(name, materialUniform)
    }
    val varies = material.size == (count + 1) * MaterialStride
    shader.setIntUniform("usesShapeMaterials", if (varies) 1 else 0)
    if (varies) {
      for (i in 0 until count) writeMaterial((i + 1) * MaterialStride, shapeMaterials, i * MaterialUniforms)
      shader.setFloatUniform("shapeMaterials", shapeMaterials)
    }
  }

  private fun writeMaterial(from: Int, to: FloatArray, i: Int) {
    to[i] = material[from].coerceIn(0f, 36f) * density
    to[i + 1] = material[from + 1].coerceIn(-2f, 2f)
    to[i + 2] = material[from + 2].coerceIn(0f, 80f) * density
    to[i + 3] = material[from + 3].coerceIn(0f, 36f) * density
    for (j in 0..2) to[i + 4 + j] = material[from + 6 + j].coerceIn(0f, 3f)
    to[i + 7] = material[from + 9].coerceIn(-1f, 2f)
    to[i + 8] = material[from + 10].unit()
    to[i + 9] = material[from + 11].unit()
    to[i + 10] = material[from + 12].coerceIn(0f, 16f) * density
    to[i + 11] = material[from + 13].unit()
    to[i + 12] = material[from + 14].unit()
    to[i + 13] = material[from + 15].unit()
    to[i + 14] = material[from + 16].unit()
    to[i + 15] = material[from + 4].coerceIn(0f, 0.6f)
    to[i + 16] = material[from + 5].coerceIn(-1f, 1f)
    to[i + 17] = 0.75f
    to[i + 18] = 14f * density
    to[i + 19] = material[from + 17].unit()
    for (j in 0..3) to[i + 20 + j] = material[from + 18 + j].unit()
  }

  private fun drawFallback(canvas: Canvas, count: Int) {
    fallbackPaint.color = fallbackColor or 0xff000000.toInt()
    for (index in 0 until count) {
      val n = SceneHeader + index * ShapeStride
      val x = scene[n] * density
      val y = scene[n + 1] * density
      val w = scene[n + 2] * density
      val h = scene[n + 3] * density
      if (w <= 0 || h <= 0) continue
      shapeRect.set(x, y, x + w, y + h)
      val save = canvas.save()
      canvas.rotate(scene[n + 8] * (180 / Math.PI).toFloat(), x + w / 2, y + h / 2)
      if (scene[n + 9] == 1f) {
        canvas.drawOval(shapeRect, fallbackPaint)
      } else {
        for (corner in 0..3) {
          val r = (scene[n + 4 + corner] * density).coerceIn(0f, min(w, h) / 2)
          cornerRadii[corner * 2] = r
          cornerRadii[corner * 2 + 1] = r
        }
        path.rewind()
        path.addRoundRect(shapeRect, cornerRadii, Path.Direction.CW)
        canvas.drawPath(path, fallbackPaint)
      }
      canvas.restoreToCount(save)
    }
  }
}

private fun Double.finiteFloat(default: Float): Float =
  if (isFinite()) coerceIn(-1_000_000.0, 1_000_000.0).toFloat() else default

private fun Float.unit(): Float = coerceIn(0f, 1f)

private val MaterialNames = listOf("optics", "colorControls", "lighting", "finish", "extras", "tint")

// These effects contain only a radius and edge mode, never pixels or a source node.
private val gaussianEffects = LruCache<Float, RenderEffect>(8)
private fun gaussianBlur(radius: Float): RenderEffect =
  gaussianEffects.get(radius) ?: RenderEffect.createBlurEffect(radius, radius, Shader.TileMode.CLAMP)
    .also { gaussianEffects.put(radius, it) }

private fun FloatArray.matches(value: List<Double>): Boolean =
  size == value.size && indices.all { this[it] == value[it].finiteFloat(0f) }

private val shaderSources = HashMap<Boolean, String>()

private fun shaderSource(context: Context, translucent: Boolean): String =
  shaderSources.getOrPut(translucent) {
    val asset = if (translucent) "dev.liquidglass.translucent.agsl" else "dev.liquidglass.engine.agsl"
    context.assets.open(asset).bufferedReader().use { it.readText() }
  }
