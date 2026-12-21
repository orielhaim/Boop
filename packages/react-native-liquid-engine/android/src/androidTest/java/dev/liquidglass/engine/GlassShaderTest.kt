package dev.liquidglass.engine

import android.graphics.Color
import android.graphics.Bitmap
import android.graphics.BitmapShader
import android.graphics.HardwareRenderer
import android.graphics.Paint
import android.graphics.PixelFormat
import android.graphics.Rect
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
  @Test
  fun aReversedTransferRebuildsRowsDiscardedByHwui() {
    val rows = RenderNode("Test rows")
    val layer = GlassProjection(1f, rows)
    val host = RenderNode("Test overlay")
    val shader = shader()
    val scene = FloatArray(17)
    floatArrayOf(8f, 8f, 70f, 64f, 20f, 14f, 0f, 0f, 0f, 3f).copyInto(scene, 7)
    val rects = FloatArray(32)
    floatArrayOf(43f, 40f, 35f, 32f).copyInto(rects)
    val radii = FloatArray(32)
    radii[0] = 20f
    radii[1] = 14f
    val transforms = FloatArray(32)
    transforms[0] = 1f
    transforms[2] = 3f
    shader.setIntUniform("shapeCount", 1)
    shader.setFloatUniform("shapeRect", rects)
    shader.setFloatUniform("shapeRadii", radii)
    shader.setFloatUniform("shapeTransform", transforms)
    var recordings = 0
    fun frame(alpha: Double) {
      layer.update(listOf(8.0, 8.0, 70.0, 64.0, alpha, 1.0, 0.0, 0.01, 0.0, 1.0, 0.0))
      val canvas = host.beginRecording()
      try {
        layer.draw(canvas, scene, null, shader, { _, _, _ -> }) {
          recordings++
          it.drawColor(Color.WHITE)
        }
      } finally {
        host.endRecording()
      }
    }
    try {
      host.setPosition(0, 0, 96, 96)
      frame(0.75)
      frame(0.85)
      assertEquals("Stable geometry reuses the display list", 1, recordings)
      frame(0.0)
      rows.discardDisplayList()
      assertTrue(!layer.dirty)
      frame(0.6)
      assertEquals("The same session must recover lost content on reopen", 2, recordings)
      assertTrue(rows.hasDisplayList())
      layer.dirty = true
      frame(0.8)
      assertEquals(3, recordings)
      layer.release()
      assertTrue(!rows.hasDisplayList())
    } finally {
      layer.release()
      host.discardDisplayList()
    }
  }

  @Test
  fun gaussianNeckBendsLightAndClipsOnlyTheProjectedForeground() {
    val split = render(0f, 0f)
    val fused = render(0f, 0f, sigma = 6f)
    val clipped = render(0f, 0f, content = true, clip = true)
    assertTrue(split[0][3] < 8)
    assertTrue(fused[0][3] > 220)
    assertEquals(0, clipped[5][3])
    assertEquals(255, clipped[20][3])
    assertNotEquals(fused[1][0], render(0f, 2f, sigma = 6f)[1][0])
  }

  @Test
  fun specializedTransferMatchesTheSharedProgramOnDevice() {
    for (sigma in listOf(0f, 6f, 17f)) {
      for (content in listOf(false, true)) {
        val standard = render(0f, 1.2f, sigma = sigma, content = content, clip = content)
        val optimized = render(0f, 1.2f, sigma = sigma, content = content, clip = content, specialized = true)
        assertEquals(standard, optimized)
      }
    }
  }

  private fun shader(translucent: Boolean = false, variant: String? = null): RuntimeShader {
    val assets = InstrumentationRegistry.getInstrumentation().targetContext.assets
    val name = variant ?: if (translucent) "translucent" else "engine"
    val file = "dev.liquidglass.$name.agsl"
    return assets.open(file).bufferedReader().use {
      RuntimeShader(it.readText())
    }
  }

  @Test
  fun translucentMaterialCompositesWithoutInputAndPreservesFusion() {
    val split = render(0f, 0f, translucent = true)
    val merged = render(32f, 0f, translucent = true)
    assertEquals(0, split[0][3])
    assertTrue("The settled material must transmit the destination", split[1][3] in 40..220)
    assertTrue("The same smooth union must join the translucent surfaces", merged[0][3] in 40..220)
    assertEquals("Changing optical displacement cannot change source-free pixels",
      merged, render(32f, 2f, translucent = true))
    assertTrue("The exposed edge must reflect more light than the bridge", merged[1][0] > merged[0][0])
  }

  @Test
  fun coatingReachesTheSamePixelsBeforeDroppingTheSource() {
    val start = render(32f, 0f, coatingProgress = 0f)
    val middle = render(32f, 0f, coatingProgress = 0.5f)
    val end = render(32f, 0f, coatingProgress = 1f)
    val settled = render(32f, 0f, translucent = true)
    for (channel in 0..3) {
      assertTrue("Premultiplied colors must interpolate at the bridge",
        kotlin.math.abs((start[0][channel] + end[0][channel]) * 0.5f - middle[0][channel]) <= 2f)
      assertTrue("Releasing the source changed the settled pixel",
        kotlin.math.abs(end[0][channel] - settled[0][channel]) <= 2)
    }
    assertTrue(start[0][3] > middle[0][3] && middle[0][3] > end[0][3])
  }

  @Test
  fun retainedOpticalRegionReadsNewSourceDisplayLists() {
    val renderer = HardwareRenderer()
    val source = RenderNode("Test live source")
    val sample = RenderNode("Test retained sampling wrapper")
    val optic = RenderNode("Test retained glass")
    val root = RenderNode("Test live source and glass")
    try {
      ImageReader.newInstance(96, 48, PixelFormat.RGBA_8888, 2).use { reader ->
        source.setPosition(0, 0, 48, 48)
        sample.setPosition(0, 0, 48, 48)
        optic.setPosition(48, 0, 96, 48)
        root.setPosition(0, 0, 96, 48)
        source.beginRecording().drawColor(Color.RED)
        source.endRecording()
        sample.beginRecording().drawRenderNode(source)
        sample.endRecording()
        optic.beginRecording().drawRenderNode(sample)
        optic.endRecording()
        optic.setRenderEffect(RenderEffect.createBlurEffect(2f, 2f, Shader.TileMode.CLAMP))
        val canvas = root.beginRecording()
        canvas.drawRenderNode(source)
        canvas.drawRenderNode(optic)
        root.endRecording()
        renderer.setSurface(reader.surface)
        renderer.setContentRoot(root)
        fun redAtOpticCenter(): Int {
          renderer.createRenderRequest().setWaitForPresent(true).syncAndDraw()
          return checkNotNull(reader.acquireNextImage()).use { image ->
            val plane = image.planes.first()
            plane.buffer.get(24 * plane.rowStride + 72 * plane.pixelStride).toInt() and 0xff
          }
        }
        assertEquals(255, redAtOpticCenter())
        source.beginRecording().drawColor(Color.BLUE)
        source.endRecording()
        assertEquals(0, redAtOpticCenter())
      }
    } finally {
      renderer.destroy()
      root.discardDisplayList()
      optic.discardDisplayList()
      sample.discardDisplayList()
      source.discardDisplayList()
    }
  }

  @Test
  fun platformCompilesTheSharedShaderAndAcceptsItsUniformLayout() {
    val shader = shader()
    shader.setIntUniform("shapeCount", 2)
    shader.setFloatUniform("mergeRadius", 24f)
    shader.setFloatUniform("shapeRect", FloatArray(32))
    shader.setFloatUniform("shapeRadii", FloatArray(32))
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
  fun absorptionDrawsTheSameRestingDropletAfterACompleteReversal() {
    val context = InstrumentationRegistry.getInstrumentation().targetContext
    val shader = absorptionShader(context)
    val bitmap = Bitmap.createBitmap(1, 1, Bitmap.Config.ARGB_8888)
    bitmap.eraseColor(Color.BLUE)
    shader.setInputShader("image", BitmapShader(bitmap, Shader.TileMode.CLAMP, Shader.TileMode.CLAMP))
    shader.setFloatUniform("textureSize", 1f, 1f)
    shader.setFloatUniform("source", 52f, 70f, 18f, 18f)
    shader.setFloatUniform("sink", 39f, 12f, 9f, 8f)
    shader.setFloatUniform("antialias", 0.65f)
    val paint = Paint().apply { this.shader = shader }
    fun render(progress: Float, x: Int, y: Int): Int {
      val renderer = HardwareRenderer()
      val layer = RenderNode("Liquid absorption")
      try {
        ImageReader.newInstance(96, 96, PixelFormat.RGBA_8888, 2).use { reader ->
          layer.setPosition(0, 0, 96, 96)
          renderer.isOpaque = false
          renderer.setSurface(reader.surface)
          renderer.setContentRoot(layer)
          shader.setFloatUniform("progress", progress)
          layer.beginRecording().drawRect(0f, 0f, 96f, 96f, paint)
          layer.endRecording()
          renderer.createRenderRequest().setWaitForPresent(true).syncAndDraw()
          return checkNotNull(reader.acquireNextImage()).use { image ->
            val plane = image.planes.first()
            plane.buffer.get(y * plane.rowStride + x * plane.pixelStride + 3).toInt() and 0xff
          }
        }
      } finally {
        renderer.destroy()
        layer.discardDisplayList()
      }
    }
    assertEquals(255, render(0f, 52, 70))
    assertEquals(0, render(0f, 39, 12))
    assertEquals(255, render(0.55f, 44, 36))
    // The neck enters the camera, leaving the sides of its reserved box clear.
    assertEquals(255, render(0.7f, 40, 16))
    assertEquals(0, render(0.7f, 30, 12))
    assertEquals(0, render(0.7f, 48, 12))
    assertEquals(0, render(1f, 39, 12))
    assertEquals(255, render(0f, 52, 70))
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
    assertNotEquals("The original lens must bend light at its rim", original[14], refracted[14])
    assertTrue("Ink still bends inside the lens", (16..26).any { original[it] != refracted[it] })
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
  fun motionCoverageFiltersOnlyTheMovingEdgeAndMatchesTheSingleLensProgram() {
    fun lens(travel: Float, specialized: Boolean) = render(
      0f, 1.1f, content = true, specialized = specialized, singleLens = true, exposure = travel,
    )
    val still = lens(0f, false)
    val moving = lens(14f, false)
    assertEquals(moving, lens(14f, true))
    assertEquals(moving, lens(-14f, true))
    assertEquals(still[5], moving[5])
    assertEquals(still[90], moving[90])
    assertTrue((9..20).any { moving[it] != still[it] })
  }

  @Test
  fun boundedBlurOutputPreservesRefractionAndShadows() {
    val reference = render(0f, 2f, blurRadius = 8f)
    val bounded = render(0f, 2f, blurRadius = 8f, outputClip = Rect(0, 12, 96, 84))
    assertEquals(reference, bounded)
  }

  private fun render(
    merge: Float,
    strength: Float,
    varied: Boolean = false,
    content: Boolean = false,
    magnification: Float = 0f,
    blurRadius: Float = 0f,
    outputClip: Rect? = null,
    translucent: Boolean = false,
    coatingProgress: Float = 0f,
    sigma: Float = 0f,
    clip: Boolean = false,
    specialized: Boolean = false,
    singleLens: Boolean = false,
    exposure: Float = 0f,
  ): List<List<Int>> {
    val size = 96
    val renderer = HardwareRenderer()
    val source = RenderNode("Test stripes")
    val output = RenderNode("Test optical layer")
    val root = RenderNode("Test destination clip")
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

        val variant = when {
          !specialized -> null
          singleLens -> "lens"
          clip -> "foreground"
          else -> "transfer"
        }
        val shader = shader(translucent, variant)
        val rects = FloatArray(32)
        if (magnification > 0f) {
          floatArrayOf(48f, 48f, 38f, 16f).copyInto(rects)
        } else {
          floatArrayOf(30f, 48f, 16f, 16f, 66f, 48f, 16f, 16f).copyInto(rects)
        }
        val transforms = FloatArray(32)
        transforms[0] = 1f
        transforms[4] = 1f
        shader.setFloatUniform("coatingProgress", coatingProgress)
        shader.setIntUniform("shapeCount", if (magnification > 0f || singleLens) 1 else 2)
        shader.setFloatUniform("shapeRect", rects)
        shader.setFloatUniform("shapeRadii", FloatArray(32) { 16f })
        shader.setFloatUniform("shapeTransform", transforms)
        shader.setFloatUniform("mergeRadius", merge)
        shader.setFloatUniform("optics", 0f, strength, 12f, 6f)
        shader.setFloatUniform("colorControls", 1f, 1f, 1f, 0f)
        if (translucent || coatingProgress>0f) {
          shader.setFloatUniform("lighting", 0.6f, 0f, 6f, 0.6f)
        } else {
          shader.setFloatUniform("lighting", 0f, 0f, 0f, 0f)
        }
        shader.setFloatUniform("finish", 0f, if (blurRadius > 0f) 0.4f else 0f, 0f,
          if (content || blurRadius > 0f) 0.45f else 0f)
        shader.setFloatUniform("extras", magnification, 0.75f, 14f, 1f)
        shader.setFloatUniform("tint", 0f, 0f, 0f, 0f)
        val matte = if (content) 1f else 0f
        shader.setFloatUniform("fallback", matte, matte, matte, 1f)
        shader.setIntUniform("refractContent", if (clip) 2 else if (content) 1 else 0)
        shader.setFloatUniform("fieldOptions", sigma, 0f, 0f)
        shader.setFloatUniform("lensOptions", exposure, 0f, 0f)
        shader.setFloatUniform("pointerLight", 36f, 18f, 44f, 0f)
        shader.setFloatUniform("lightA", 0f, 0f, 0f)
        shader.setFloatUniform("lightB", 0f, 0f, 0f)
        shader.setIntUniform("usesShapeMaterials", if (varied) 1 else 0)
        if (varied) {
          val materials = FloatArray(192)
          for (offset in listOf(0, 24)) {
            floatArrayOf(0f, strength, 12f, 6f, 1f, 1f, 1f, 0f).copyInto(materials, offset)
            floatArrayOf(0f, 0.75f, 14f, 1f).copyInto(materials, offset + 16)
            materials[offset + 23] = 1f
          }
          materials[20] = 1f
          materials[46] = 1f
          shader.setFloatUniform("shapeMaterials", materials)
        }

        output.setPosition(0, 0, size, size)
        val materialCanvas = output.beginRecording()
        if (translucent) {
          materialCanvas.drawRect(0f, 0f, size.toFloat(), size.toFloat(), Paint().apply { this.shader = shader })
        } else {
          materialCanvas.drawRenderNode(source)
          val optics = RenderEffect.createRuntimeShaderEffect(shader, "backdrop")
          val effect = if (blurRadius > 0f)
            RenderEffect.createChainEffect(optics, RenderEffect.createBlurEffect(blurRadius, blurRadius, Shader.TileMode.CLAMP))
          else optics
          output.setRenderEffect(effect)
        }
        output.endRecording()
        root.setPosition(0, 0, size, size)
        val destination = root.beginRecording()
        if (outputClip != null) destination.clipRect(outputClip)
        destination.drawRenderNode(output)
        root.endRecording()
        renderer.isOpaque = false
        renderer.setSurface(reader.surface)
        renderer.setContentRoot(root)
        renderer.createRenderRequest().setWaitForPresent(true).syncAndDraw()
        val image = checkNotNull(reader.acquireNextImage())
        image.use {
          val plane = image.planes.first()
          val points = when {
            magnification > 0f -> (46..49).map { 27 to it }
            blurRadius > 0f -> (0 until size).flatMap { y -> (0 until size).map { x -> x to y } }
            content -> (0 until size).map { it to 48 }
            else -> listOf(48 to 48, 16 to 48)
          }
          return points.map { (x, y) ->
            val offset = y * plane.rowStride + x * plane.pixelStride
            (0..3).map { channel -> plane.buffer.get(offset + channel).toInt() and 0xff }
          }
        }
      }
    } finally {
      renderer.destroy()
      root.discardDisplayList()
      output.discardDisplayList()
      source.discardDisplayList()
    }
  }
}
