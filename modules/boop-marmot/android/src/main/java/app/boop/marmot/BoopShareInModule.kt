package app.boop.marmot

import android.content.ContentResolver
import android.net.Uri
import android.provider.OpenableColumns
import expo.modules.kotlin.exception.CodedException
import expo.modules.kotlin.functions.Coroutine
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import java.io.File
import java.io.FileOutputStream
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.atomic.AtomicBoolean

private const val MAX_SHARE_FILE_BYTES = 512L * 1024 * 1024 - 16
private const val MAX_SHARE_FILES = 64
private const val SHARE_STAGE_AGE_MS = 24L * 60 * 60 * 1000

private fun shareProblem(code: String, message: String) = CodedException(code, message, null)

class BoopShareInModule : Module() {
  private val stageCancellations = ConcurrentHashMap<String, AtomicBoolean>()

  override fun definition() = ModuleDefinition {
    Name("BoopShareIn")

    OnCreate {
      appContext.reactContext?.let { File(it.cacheDir, "incoming-share").deleteRecursively() }
    }

    OnDestroy { stageCancellations.values.forEach { it.set(true) } }

    AsyncFunction("stageContentUri") Coroutine { uriValue: String, expectedMime: String, maxBytes: Double, token: String ->
      withContext(Dispatchers.IO) {
        val uri = Uri.parse(uriValue)
        val context = appContext.reactContext ?: throw shareProblem("ShareUnavailable", "No active Android context")
        val fileLimit = maxBytes.toLong().coerceAtMost(MAX_SHARE_FILE_BYTES)
        if (uri.scheme != ContentResolver.SCHEME_CONTENT || uri.authority.isNullOrBlank() ||
          uri.authority!!.startsWith(context.packageName, ignoreCase = true) ||
          uriValue.length > 4096 || !token.matches(Regex("[a-f0-9-]{36}")) ||
          !maxBytes.isFinite() || maxBytes <= 0 || fileLimit <= 0) {
          throw shareProblem("InvalidSharedUri", "This shared item cannot be imported")
        }
        val cancelled = AtomicBoolean(false)
        if (stageCancellations.putIfAbsent(token, cancelled) != null)
          throw shareProblem("ShareStageInProgress", "This shared item is already being prepared")

        val directory = File(File(context.cacheDir, "incoming-share"), token)
        try {
          val resolver = context.contentResolver
          val providerMime = resolver.getType(uri)?.lowercase()?.takeIf(::validMime)
          val specificProviderMime = providerMime?.takeUnless { it.contains('*') }
          val specificExpectedMime = expectedMime.lowercase().takeIf(::validMime)
            ?.takeUnless { it.contains('*') }
          val actualMime = specificProviderMime?.takeUnless { it == "application/octet-stream" }
            ?: specificExpectedMime
            ?: providerMime?.takeUnless { it.contains('*') }
            ?: "application/octet-stream"
          if (!mimeAgrees(expectedMime.lowercase(), actualMime)) {
            throw shareProblem("SharedTypeMismatch", "The shared item's type does not match its contents")
          }
          val (name, declaredSize) = queryMetadata(resolver, uri)
          if (declaredSize != null && (declaredSize <= 0 || declaredSize > fileLimit)) {
            throw shareProblem("SharedFileTooLarge", "This file exceeds the 512 MiB per-file limit")
          }

          prune(directory.parentFile ?: File(context.cacheDir, "incoming-share"))
          if (!directory.mkdirs()) throw shareProblem("ShareStorageUnavailable", "Could not prepare shared file storage")
          val safeName = safeName(name)
          val destination = File(directory, safeName)
          val temporary = File(directory, ".$safeName.part")
          try {
            val input = resolver.openInputStream(uri)
              ?: throw shareProblem("SharedFileUnavailable", "The shared file is no longer available")
            input.use { source ->
              FileOutputStream(temporary).use { output ->
                val buffer = ByteArray(64 * 1024)
                var total = 0L
                while (true) {
                  if (cancelled.get())
                    throw shareProblem("ShareStageCancelled", "Shared file preparation was cancelled")
                  val count = source.read(buffer)
                  if (count < 0) break
                  if (cancelled.get())
                    throw shareProblem("ShareStageCancelled", "Shared file preparation was cancelled")
                  total += count
                  if (total > fileLimit) {
                    throw shareProblem("SharedFileTooLarge", "This file exceeds the 512 MiB per-file limit")
                  }
                  output.write(buffer, 0, count)
                }
                if (total == 0L) throw shareProblem("SharedFileEmpty", "The shared file is empty")
                if (declaredSize != null && declaredSize != total) {
                  throw shareProblem("SharedFileChanged", "The shared file changed while it was copied")
                }
                output.fd.sync()
              }
            }
            if (!temporary.renameTo(destination)) throw shareProblem("ShareStorageUnavailable", "Could not finish copying the shared file")
            mapOf(
              "uri" to Uri.fromFile(destination).toString(),
              "name" to safeName,
              "mimeType" to actualMime,
              "size" to destination.length(),
            )
          } catch (error: Exception) {
            directory.deleteRecursively()
            if (error is CodedException) throw error
            throw shareProblem("SharedFileUnavailable", "Could not read the shared file")
          }
        } finally {
          stageCancellations.remove(token, cancelled)
        }
      }
    }

    Function("cancelStage") { token: String ->
      if (!token.matches(Regex("[a-f0-9-]{36}"))) return@Function false
      stageCancellations[token]?.let { it.set(true); true } ?: false
    }

    Function("discardStaged") { tokens: List<String> ->
      if (tokens.size > MAX_SHARE_FILES || tokens.any { !it.matches(Regex("[a-f0-9-]{36}")) }) return@Function false
      val root = File(appContext.reactContext?.cacheDir ?: return@Function false, "incoming-share")
      tokens.forEach {
        stageCancellations[it]?.set(true)
        File(root, it).deleteRecursively()
      }
      true
    }
  }

  private fun queryMetadata(resolver: ContentResolver, uri: Uri): Pair<String, Long?> {
    val cursor = resolver.query(uri, arrayOf(OpenableColumns.DISPLAY_NAME, OpenableColumns.SIZE), null, null, null)
    val metadata = cursor?.use {
      if (!it.moveToFirst()) return@use null
      val nameIndex = it.getColumnIndex(OpenableColumns.DISPLAY_NAME)
      val sizeIndex = it.getColumnIndex(OpenableColumns.SIZE)
      val name = if (nameIndex >= 0) it.getString(nameIndex) else null
      val size = if (sizeIndex >= 0 && !it.isNull(sizeIndex)) it.getLong(sizeIndex) else null
      Pair(name, size)
    }
    return safeName(metadata?.first ?: uri.lastPathSegment ?: "shared-file") to metadata?.second
  }

  private fun safeName(value: String): String {
    val name = value
      .map { char -> if (char == '/' || char == '\\' || char.code < 32 || char.code == 127) '_' else char }
      .joinToString("")
      .trim()
    return name.take(180).takeUnless { it.isEmpty() || it == "." || it == ".." } ?: "shared-file"
  }

  private fun validMime(value: String) = Regex("^[a-z0-9.+_-]+/[a-z0-9.+_*-]+$").matches(value)

  private fun mimeAgrees(expected: String, actual: String): Boolean {
    if (expected == "*/*" || expected == "application/octet-stream") return true
    val (expectedType, expectedSubtype) = expected.split('/', limit = 2).let { it[0] to it.getOrElse(1) { "" } }
    val (actualType, actualSubtype) = actual.split('/', limit = 2).let { it[0] to it.getOrElse(1) { "" } }
    return expectedSubtype.isNotEmpty() && actualSubtype.isNotEmpty() &&
      (expectedType == "*" || expectedType == actualType)
  }

  private fun prune(root: File) {
    val cutoff = System.currentTimeMillis() - SHARE_STAGE_AGE_MS
    root.listFiles()?.forEach { if (it.lastModified() < cutoff) it.deleteRecursively() }
  }
}
