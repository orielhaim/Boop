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
import android.graphics.Shader
import android.os.Build
import android.util.Log
import android.view.ViewTreeObserver
import com.facebook.react.uimanager.PointerEvents
import com.facebook.react.uimanager.ReactPointerEventsView
import expo.modules.kotlin.AppContext
import expo.modules.kotlin.views.ExpoView
import kotlin.math.abs
import kotlin.math.ceil
import kotlin.math.cos
import kotlin.math.floor
import kotlin.math.max
import kotlin.math.sin
import kotlin.math.sqrt

private const val MaxShapes = 8
private const val SceneHeader = 9
private const val ShapeStride = 14
private const val MaterialStride = 46
private const val MaterialUniforms = 48
private const val OpticalPixelBudget = 196608f
private const val EngineTag = "LiquidGlassEngine"

internal class GlassOpticsView(context: Context, private val modules: AppContext) :
  ExpoView(context, modules), ReactPointerEventsView {
  override var pointerEvents: PointerEvents = PointerEvents.AUTO
  var sourceId: String? = null
  var captureEnabled = true
  var sampleWindow = false
  var refractContent = false
    set(value) {
      if (field == value) return
      field = value
      effectDirty = true
    }
  var clipContent = false
    set(value) {
      if (field == value) return
      field = value
      effectDirty = true
    }
  var contentPassthrough = false
  private var contentEffectActive = false
  private var contentNode: RenderNode? = null
  private val previousContentBounds = Rect()
  private var previousContentScale = 1f
  private var blurEffect: RenderEffect? = null
  private var blurRadius = 0f
  private var blurTileMode: Shader.TileMode? = null
  var fallbackColor = Color.rgb(32, 34, 40)
    set(value) {
      if (field == value) return
      field = value
      effectDirty = true
    }

  private val density = resources.displayMetrics.density
  private val effectNode = if (Build.VERSION.SDK_INT >= 33) RenderNode("Glass region") else null
  private val platformBackdrop = if (Build.VERSION.SDK_INT >= 33) runCatching {
    RenderNode::class.java.getMethod("setBackdropRenderEffect", RenderEffect::class.java)
  }.getOrNull() else null
  private val fallbackPaint = Paint(Paint.ANTI_ALIAS_FLAG)
  private val path = Path()
  private val cornerRadii = FloatArray(8)
  private val shapeRect = RectF()
  private val sampleBounds = Rect()
  private val previousBounds = Rect()
  private val sourceToRenderer = Matrix()
  private val nextTransform = Matrix()
  private val rendererToGlobal = Matrix()
  private val globalToRenderer = Matrix()
  private val rectUniform = FloatArray(MaxShapes * 4)
  private val verticalCornerUniform = FloatArray(MaxShapes * 4)
  private val cornerUniform = FloatArray(MaxShapes * 4)
  private val transformUniform = FloatArray(MaxShapes * 4)
  private val shapeMaterials = FloatArray(MaxShapes * MaterialUniforms)
  private val baseMaterial = FloatArray(MaterialUniforms)

  private var source: GlassBackdropView? = null
  private var effectDirty = true
  private var effectOriginX = 0
  private var effectOriginY = 0
  private var lastFallback = 0
  private var previousScale = 1f
  private var previousWindowMode = false
  private var useWindow = false
  private var failed = false
  private var scene = FloatArray(SceneHeader)
  private var material = FloatArray(MaterialStride)
  private var observer: ViewTreeObserver? = null

  init {
    setWillNotDraw(false)
  }

  // Fabric owns the layout of foreground children, including absolute portal layers.
  override fun onLayout(changed: Boolean, left: Int, top: Int, right: Int, bottom: Int) = Unit

  fun setGeometry(value: List<Double>) {
    if (value.size < SceneHeader || value.size > SceneHeader + MaxShapes * ShapeStride ||
        (value.size - SceneHeader) % ShapeStride != 0) return
    if (!updateValues(value, scene) { scene = it }) return
    effectDirty = true
    invalidate()
  }

  fun setOptics(value: List<Double>) {
    if (value.size < MaterialStride || value.size > MaterialStride * (MaxShapes + 1) ||
        value.size % MaterialStride != 0) return
    if (!updateValues(value, material) { material = it }) return
    effectDirty = true
    invalidate()
  }

  private inline fun updateValues(value: List<Double>, storage: FloatArray, replace: (FloatArray) -> Unit): Boolean {
    val resized = value.size != storage.size
    val target = if (resized) FloatArray(value.size).also(replace) else storage
    var changed = resized
    for (i in value.indices) {
      val next = value[i].finiteFloat(0f)
      if (target[i] == next) continue
      target[i] = next
      changed = true
    }
    return changed
  }

  private val preDraw = ViewTreeObserver.OnPreDrawListener {
    updateSource()
    true
  }

  fun sourceRecorded() {
    invalidate()
  }

  override fun onAttachedToWindow() {
    super.onAttachedToWindow()
    observer = viewTreeObserver
    observer?.addOnPreDrawListener(preDraw)
  }

  override fun onDetachedFromWindow() {
    observer?.takeIf { it.isAlive }?.removeOnPreDrawListener(preDraw)
    observer = null
    bindSource(null)
    clearContentEffect()
    discardClippedContent()
    forgetRegion()
    super.onDetachedFromWindow()
  }

  override fun onWindowVisibilityChanged(visibility: Int) {
    super.onWindowVisibilityChanged(visibility)
    if (visibility != VISIBLE) {
      useWindow = false
      clearContentEffect()
      discardClippedContent()
      bindSource(null)
      forgetRegion()
    } else {
      invalidate()
    }
  }

  fun commit() {
    // Resolve once at pre-draw, after all props and view transforms are applied.
    invalidate()
  }

  private fun forgetRegion() {
    effectNode?.setRenderEffect(null)
    if (previousWindowMode) runCatching { platformBackdrop?.invoke(effectNode, null) }
    effectNode?.discardDisplayList()
    previousWindowMode = false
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
    val allowed = captureEnabled && effectNode != null && !failed && allowsGlass(modules)
    if (refractContent) {
      bindSource(null)
      val count = (scene.size - SceneHeader) / ShapeStride
      if (usesClippedContentRegion()) {
        clearContentEffect()
        if (!allowed || contentPassthrough) discardClippedContent()
        return
      }
      discardClippedContent()
      if (!allowed || contentPassthrough || (count == 0 && !clipContent)) {
        clearContentEffect()
      } else if (effectDirty || !contentEffectActive) {
        try {
          setRenderEffect(makeEffect(count, 0, 0))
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
    discardClippedContent()
    clearContentEffect()
    val window = allowed && sampleWindow && platformBackdrop != null
    if (useWindow != window) {
      useWindow = window
      forgetRegion()
      effectDirty = true
      invalidate()
    }
    val id = sourceId
    if (!allowed || window || id == null) {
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
      previousBounds.setEmpty()
      invalidate()
    }
  }

  private fun clearContentEffect() {
    if (!contentEffectActive) return
    setRenderEffect(null)
    contentEffectActive = false
  }

  private fun discardClippedContent() {
    val node = contentNode ?: return
    node.setRenderEffect(null)
    node.discardDisplayList()
    contentNode = null
    previousContentBounds.setEmpty()
    effectDirty = true
  }

  private fun usesClippedContentRegion(): Boolean =
    clipContent && material.size == MaterialStride && background == null && foreground == null

  override fun dispatchDraw(canvas: Canvas) {
    if (!refractContent || !usesClippedContentRegion() || contentPassthrough || failed || !captureEnabled ||
        !canvas.isHardwareAccelerated || !allowsGlass(modules)) {
      super.dispatchDraw(canvas)
      return
    }
    val count = (scene.size - SceneHeader) / ShapeStride
    if (count == 0) return
    val refraction = abs(material[1]).coerceAtMost(2f) * material[3].coerceIn(0f, 36f) *
      (1 + material[4].coerceIn(0f, 0.6f))
    val zoom = abs(material[5]).coerceAtMost(1f) * material[2].coerceIn(0f, 80f)
    val blur = material[0].coerceIn(0f, 36f)
    val padding = density * (max(refraction + zoom, abs(material[23]).coerceAtMost(60f)) +
      blur * 2 + scene[0].coerceIn(0f, 80f) * 0.25f + scene[7].coerceIn(0f, 24f) * 2.5f + 2f)
    if (!boundScene(count, padding)) return
    val scale = if (blur >= 1f) scaleForBounds(sampleBounds) else 1f
    try {
      val node = contentNode ?: RenderNode("Glass content region").also { contentNode = it }
      val boundsChanged = previousContentBounds != sampleBounds || previousContentScale != scale
      if (boundsChanged) {
        node.setPosition(0, 0, ceil(sampleBounds.width() * scale).toInt(), ceil(sampleBounds.height() * scale).toInt())
        previousContentBounds.set(sampleBounds)
        previousContentScale = scale
      }
      if (boundsChanged || effectDirty || !node.hasDisplayList()) {
        node.setRenderEffect(makeEffect(count, sampleBounds.left, sampleBounds.top, scale))
        effectDirty = false
      }
      val recording = node.beginRecording()
      try {
        recording.scale(scale, scale)
        recording.translate(-sampleBounds.left.toFloat(), -sampleBounds.top.toFloat())
        super.dispatchDraw(recording)
      } finally {
        node.endRecording()
      }
      drawRegion(canvas, node, scale)
    } catch (error: Exception) {
      Log.w(EngineTag, "Unable to render the glass content region", error)
      failed = true
      discardClippedContent()
      super.dispatchDraw(canvas)
    }
  }

  override fun onDraw(canvas: Canvas) {
    super.onDraw(canvas)
    if (refractContent) return
    val count = (scene.size - SceneHeader) / ShapeStride
    if (count == 0) return

    val node = effectNode
    val backdrop = source?.recording
    val ready = backdrop?.hasDisplayList() == true
    if (node != null && canvas.isHardwareAccelerated && !failed && captureEnabled &&
        allowsGlass(modules) && (ready || useWindow) && drawOptics(canvas, node, backdrop, count)) return

    drawFallback(canvas, count)
  }

  private fun drawOptics(canvas: Canvas, node: RenderNode, backdrop: RenderNode?, count: Int): Boolean {
    try {
      var sampleRadius = 18f
      for (i in material.indices step MaterialStride) {
        val blurGuard = if (material[i + 29] >= 0.999f && material.size == MaterialStride) 2f else 1f
        val blur = blurGuard * material[i].coerceIn(0f, 36f)
        val inner = abs(material[i + 1]).coerceAtMost(2f) *
          material[i + 3].coerceIn(0f, 36f) * (1 + material[i + 4].coerceIn(0f, 0.6f)) +
          abs(material[i + 5]).coerceAtMost(1f) * material[i + 2].coerceIn(0f, 80f)
        val shadow = material[i + 40].coerceIn(0f, 80f) + max(abs(material[i + 38]), abs(material[i + 39])).coerceAtMost(60f)
        val outer = abs(material[i + 23]).coerceAtMost(60f)
        sampleRadius = max(sampleRadius, max(blur + max(inner, outer), shadow))
      }
      val padding = density * (sampleRadius + scene[0].coerceIn(0f, 80f) * 0.25f + scene[7].coerceIn(0f, 24f) * 2.5f)
      if (!boundScene(count, padding)) return true

      val tile = max(1, (16 * density).toInt())
      sampleBounds.set(
        Math.floorDiv(sampleBounds.left, tile) * tile,
        Math.floorDiv(sampleBounds.top, tile) * tile,
        -Math.floorDiv(-sampleBounds.right, tile) * tile,
        -Math.floorDiv(-sampleBounds.bottom, tile) * tile,
      )
      val scale = if (!useWindow && sharedBackdropPreblur(count) && material[0] >= 1f) {
        scaleForBounds(sampleBounds)
      } else 1f
      if (effectOriginX != sampleBounds.left || effectOriginY != sampleBounds.top || scale != previousScale) {
        effectDirty = true
      }
      if (sampleBounds != previousBounds || scale != previousScale ||
          !node.hasDisplayList() || lastFallback != fallbackColor) {
        if (useWindow) {
          node.setPosition(sampleBounds)
        } else {
          node.setPosition(0, 0, ceil(sampleBounds.width() * scale).toInt(), ceil(sampleBounds.height() * scale).toInt())
        }
        val recording = node.beginRecording()
        try {
          if (useWindow) {
            // A transparent node supplies bounds for the platform backdrop effect.
            recording.drawColor(Color.TRANSPARENT)
          } else {
            recording.drawColor(fallbackColor)
            recording.scale(scale, scale)
            recording.translate(-sampleBounds.left.toFloat(), -sampleBounds.top.toFloat())
            recording.concat(sourceToRenderer)
            if (backdrop != null) recording.drawRenderNode(backdrop)
          }
        } finally {
          node.endRecording()
        }
        previousBounds.set(sampleBounds)
        previousScale = scale
        lastFallback = fallbackColor
      }

      if (effectDirty) {
        val effect = makeEffect(count, sampleBounds.left, sampleBounds.top, scale)
        if (useWindow) {
          platformBackdrop?.invoke(node, effect)
          previousWindowMode = true
        } else {
          node.setRenderEffect(effect)
        }
        effectOriginX = sampleBounds.left
        effectOriginY = sampleBounds.top
        effectDirty = false
      }
      if (useWindow) canvas.drawRenderNode(node) else drawRegion(canvas, node, scale)
      return true
    } catch (error: Exception) {
      Log.w(EngineTag, "Unable to render glass", error)
      failed = true
      bindSource(null)
      forgetRegion()
      return false
    }
  }

  private fun boundScene(count: Int, padding: Float): Boolean {
    sampleBounds.setEmpty()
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
    }
    val edge = ceil(padding).toInt()
    return sampleBounds.intersect(-edge, -edge, width + edge, height + edge)
  }

  private fun scaleForBounds(bounds: Rect): Float =
    sqrt(OpticalPixelBudget / (bounds.width().toFloat() * bounds.height())).coerceIn(0.35f, 1f)

  private fun drawRegion(canvas: Canvas, node: RenderNode, scale: Float) {
    val save = canvas.save()
    canvas.translate(sampleBounds.left.toFloat(), sampleBounds.top.toFloat())
    canvas.scale(1f / scale, 1f / scale)
    canvas.drawRenderNode(node)
    canvas.restoreToCount(save)
  }

  private fun sharedBackdropPreblur(count: Int): Boolean =
    material.size != (count + 1) * MaterialStride && material[29] >= 0.999f

  private fun makeEffect(count: Int, originX: Int, originY: Int, scale: Float = 1f): RenderEffect {
    val pixelDensity = density * scale
    val pass = when {
      !refractContent -> GlassPass.Backdrop
      clipContent -> GlassPass.ClippedForeground
      else -> GlassPass.Foreground
    }
    val varied = material.size == (count + 1) * MaterialStride && count > 0
    val preblurred = !varied && when (pass) {
      GlassPass.Backdrop -> sharedBackdropPreblur(count)
      GlassPass.ClippedForeground -> true
      GlassPass.Foreground -> false
    }
    val program = GlassProgram(pass, varied, preblurred, if (count <= 2) 2 else MaxShapes)
    val uniforms = program.binder(context)
    val shader = uniforms.shader

    for (index in 0 until count) {
      val n = SceneHeader + index * ShapeStride
      val halfWidth = scene[n + 2].coerceAtLeast(0f) * pixelDensity / 2
      val halfHeight = scene[n + 3].coerceAtLeast(0f) * pixelDensity / 2
      val i = index * 4
      rectUniform[i] = scene[n] * pixelDensity + halfWidth - originX * scale
      rectUniform[i + 1] = scene[n + 1] * pixelDensity + halfHeight - originY * scale
      rectUniform[i + 2] = halfWidth
      rectUniform[i + 3] = halfHeight
      for (corner in 0..3) {
        cornerUniform[i + corner] = (scene[n + 4 + corner] * pixelDensity).coerceIn(0f, halfWidth)
        verticalCornerUniform[i + corner] = (scene[n + 10 + corner] * pixelDensity).coerceIn(0f, halfHeight)
      }
      transformUniform[i] = cos(scene[n + 8])
      transformUniform[i + 1] = sin(scene[n + 8])
      transformUniform[i + 2] = scene[n + 9]
    }
    shader.setFloatUniform("shapeRect", rectUniform)
    shader.setFloatUniform("shapeRadii", cornerUniform)
    shader.setFloatUniform("shapeRadiiY", verticalCornerUniform)
    shader.setFloatUniform("shapeTransform", transformUniform)
    shader.setIntUniform("shapeCount", count)
    shader.setFloatUniform("fieldSigma", scene[7].coerceIn(0f, 24f) * pixelDensity)
    shader.setFloatUniform("materialRadius", scene[8].coerceIn(0f, 80f) * pixelDensity)
    shader.setFloatUniform("mergeRadius", scene[0].coerceIn(0f, 80f) * pixelDensity)
    writeMaterial(0, baseMaterial, 0, pixelDensity)
    uniforms.setMaterial(baseMaterial)
    if (varied) {
      for (i in 0 until count) writeMaterial((i + 1) * MaterialStride, shapeMaterials, i * MaterialUniforms, pixelDensity)
      shader.setFloatUniform("shapeMaterials", shapeMaterials)
    }
    shader.setFloatUniform("fallback", Color.red(fallbackColor) / 255f,
      Color.green(fallbackColor) / 255f, Color.blue(fallbackColor) / 255f, 1f)
    shader.setFloatUniform("lightA", scene[1] * pixelDensity - originX * scale,
      scene[2] * pixelDensity - originY * scale, scene[3].coerceIn(0f, 2f))
    shader.setFloatUniform("lightB", scene[4] * pixelDensity - originX * scale,
      scene[5] * pixelDensity - originY * scale, scene[6].coerceIn(0f, 2f))
    val radius = if (preblurred) material[0].coerceIn(0f, 36f) * pixelDensity else 0f
    val lens = RenderEffect.createRuntimeShaderEffect(shader, "backdrop")
    if (radius <= 0.01f) return lens
    val tileMode = if (refractContent) Shader.TileMode.DECAL else Shader.TileMode.CLAMP
    val cached = blurEffect
    val blur = if (cached != null && blurRadius == radius && blurTileMode == tileMode) cached else {
      RenderEffect.createBlurEffect(radius, radius, tileMode).also {
        blurRadius = radius
        blurTileMode = tileMode
        blurEffect = it
      }
    }
    return RenderEffect.createChainEffect(lens, blur)
  }

  private fun writeMaterial(from: Int, to: FloatArray, i: Int, pixelDensity: Float) {
    to[i] = material[from].coerceIn(0f, 36f) * pixelDensity
    to[i + 1] = material[from + 1].coerceIn(-2f, 2f)
    to[i + 2] = material[from + 2].coerceIn(0f, 80f) * pixelDensity
    to[i + 3] = material[from + 3].coerceIn(0f, 36f) * pixelDensity
    for (j in 0..2) to[i + 4 + j] = material[from + 6 + j].coerceIn(0f, 3f)
    to[i + 7] = material[from + 9].coerceIn(-1f, 2f)
    to[i + 8] = material[from + 10].unit()
    to[i + 9] = material[from + 11].unit()
    to[i + 10] = material[from + 12].coerceIn(0f, 16f) * pixelDensity
    to[i + 11] = material[from + 13].unit()
    to[i + 12] = material[from + 14].unit()
    to[i + 13] = material[from + 15].unit()
    to[i + 14] = material[from + 16].unit()
    to[i + 15] = material[from + 4].coerceIn(0f, 0.6f)
    to[i + 16] = material[from + 5].coerceIn(-1f, 1f)
    to[i + 17] = 0.75f
    to[i + 18] = 14f * pixelDensity
    to[i + 19] = material[from + 17].unit()
    for (j in 0..3) to[i + 20 + j] = material[from + 18 + j].unit()
    to[i + 24] = material[from + 22].unit()
    to[i + 25] = material[from + 23].coerceIn(-60f, 60f) * pixelDensity
    to[i + 26] = material[from + 24].coerceIn(0.01f, 80f) * pixelDensity
    to[i + 27] = material[from + 25].unit()
    to[i + 28] = material[from + 26].unit()
    to[i + 29] = material[from + 27].coerceIn(0f, 2f)
    to[i + 30] = material[from + 28].unit()
    to[i + 31] = material[from + 29].unit()
    for (j in 0..3) to[i + 32 + j] = material[from + 30 + j].unit()
    to[i + 36] = material[from + 34].unit()
    to[i + 37] = material[from + 35].coerceIn(0.1f, 12f)
    to[i + 38] = material[from + 36]
    to[i + 39] = material[from + 37].unit()
    for (j in 0..1) to[i + 40 + j] = material[from + 38 + j].coerceIn(-60f, 60f) * pixelDensity
    to[i + 42] = material[from + 40].coerceIn(0f, 80f) * pixelDensity
    to[i + 43] = material[from + 41].coerceIn(0f, 16f) * pixelDensity
    to[i + 44] = material[from + 42].coerceIn(0f, 160f) * pixelDensity
    to[i + 45] = material[from + 43].unit()
    to[i + 46] = material[from + 44].unit()
    to[i + 47] = material[from + 45].unit()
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
          cornerRadii[corner * 2] = (scene[n + 4 + corner] * density).coerceIn(0f, w / 2)
          cornerRadii[corner * 2 + 1] = (scene[n + 10 + corner] * density).coerceIn(0f, h / 2)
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

private var cachedShader: String? = null

internal fun shaderSource(context: Context): String =
  cachedShader ?: context.assets.open("dev.liquidglass.engine.agsl")
    .bufferedReader().use { it.readText() }.also { cachedShader = it }
