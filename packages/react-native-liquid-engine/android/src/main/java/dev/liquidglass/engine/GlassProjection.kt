package dev.liquidglass.engine

import android.graphics.Canvas
import android.graphics.Path
import android.graphics.Rect
import android.graphics.RectF
import android.graphics.RenderEffect
import android.graphics.RenderNode
import android.graphics.RuntimeShader
import android.graphics.Shader
import kotlin.math.ceil
import kotlin.math.floor
import kotlin.math.max
import kotlin.math.min
import kotlin.math.roundToInt

/**
 * Projects live children from their normal layout into the moving field. No
 * bitmap, reparenting, or duplicate accessibility subtree is involved. Sorted
 * display lists keep the originating artwork below the incoming content.
 */
internal class GlassProjection(
  private val density: Float,
  private val rows: RenderNode = RenderNode("Glass content"),
) {
  private val ink = RenderNode("Glass source artwork")
  private val plane = RenderNode("Glass projected foreground")
  private val bounds = Rect()
  private val target = Rect()
  private val body = RectF()
  private val lobe = RectF()
  private val mask = Path()
  private val values = FloatArray(11)
  private var recordedInk: RenderNode? = null
  var dirty = true
  val needsSource get() = values[8] > 0.001f
  fun atRest(scene: FloatArray): Boolean {
    if (values[4] != 1f || values[5] != 1f || values[7] != 0f || needsSource) return false
    for (i in 0..3) if (kotlin.math.abs(values[i] - scene[SceneHeader + i]) > 0.01f) return false
    return true
  }

  fun update(input: List<Double>) {
    for (i in values.indices) values[i] = input[i].finiteFloat(0f)
    val x = (values[0] * density).roundToInt()
    val y = (values[1] * density).roundToInt()
    val w = (values[2] * density).roundToInt().coerceAtLeast(1)
    val h = (values[3] * density).roundToInt().coerceAtLeast(1)
    if (target.left != x || target.top != y || target.width() != w || target.height() != h) {
      target.set(x, y, x + w, y + h)
      dirty = true
    }
  }

  private fun readRect(out: RectF, scene: FloatArray, i: Int) {
    out.set(scene[i] * density, scene[i + 1] * density,
      (scene[i] + scene[i + 2]) * density, (scene[i + 1] + scene[i + 3]) * density)
  }

  fun draw(
    canvas: Canvas,
    scene: FloatArray,
    source: RenderNode?,
    shader: RuntimeShader?,
    bind: (RuntimeShader, Int, Int) -> Unit,
    content: (Canvas) -> Unit,
  ) {
    if (scene.size < SceneHeader + ShapeStride) return
    readRect(body, scene, SceneHeader)
    if (body.isEmpty) return
    val alpha = values[4].unit()
    val zoom = values[5].coerceIn(0.5f, 2f)
    val scaleX = body.width() / target.width() * zoom
    val scaleY = body.height() / target.height() * zoom
    if (shader == null || !canvas.isHardwareAccelerated) {
      // Ordinary view drawing is also used inside protected windows.
      if (alpha <= 0f) return
      val save = canvas.save()
      try {
        mask.rewind()
        val r = scene[SceneHeader + 4] * density
        val ry = if (scene[SceneHeader + 9] == 3f) scene[SceneHeader + 5] * density else r
        mask.addRoundRect(body, r, ry, Path.Direction.CW)
        canvas.clipPath(mask)
        canvas.translate(body.centerX(), body.centerY())
        canvas.scale(scaleX, scaleY)
        canvas.translate(-target.exactCenterX(), -target.exactCenterY())
        if (alpha < 1f) canvas.saveLayerAlpha(null, (255f * alpha).roundToInt())
        content(canvas)
      } finally {
        canvas.restoreToCount(save)
      }
      return
    }
    val showSource = needsSource && source != null && source.hasDisplayList() &&
      scene.size >= SceneHeader + 2 * ShapeStride
    if (showSource) readRect(lobe, scene, SceneHeader + ShapeStride) else lobe.setEmpty()
    val pad = 2 + ceil(8f * density).toInt()
    bounds.set(floor(body.left).toInt(), floor(body.top).toInt(), ceil(body.right).toInt(), ceil(body.bottom).toInt())
    if (!lobe.isEmpty) bounds.union(floor(lobe.left).toInt(), floor(lobe.top).toInt(),
      ceil(lobe.right).toInt(), ceil(lobe.bottom).toInt())
    bounds.inset(-pad, -pad)
    if (!bounds.intersect(0, 0, canvas.width, canvas.height)) return
    if (alpha > 0.001f) {
      // HWUI can drop this display list as soon as the ink leaves the
      // foreground. Reversals retain the session, not necessarily its list.
      if (dirty || !rows.hasDisplayList()) {
        rows.setPosition(0, 0, target.width(), target.height())
        val recording = rows.beginRecording()
        try {
          recording.translate(-target.left.toFloat(), -target.top.toFloat())
          content(recording)
        } finally {
          rows.endRecording()
        }
        dirty = false
      }
      pose(rows, body, zoom, alpha, values[6])
    }

    if (showSource && source != null) {
      if (recordedInk !== source || !ink.hasDisplayList() ||
          ink.width != source.width || ink.height != source.height) {
        ink.setPosition(0, 0, source.width, source.height)
        val recording = ink.beginRecording()
        try {
          recording.drawRenderNode(source)
        } finally {
          ink.endRecording()
        }
        recordedInk = source
      }
      pose(ink, lobe, values[9].coerceIn(0.5f, 2f), values[8].unit(), values[10])
    } else if (recordedInk != null) {
      recordedInk = null
      ink.discardDisplayList()
    }

    plane.setPosition(bounds)
    val recording = plane.beginRecording()
    try {
      recording.translate(-bounds.left.toFloat(), -bounds.top.toFloat())
      if (showSource) recording.drawRenderNode(ink)
      if (alpha > 0.001f) recording.drawRenderNode(rows)
    } finally {
      plane.endRecording()
    }
    bind(shader, bounds.left, bounds.top)
    val depth = min(74f * density, min(body.width(), body.height()) * 0.3f)
    val bend = values[7].unit()
    shader.setFloatUniform("optics", 0f, bend, depth, depth * 0.92f)
    shader.setFloatUniform("extras", 0.12f * bend, 0.75f, 0f, 1f)
    shader.setIntUniform("usesShapeMaterials", 0)
    shader.setIntUniform("refractContent", 2)
    plane.setRenderEffect(RenderEffect.createRuntimeShaderEffect(shader, "backdrop"))
    canvas.drawRenderNode(plane)
  }

  private fun pose(node: RenderNode, rect: RectF, zoom: Float, alpha: Float, blur: Float) {
    val sx = rect.width() / max(1, node.width) * zoom
    val sy = rect.height() / max(1, node.height) * zoom
    node.setPivotX(0f)
    node.setPivotY(0f)
    node.setScaleX(sx)
    node.setScaleY(sy)
    node.setTranslationX(rect.centerX() - rect.width() * zoom / 2)
    node.setTranslationY(rect.centerY() - rect.height() * zoom / 2)
    node.setAlpha(alpha)
    val radius = blur.coerceIn(0f, 36f) * density / max(0.4f, min(sx, sy))
    node.setRenderEffect(if (radius > 0.35f) gaussianBlur(radius, Shader.TileMode.DECAL) else null)
  }

  fun release() {
    recordedInk = null
    dirty = true
    for (node in arrayOf(rows, ink, plane)) {
      node.setRenderEffect(null)
      node.discardDisplayList()
    }
  }
}
