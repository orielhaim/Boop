package app.boop.plugins

import android.content.Context
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import java.io.File
import org.json.JSONObject
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertThrows
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith

@RunWith(AndroidJUnit4::class)
class GuardianAngelTest {
  private val context: Context = InstrumentationRegistry.getInstrumentation().targetContext
  private val scope = "a".repeat(64)
  private val foreground = FeatureAccess(foreground = true, secureWindow = true)
  private val adapter = GuardianAngelAdapter()

  @Before fun load() {
    System.loadLibrary("boop_guardian_angel")
    assertEquals(1, adapter.load(context))
  }

  @After fun close() {
    adapter.onUninstall(context)
  }

  private fun send(command: JSONObject, access: FeatureAccess = foreground): JSONObject =
    JSONObject(adapter.execute(context, scope, command.toString(), access))

  @Test fun treatsLinksAsInertDataAndRechecksAccess() {
    val command = JSONObject().put("kind", "link").put("url", "https://раypal.com/?id=secret")
      .put("label", "https://paypal.com")
    val result = send(command)
    assertEquals("high", result.getString("level"))
    assertTrue(result.getString("host").startsWith("xn--"))
    assertTrue(result.getJSONArray("reasons").toString().contains("linkLabelMismatch"))
    assertFalse(result.toString().contains("secret"))
    assertEquals("high", send(command.put("url", "javascript:example")).getString("level"))
    assertThrows(IllegalStateException::class.java) { send(command, FeatureAccess(false, true)) }
    assertThrows(IllegalStateException::class.java) {
      adapter.execute(context, "b".repeat(64), command.toString(), foreground)
    }
    adapter.release(context, scope)
    assertTrue(adapter.execute(context, "b".repeat(64), command.toString(), foreground).isNotEmpty())
  }

  @Test fun inspectsPrivateContentWithoutReadingRemoteLocations() {
    val command = JSONObject().put("kind", "file").put("name", "invoice.pdf.exe")
      .put("type", "image/png").put("mode", "high-confidence")
    val result = send(command)
    assertEquals("high", result.getString("level"))
    assertTrue(result.getJSONArray("reasons").toString().contains("fileDoubleExtension"))
    for (path in listOf("/proc/version", "/system/build.prop", "https://example.org/file", context.filesDir.path)) {
      assertThrows(IllegalArgumentException::class.java) { send(command.put("path", path)) }
    }
    val sample = File.createTempFile("guardian", ".bin", context.cacheDir)
    try {
      val symlink = File(context.cacheDir, sample.name + ".link")
      java.nio.file.Files.createSymbolicLink(symlink.toPath(), sample.toPath())
      try {
        assertThrows(IllegalArgumentException::class.java) { send(command.put("path", symlink.path)) }
      } finally {
        symlink.delete()
      }
      sample.writeBytes(byteArrayOf(0,0,0,24) + "ftypisom".toByteArray() +
        byteArrayOf(0,0,2,0) + "isomiso2".toByteArray())
      val video = send(command.put("name", "קובץ.mp4").put("type", "video/mp4").put("path", sample.path))
      assertEquals("video/mp4", video.getString("detectedType"))
      assertEquals("low", video.getString("level"))
      assertFalse(video.toString().contains(sample.path))
      val renamed = send(command.put("name", "image.jpg").put("type", "image/jpeg"))
      assertTrue(renamed.getJSONArray("reasons").toString().contains("fileExtensionMismatch"))
      assertTrue(renamed.getJSONArray("reasons").toString().contains("fileMimeMismatch"))
      sample.writeText("this <- function(x) { print(hello); return false; }\n")
      command.put("name", "sample").put("type", "application/octet-stream")
      for (mode in listOf("high-confidence", "medium-confidence", "best-guess")) {
        val model = send(command.put("mode", mode))
        assertTrue(model.getJSONArray("reasons").toString().contains("fileLowConfidence"))
        assertEquals(if (mode == "high-confidence") "text/plain" else "text/x-R", model.getString("detectedType"))
      }
    } finally {
      sample.delete()
    }
  }
}
