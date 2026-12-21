package dev.liquidglass.engine

import android.content.Context
import android.graphics.Canvas
import android.graphics.Color
import android.graphics.RenderEffect
import android.graphics.RenderNode
import android.graphics.RuntimeShader
import android.graphics.Shader
import android.os.Build
import android.os.Handler
import android.os.Looper
import android.util.Log
import android.view.View
import java.lang.ref.WeakReference
import kotlin.concurrent.thread

/**
 * Numeric builders are checked out on the UI thread. A view never lends its
 * mutable uniforms to another live view. Input RenderEffects stay with the
 * consumer and cannot keep source nodes or a window alive via this cache.
 */
internal enum class GlassProgram(private val asset: String, private val capacity: Int) {
  Optical("engine", 4),
  Content("engine", 1),
  Coating("translucent", 2),
  Lens("lens", 1),
  Transfer("transfer", 2),
  Foreground("foreground", 2);

  @Volatile private var source: String? = null
  private val idle = ArrayDeque<RuntimeShader>(capacity)

  fun compile(context: Context): RuntimeShader? = runCatching {
    val text = source ?: context.assets.open("dev.liquidglass.$asset.agsl")
      .bufferedReader().use { it.readText() }.also { source = it }
    RuntimeShader(text)
  }.onFailure { Log.w("LiquidGlassEngine", "Cannot compile $asset", it) }.getOrNull()

  fun acquire(context: Context) = idle.removeLastOrNull() ?: compile(context)
  fun recycle(shader: RuntimeShader?) {
    if (shader != null && idle.size < capacity) idle.addLast(shader)
  }
}

internal enum class GlassPrograms(private vararg val passes: GlassProgram) {
  Projection(GlassProgram.Transfer, GlassProgram.Foreground),
  Lens(GlassProgram.Lens);

  private var preparing = false
  private var warmed = false
  private var pending = false

  fun prepare(view: View) {
    if (Build.VERSION.SDK_INT < 33 || preparing || warmed || pending) return
    preparing = true
    val context = view.context.applicationContext
    val owner = WeakReference(view)
    thread(name = "Glass program preparation", isDaemon = true, priority = Thread.MIN_PRIORITY) {
      val compiled = passes.map { it.compile(context) }
      Handler(Looper.getMainLooper()).post {
        preparing = false
        passes.forEachIndexed { index, program -> program.recycle(compiled[index]) }
        pending = compiled.all { it != null }
        if (pending) owner.get()?.invalidate()
      }
    }
  }

  // Exercise each HWUI path on a tiny synthetic input. The warmup draws
  // transparent pixels, never reads a window, and runs only once per process.
  fun warm(canvas: Canvas, context: Context) {
    if (!pending || warmed || !canvas.isHardwareAccelerated) return
    pending = false
    warmed = true
    runCatching {
      for (pass in passes) {
        val shader = pass.acquire(context) ?: continue
        try {
          val ink = pass != GlassProgram.Transfer
          val node = RenderNode("Glass warmup")
          node.setPosition(0, 0, 16, 16)
          val recording = node.beginRecording()
          try {
            recording.drawColor(if (ink) Color.TRANSPARENT else Color.GRAY)
          } finally {
            node.endRecording()
          }
          shader.setIntUniform("shapeCount", if (pass == GlassProgram.Lens) 1 else 2)
          shader.setFloatUniform("shapeRect", floatArrayOf(6f, 8f, 5f, 5f, 12f, 8f, 3f, 3f).copyOf(32))
          shader.setFloatUniform("shapeTransform", floatArrayOf(1f, 0f, 3f, 0f, 1f).copyOf(32))
          shader.setFloatUniform("shapeRadii", FloatArray(32) { 3f })
          shader.setFloatUniform("fieldOptions", 2f, 2f, 1f)
          shader.setFloatUniform("optics", 0f, 1f, 6f, 3f)
          shader.setFloatUniform("extras", 0f, 0.75f, 0f, 0f)
          val effect = RenderEffect.createRuntimeShaderEffect(shader, "backdrop")
          // The foreground's blur is upstream on the individual content nodes.
          node.setRenderEffect(if (ink) effect else
            RenderEffect.createChainEffect(effect, gaussianBlur(4f, Shader.TileMode.CLAMP)))
          canvas.drawRenderNode(node)
        } finally {
          pass.recycle(shader)
        }
      }
    }.onFailure { Log.w("LiquidGlassEngine", "Skipping HWUI prewarm", it) }
  }
}
