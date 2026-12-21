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
import android.view.View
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
import kotlin.math.min
import kotlin.math.sin

private const val MaxShapes = 8
internal const val SceneHeader = 7
internal const val ShapeStride = 10
private const val MaterialStride = 22
private const val MaterialUniforms = 24
private const val EngineTag = "LiquidGlassEngine"

internal class GlassOpticsView(context: Context, private val modules: AppContext) :
  ExpoView(context, modules), ReactPointerEventsView {
  // ExpoView extends LinearLayout. A native layout pass after Fabric has
  // placed an absolute child would otherwise move the child to (0, 0).
  override fun onLayout(changed: Boolean, left: Int, top: Int, right: Int, bottom: Int) = Unit

  // Both RN's touch target helper and Gesture Handler query this interface.
  // A full-window optical pass must never swallow an outside press.
  override val pointerEvents: PointerEvents
    get() = when {
      projectContent -> PointerEvents.BOX_NONE
      refractContent -> PointerEvents.AUTO
      else -> PointerEvents.NONE
    }

  var sourceId: String? = null
  var frameChannel: GlassFrameChannel? = null
    set(value) {
      if (field === value) return
      field?.detach(this)
      field = value
      if (isAttachedToWindow) value?.attach(this)
    }

  fun applyFrame(
    geometry: List<Double>, optics: List<Double>, effects: List<Double>,
    projection: List<Double>, blur: Double, coating: Double,
  ) {
    setOptics(optics)
    setEffects(effects)
    setProjection(projection)
    setBackdropBlur(blur)
    setCoatingProgress(coating)
    setGeometry(geometry)
  }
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
  var clipContent = false
    set(value) {
      if (field == value) return
      field = value
      effectDirty = true
    }
  var projectionSource: String? = null
  var projectContent = false
    set(value) {
      if (value == field) return
      field = value
      if (!value) releaseProjection()
      effectDirty = true
    }
  private var projection: GlassProjection? = null
  private var projected: GlassBackdropView? = null
  private var projecting = false
  private val effects = FloatArray(10)
  private var lensLayer: RenderNode? = null
  private var lensContentDirty = true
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
  private val programs = arrayOfNulls<RuntimeShader>(GlassProgram.entries.size)
  private fun program(pass: GlassProgram): RuntimeShader? {
    val shader = programs[pass.ordinal] ?: pass.acquire(context)?.also { programs[pass.ordinal] = it }
    return shader ?: when (pass) {
      GlassProgram.Transfer -> program(GlassProgram.Optical)
      GlassProgram.Lens -> program(GlassProgram.Optical)
      GlassProgram.Foreground -> program(GlassProgram.Content)
      else -> null
    }
  }
  private val optics get() = program(
    if (refractContent && !clipContent && count == 1 && material.size == MaterialStride)
      GlassProgram.Lens
    else if (projectContent && count <= 2 && material.size == MaterialStride &&
        material[0] == 0f && coatingProgress == 0f && !refractContent) GlassProgram.Transfer
    else GlassProgram.Optical
  )
  private val portal get() = program(if (count <= 2) GlassProgram.Foreground else GlassProgram.Content)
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
    val countChanged = scene.size != value.size
    if (countChanged) scene = FloatArray(value.size)
    for (i in scene.indices) scene[i] = value[i].finiteFloat(0f)
    effectDirty = true
    boundsDirty = true
    if (countChanged) commit() else invalidate()
  }

  fun setEffects(values: List<Double>?) {
    if (values != null && values.size != 7 && values.size != effects.size) return
    var changed = false
    for (i in effects.indices) {
      val next = values?.getOrNull(i)?.finiteFloat(0f) ?: 0f
      if (effects[i] != next) {
        effects[i] = next
        changed = true
      }
    }
    if (!changed) return
    effectDirty = true
    boundsDirty = true
    invalidate()
  }

  fun setProjection(values: List<Double>?) {
    if (values == null || values.size != 11) {
      releaseProjection()
      projection = null
    } else {
      val layer = projection ?: GlassProjection(density).also { projection = it }
      layer.update(values)
    }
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
    invalidate()
  }

  override fun onSizeChanged(w: Int, h: Int, oldw: Int, oldh: Int) {
    super.onSizeChanged(w, h, oldw, oldh)
    boundsDirty = true
    lensContentDirty = true
    projection?.dirty = true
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
    frameChannel?.attach(this)
    commit()
  }

  override fun onDetachedFromWindow() {
    frameChannel?.detach(this)
    releaseProjection()
    observeSource(false)
    bindSource(null)
    clearContentEffect()
    forgetRegion()
    for (pass in GlassProgram.entries) {
      pass.recycle(programs[pass.ordinal])
      programs[pass.ordinal] = null
    }
    coatingPaint.shader = null
    super.onDetachedFromWindow()
  }

  override fun onWindowVisibilityChanged(visibility: Int) {
    super.onWindowVisibilityChanged(visibility)
    if (visibility != VISIBLE) {
      releaseProjection()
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
    if (refractContent && !clipContent && captureEnabled && isAttachedToWindow)
      GlassPrograms.Lens.prepare(this)
    val needsObservation = isAttachedToWindow && isShown && windowVisibility == VISIBLE &&
      captureEnabled && count > 0 && !failed && !translucent &&
      (sourceId != null || refractContent || projectionSource != null)
    observeSource(needsObservation)
    if (!needsObservation) {
      releaseProjection()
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
    if (projectionSource != null || projected != null) {
      val next = if (allowed && projectContent && projection != null)
        projectionSource?.let { backdropInWindow(it, artwork = true) } else null
      if (next !== projected) releaseProjection()
      if (next != null && next.project(this, projection?.needsSource == true)) {
        projected = next
      } else if (projected != null) releaseProjection()
    }
    if (refractContent) {
      bindSource(null)
      if (!allowed) clearContentEffect()
      else if (lensLayer == null || effectDirty) invalidate()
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

  private fun releaseProjection() {
    projected?.releaseProjection(this)
    projected = null
    if (projecting) projection?.release()
    projecting = false
  }

  override fun onDescendantInvalidated(child: View, target: View) {
    lensContentDirty = true
    projection?.dirty = true
    super.onDescendantInvalidated(child, target)
  }

  override fun dispatchDraw(canvas: Canvas) {
    val layer = projection
    if (!projectContent) {
      if (refractContent && drawContentLens(canvas)) return
      super.dispatchDraw(canvas)
      return
    }
    if (layer == null || count == 0) return
    if (layer.atRest(scene)) {
      if (projecting) layer.release()
      projecting = false
      super.dispatchDraw(canvas)
      return
    }
    val authorized = captureEnabled && !failed && canvas.isHardwareAccelerated && allowsGlass(modules)
    projecting = true
    val draw: (Canvas) -> Unit = { super.dispatchDraw(it) }
    val bind: (RuntimeShader, Int, Int) -> Unit = { shader, x, y -> updateUniforms(shader, count, x, y) }
    try {
      layer.draw(canvas, scene, projected?.recording, if (authorized) portal else null, bind, draw)
    } catch (error: Exception) {
      if (!authorized) throw error
      Log.w(EngineTag, "Unable to project glass content", error)
      failed = true
      commit()
      layer.draw(canvas, scene, null, null, bind, draw)
    }
  }

  // BaseViewManager clears a host View's RenderEffect at every RN property
  // transaction, even if a slow drag sends an identical uniform twice. Keep
  // the filter on a private HWUI node, with the original input subtree intact.
  private fun drawContentLens(canvas: Canvas): Boolean {
    if (captureEnabled && !clipContent) GlassPrograms.Lens.warm(canvas, context)
    if (count == 0 || !captureEnabled || failed || width <= 0 || height <= 0 ||
        !canvas.isHardwareAccelerated || !allowsGlass(modules)) {
      clearContentEffect()
      return false
    }
    val shader = optics ?: return false
    val node = lensLayer ?: RenderNode("Glass content lens").also {
      lensLayer = it
      effectDirty = true
    }
    if (lensContentDirty || !node.hasDisplayList() || node.width != width || node.height != height) {
      node.setPosition(0, 0, width, height)
      val recording = node.beginRecording()
      try {
        super.dispatchDraw(recording)
      } finally {
        node.endRecording()
      }
      lensContentDirty = false
    }
    if (effectDirty) {
      try {
        updateUniforms(shader, count, 0, 0)
        val lens = RenderEffect.createRuntimeShaderEffect(shader, "backdrop")
        node.setRenderEffect(if (backdropBlurRadius > 0f)
          RenderEffect.createChainEffect(lens, gaussianBlur(backdropBlurRadius, Shader.TileMode.DECAL))
          else lens)
        effectDirty = false
      } catch (error: Exception) {
        Log.w(EngineTag, "Unable to refract glass content", error)
        failed = true
        commit()
        return false
      }
    }
    canvas.drawRenderNode(node)
    return true
  }

  private fun clearContentEffect() {
    val node = lensLayer ?: return
    node.setRenderEffect(null)
    node.discardDisplayList()
    lensLayer = null
    lensContentDirty = true
    invalidate()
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
    val shader = program(GlassProgram.Coating) ?: return false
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
    val spread = density * (shadowReach() + fusionReach()) + 2f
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

  private fun shadowReach() = if (effects[5] > 0f)
    effects[5].coerceAtMost(80f) + abs(effects[6]).coerceAtMost(40f) else 14f

  private fun fusionReach() = (count - 1) * max(
    scene[0].coerceIn(0f, 80f) * 0.25f, effects[0].coerceIn(0f, 40f) * 0.8f)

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
    val padding = density * (max(max(18f, shadowReach()), sampleRadius) + fusionReach()) + 3f * backdropBlurRadius
    // HWUI uses the canvas clip to size the filter output. For settled rounded
    // boxes, this margin contains the shader's shadow and every shifted sample,
    // including antialiasing and interpolation. Blur still has the padded input.
    val outputPadding = density * max(shadowReach(), sampleRadius) + 2f
    var cropOutput = merge == 0f && effects[0] == 0f && outputPadding < padding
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
        val maxRadius = if (scene[n + 9] == 3f) (if (corner == 0) halfWidth else halfHeight)
          else min(halfWidth, halfHeight)
        cornerUniform[i + corner] = (scene[n + 4 + corner] * density).coerceIn(0f, maxRadius)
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
    shader.setIntUniform("refractContent", if (refractContent) (if (clipContent) 2 else 1) else 0)
    shader.setFloatUniform("fieldOptions", effects[0].coerceIn(0f, 40f) * density,
      effects[5].coerceIn(0f, 80f) * density, effects[6].coerceIn(-40f, 40f) * density)
    shader.setFloatUniform("pointerLight", effects[1] * density - originX, effects[2] * density - originY,
      effects[3].coerceIn(0f, 500f) * density, effects[4].coerceIn(0f, 2f))
    shader.setFloatUniform("lensOptions", effects[7].coerceIn(-48f, 48f) * density,
      effects[8].coerceIn(-48f, 48f) * density, effects[9].unit())
    shader.setFloatUniform("mergeRadius", scene[0].coerceIn(0f, 80f) * density)
    applyMaterial(shader, count)
    shader.setFloatUniform("fallback", Color.red(fallbackColor) / 255f,
      Color.green(fallbackColor) / 255f, Color.blue(fallbackColor) / 255f, 1f)
    shader.setFloatUniform("lightA", scene[1] * density - originX,
      scene[2] * density - originY, scene[3].coerceIn(0f, 2f))
    shader.setFloatUniform("lightB", scene[4] * density - originX,
      scene[5] * density - originY, scene[6].coerceIn(0f, 2f))
  }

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
      } else if (scene[n + 9] == 3f) {
        canvas.drawRoundRect(shapeRect, (scene[n+4] * density).coerceIn(0f,w/2),
          (scene[n+5] * density).coerceIn(0f,h/2), fallbackPaint)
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

internal fun Double.finiteFloat(default: Float): Float =
  if (isFinite()) coerceIn(-1_000_000.0, 1_000_000.0).toFloat() else default

internal fun Float.unit(): Float = coerceIn(0f, 1f)

private val MaterialNames = listOf("optics", "colorControls", "lighting", "finish", "extras", "tint")

// These effects contain only a radius and edge mode, never pixels or a source node.
private val gaussianEffects = LruCache<Int, RenderEffect>(64)
internal fun gaussianBlur(radius: Float, mode: Shader.TileMode = Shader.TileMode.CLAMP): RenderEffect {
  val step = max(1, (radius * 2f + 0.5f).toInt())
  val key = if (mode == Shader.TileMode.CLAMP) step else -step
  return gaussianEffects.get(key) ?: RenderEffect.createBlurEffect(step / 2f, step / 2f, mode)
    .also { gaussianEffects.put(key, it) }
}

private fun FloatArray.matches(value: List<Double>): Boolean =
  size == value.size && indices.all { this[it] == value[it].finiteFloat(0f) }
