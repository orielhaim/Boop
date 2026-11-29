package dev.liquidglass.engine

import android.content.Context
import android.graphics.RuntimeShader
import android.util.LruCache
import androidx.annotation.MainThread

internal enum class GlassPass {
  Backdrop,
  Foreground,
  ClippedForeground,
}

internal data class GlassProgram(
  val pass: GlassPass,
  val variedMaterials: Boolean,
  val preblurred: Boolean,
  val shapeCapacity: Int,
) {
  @MainThread
  fun binder(context: Context): GlassUniforms =
    shaders.get(this) ?: GlassUniforms(compile(shaderSource(context))).also { shaders.put(this, it) }

  fun compile(source: String): RuntimeShader {
    // Runtime branches retain the other pass and its samples in HWUI's generated program.
    val specialized = source
      .constant("refractContent", pass != GlassPass.Backdrop)
      .constant("clipContent", pass == GlassPass.ClippedForeground)
      .constant("usesShapeMaterials", variedMaterials)
      .constant("preblurred", preblurred)
      .replace("i < 8;", "i < $shapeCapacity;")
    return RuntimeShader(specialized)
  }
}

internal class GlassUniforms(val shader: RuntimeShader) {
  private val uploadedMaterial = FloatArray(materialNames.size * 4) { Float.NaN }
  private val vector = FloatArray(4)

  fun setMaterial(values: FloatArray) {
    for (slot in materialNames.indices) {
      val offset = slot * 4
      if (values[offset] == uploadedMaterial[offset] &&
          values[offset + 1] == uploadedMaterial[offset + 1] &&
          values[offset + 2] == uploadedMaterial[offset + 2] &&
          values[offset + 3] == uploadedMaterial[offset + 3]) continue
      values.copyInto(vector, 0, offset, offset + 4)
      shader.setFloatUniform(materialNames[slot], vector)
      vector.copyInto(uploadedMaterial, offset)
    }
  }
}

private val materialNames = listOf(
  "optics", "colorControls", "lighting", "finish", "extras", "tint",
  "lens", "tone", "faceFill", "rimControls", "shadowControls", "touchControls",
)

// RenderEffect snapshots the builder's uniforms, so a later draw can reuse the
// builder without changing an effect already submitted to RenderThread.
private val shaders = LruCache<GlassProgram, GlassUniforms>(12)

private fun String.constant(name: String, enabled: Boolean): String =
  replace("uniform int $name;", "const int $name = ${if (enabled) 1 else 0};")
