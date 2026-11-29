package dev.liquidglass.engine

import android.graphics.Color
import android.graphics.HardwareRenderer
import android.graphics.Paint
import android.graphics.PixelFormat
import android.graphics.RenderEffect
import android.graphics.RenderNode
import android.graphics.RuntimeShader
import android.graphics.Shader
import android.media.ImageReader
import androidx.test.platform.app.InstrumentationRegistry
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotEquals
import org.junit.Assert.assertTrue
import org.junit.Test

class GlassShaderTest {
  private val shaderText get() = shaderSource(InstrumentationRegistry.getInstrumentation().targetContext)

  private fun shader(): RuntimeShader = RuntimeShader(shaderText)

  @Test
  fun platformCompilesTheSharedShaderAndAcceptsItsUniformLayout() {
    val shader = shader()
    shader.setIntUniform("shapeCount", 2)
    shader.setFloatUniform("mergeRadius", 24f)
    shader.setFloatUniform("shapeRect", FloatArray(32))
    shader.setFloatUniform("shapeRadii", FloatArray(32))
    shader.setFloatUniform("shapeRadiiY", FloatArray(32))
    shader.setFloatUniform("shapeTransform", FloatArray(32))
    for (uniform in listOf("optics", "colorControls", "lighting", "finish", "extras", "tint", "fallback")) {
      shader.setFloatUniform(uniform, 1f, 1f, 1f, 1f)
    }
    shader.setFloatUniform("lightA", 12f, 4f, 1f)
    shader.setFloatUniform("lightB", 20f, 8f, 0.5f)
    RenderEffect.createRuntimeShaderEffect(shader, "backdrop")
  }

  @Test
  fun coherentUnionFillsTheGapAndBendsTheLiveBackdrop() {
    val split = render(0f, 0f)
    val merged = render(32f, 0f)
    val refracted = render(32f, 2f)
    assertTrue("Separated gap should be transparent", split[0][3] < 8)
    assertTrue("Smooth union should close the gap", merged[0][3] > 200)
    assertNotEquals("Refraction should shift sampling at the edge", merged[1][0], refracted[1][0])
  }

  @Test
  fun joinedShapesBlendTheirMaterialsThroughTheBridge() {
    val pixels = render(32f, 0f, varied = true)
    val center = pixels[0]
    val left = pixels[1]
    assertTrue("The left lens retains its own tint", left[0] > 210 && left[2] < 20)
    assertTrue("Red and blue materials both contribute to the join", center[0] > 90 && center[2] > 90)
    assertTrue("Near equal distance produces near equal tint weights", kotlin.math.abs(center[0] - center[2]) <= 12)
  }

  @Test
  fun contentLensDispersesBlackArtworkWithoutPaintingOverTransparentPixels() {
    val original = render(0f, 0f, content = true)
    val refracted = render(0f, 2f, content = true)
    assertEquals(listOf(0, 0, 0, 255), refracted[5])
    assertEquals(listOf(0, 0, 0, 0), refracted[90])
    assertTrue("Ink should shift inside the lens", original[14] != refracted[14])
    assertTrue("Separated coverage should produce a colored fringe", refracted.any {
      it[3] > 0 && (it[0] != it[1] || it[0] != it[2])
    })
  }

  @Test
  fun aMagnifiedStrokeStaysContinuousAcrossTheCenterOfACapsule() {
    val pixels = render(0f, 0f, content = true, magnification = 0.4f)
    assertTrue("The stroke must cross the center of the lens without a seam", pixels.all {
      it[3] > 240
    })
  }

  @Test
  fun foregroundMaskPreservesInkOnlyInsideTheOpticalField() {
    val preserved = render(0f, 0f, content = true)
    val clipped = render(0f, 0f, content = true, clip = true)
    assertEquals(255, preserved[5][3])
    assertEquals(0, clipped[5][3])
    assertEquals(255, clipped[21][3])
  }

  @Test
  fun gaussianFieldRetainsTheConnectedNeck() {
    val pixels = render(32f, 0f, fieldSigma = 3f)
    assertTrue("The field should still join mirrored contours", pixels[0][3] > 200)
  }

  @Test
  fun offsetShadowAddsFalloffOutsideTheGlass() {
    val clear = render(0f, 0f)
    val shadow = render(0f, 0f, shadow = true)
    assertEquals(0, clear[2][3])
    assertTrue(shadow[2][3] in 10..120)
    assertEquals(clear[1], shadow[1])
  }

  @Test
  fun specializedPassesPreserveRenderedPixels() {
    for (pass in GlassPass.entries) {
      val content = pass != GlassPass.Backdrop
      val clip = pass == GlassPass.ClippedForeground
      val reference = render(32f, 1f, content = content, clip = clip, fieldSigma = 3f, preblur = true)
      val specialized = render(32f, 1f, content = content, clip = clip, fieldSigma = 3f, preblur = true,
        program = GlassProgram(pass, false, true, 2))
      assertEquals(pass.name, reference, specialized)
    }
  }

  @Test
  fun reconfiguringABuilderDoesNotChangeAnExistingEffect() {
    val program = GlassProgram(GlassPass.Backdrop, false, true, 2)
    val reference = render(32f, 1f, preblur = true, program = program)
    val reused = render(32f, 1f, preblur = true, program = program, reuseBuilder = true)
    assertEquals(reference, reused)
  }

  private fun render(
    merge: Float,
    strength: Float,
    varied: Boolean = false,
    content: Boolean = false,
    magnification: Float = 0f,
    clip: Boolean = false,
    fieldSigma: Float = 0f,
    preblur: Boolean = false,
    shadow: Boolean = false,
    program: GlassProgram? = null,
    reuseBuilder: Boolean = false,
  ): List<List<Int>> {
    val size = 96
    val renderer = HardwareRenderer()
    val source = RenderNode("Test stripes")
    val output = RenderNode("Test optical layer")
    try {
      ImageReader.newInstance(size, size, PixelFormat.RGBA_8888, 2).use { reader ->
        source.setPosition(0, 0, size, size)
        val contentCanvas = source.beginRecording()
        val paint = Paint()
        if (magnification > 0f) {
          paint.color = Color.BLACK
          contentCanvas.drawRect(12f, 46f, 78f, 50f, paint)
        } else if (content) {
          paint.color = Color.BLACK
          contentCanvas.drawRect(4f, 30f, 8f, 66f, paint)
          contentCanvas.drawRect(18f, 30f, 24f, 66f, paint)
        } else {
          for (x in 0 until size) {
            paint.color = Color.rgb(x * 2, 80, 215 - x)
            contentCanvas.drawRect(x.toFloat(), 0f, x + 1f, size.toFloat(), paint)
          }
        }
        source.endRecording()

        val shader = program?.compile(shaderText) ?: shader()
        val rects = FloatArray(32)
        if (magnification > 0f) {
          floatArrayOf(48f, 48f, 38f, 16f).copyInto(rects)
        } else {
          floatArrayOf(30f, 48f, 16f, 16f, 66f, 48f, 16f, 16f).copyInto(rects)
        }
        val transforms = FloatArray(32)
        transforms[0] = 1f
        transforms[4] = 1f
        shader.setIntUniform("shapeCount", if (magnification > 0f) 1 else 2)
        shader.setFloatUniform("shapeRect", rects)
        shader.setFloatUniform("shapeRadii", FloatArray(32) { 16f })
        shader.setFloatUniform("shapeRadiiY", FloatArray(32) { 16f })
        shader.setFloatUniform("shapeTransform", transforms)
        shader.setFloatUniform("mergeRadius", merge)
        shader.setFloatUniform("materialRadius", merge)
        shader.setFloatUniform("fieldSigma", fieldSigma)
        shader.setFloatUniform("tone", 0f, 1f, 0f, 0f)
        shader.setFloatUniform("optics", 0f, strength, 12f, 6f)
        shader.setFloatUniform("colorControls", 1f, 1f, 1f, 0f)
        shader.setFloatUniform("lighting", 0f, 0f, 0f, 0f)
        shader.setFloatUniform("finish", 0f, if (shadow) 0.7f else 0f, 0f, if (content || preblur) 0.45f else 0f)
        if (shadow) shader.setFloatUniform("shadowControls", -2f, 0f, 10f, 0f)
        if (preblur) shader.setFloatUniform("lens", 1f, 2f, 12f, 0.3f)
        shader.setFloatUniform("extras", magnification, 0.75f, 14f, 1f)
        shader.setFloatUniform("tint", 0f, 0f, 0f, 0f)
        val matte = if (content) 1f else 0f
        shader.setFloatUniform("fallback", matte, matte, matte, 1f)
        if (program == null) {
          shader.setIntUniform("refractContent", if (content) 1 else 0)
          shader.setIntUniform("clipContent", if (clip) 1 else 0)
          shader.setIntUniform("usesShapeMaterials", if (varied) 1 else 0)
          shader.setIntUniform("preblurred", if (preblur) 1 else 0)
        }
        shader.setFloatUniform("lightA", 0f, 0f, 0f)
        shader.setFloatUniform("lightB", 0f, 0f, 0f)
        if (varied) {
          val materials = FloatArray(384)
          for (offset in listOf(0, 48)) {
            floatArrayOf(0f, strength, 12f, 6f, 1f, 1f, 1f, 0f).copyInto(materials, offset)
            floatArrayOf(0f, 0.75f, 14f, 1f).copyInto(materials, offset + 16)
            materials[offset + 23] = 1f
            materials[offset + 29] = 1f
          }
          materials[20] = 1f
          materials[70] = 1f
          shader.setFloatUniform("shapeMaterials", materials)
        }

        output.setPosition(0, 0, size, size)
        output.beginRecording().drawRenderNode(source)
        output.endRecording()
        val lens = RenderEffect.createRuntimeShaderEffect(shader, "backdrop")
        if (reuseBuilder) {
          shader.setIntUniform("shapeCount", 0)
          shader.setFloatUniform("tint", 1f, 0f, 0f, 1f)
          RenderEffect.createRuntimeShaderEffect(shader, "backdrop")
        }
        val effect = if (preblur) {
          val tile = if (content) Shader.TileMode.DECAL else Shader.TileMode.CLAMP
          RenderEffect.createChainEffect(lens, RenderEffect.createBlurEffect(3f, 3f, tile))
        } else lens
        output.setRenderEffect(effect)
        renderer.isOpaque = false
        renderer.setSurface(reader.surface)
        renderer.setContentRoot(output)
        renderer.createRenderRequest().setWaitForPresent(true).syncAndDraw()
        val image = checkNotNull(reader.acquireNextImage())
        image.use {
          val plane = image.planes.first()
          val points = when {
            magnification > 0f -> (46..49).map { 27 to it }
            content -> (0 until size).map { it to 48 }
            else -> listOf(48 to 48, 16 to 48, 10 to 48)
          }
          return points.map { (x, y) ->
            val offset = y * plane.rowStride + x * plane.pixelStride
            (0..3).map { channel -> plane.buffer.get(offset + channel).toInt() and 0xff }
          }
        }
      }
    } finally {
      renderer.destroy()
      output.discardDisplayList()
      source.discardDisplayList()
    }
  }
}
