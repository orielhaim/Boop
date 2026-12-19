package com.oney.WebRTCModule

import android.content.Context
import android.net.Uri
import android.os.Build
import android.os.ext.SdkExtensions
import android.view.ViewGroup.LayoutParams.MATCH_PARENT
import android.widget.photopicker.EmbeddedPhotoPickerFeatureInfo
import android.widget.photopicker.EmbeddedPhotoPickerProviderFactory
import androidx.photopicker.embedded.EmbeddedPhotoPickerView
import androidx.photopicker.embedded.ExperimentalPhotoPickerApi
import expo.modules.kotlin.AppContext
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition
import expo.modules.kotlin.viewevent.EventDispatcher
import expo.modules.kotlin.views.ExpoView

private const val MIN_PICKER_API = Build.VERSION_CODES.UPSIDE_DOWN_CAKE
private const val MIN_PICKER_EXTENSION = 15
private const val DEFAULT_SELECTION_LIMIT = 64

private fun supportsEmbeddedPhotoPicker(context: Context?): Boolean =
  context != null && Build.VERSION.SDK_INT >= MIN_PICKER_API &&
    (Build.VERSION.SDK_INT >= 36 || SdkExtensions.getExtensionVersion(MIN_PICKER_API) >= MIN_PICKER_EXTENSION)

class BoopPhotoPickerModule : Module() {
  override fun definition() = ModuleDefinition {
    Name("BoopPhotoPicker")

    Function("isAvailable") {
      supportsEmbeddedPhotoPicker(appContext.reactContext)
    }

    View(BoopPhotoPickerView::class) {
      Events("onSelectionChange", "onPick", "onUnavailable")
      Prop("preselected") { view: BoopPhotoPickerView, uris: List<String> ->
        view.restoreSelection(uris)
      }
    }
  }
}

@OptIn(ExperimentalPhotoPickerApi::class)
class BoopPhotoPickerView(context: Context, appContext: AppContext) :
  ExpoView(context, appContext) {
  val onSelectionChange by EventDispatcher()
  val onPick by EventDispatcher()
  val onUnavailable by EventDispatcher()

  override val shouldUseAndroidLayout = true
  private val selected = linkedSetOf<Uri>()
  private var unavailableSent = false
  private var picker: EmbeddedPhotoPickerView? = null
  private val listener = object : EmbeddedPhotoPickerView.EmbeddedPhotoPickerStateChangeListener {
    override fun onSessionOpened(newSession: android.widget.photopicker.EmbeddedPhotoPickerSession) = Unit

    override fun onSessionError(throwable: Throwable) {
      announceUnavailable("session-error")
    }

    override fun onUriPermissionGranted(uris: List<Uri>) {
      selected.addAll(uris)
      onSelectionChange(mapOf("uris" to selected.map(Uri::toString)))
    }

    override fun onUriPermissionRevoked(uris: List<Uri>) {
      selected.removeAll(uris.toSet())
      onSelectionChange(mapOf("uris" to selected.map(Uri::toString)))
    }

    override fun onSelectionComplete() {
      if (selected.isNotEmpty()) {
        onPick(mapOf("uris" to selected.map(Uri::toString)))
      }
    }
  }

  override fun onAttachedToWindow() {
    super.onAttachedToWindow()
    if (!supportsEmbeddedPhotoPicker(context)) {
      announceUnavailable("unsupported")
    } else if (picker == null) {
      createPicker()
    }
  }

  override fun onDetachedFromWindow() {
    picker?.let {
      it.removeEmbeddedPhotoPickerStateChangeListener(listener)
      removeView(it)
    }
    picker = null
    super.onDetachedFromWindow()
  }

  fun restoreSelection(uris: List<String>) {
    if (picker != null) return
    selected.clear()
    selected.addAll(uris.take(DEFAULT_SELECTION_LIMIT).map(Uri::parse).filter { it.scheme == "content" })
  }

  private fun featureInfo() = EmbeddedPhotoPickerFeatureInfo.Builder()
    .setMaxSelectionLimit(DEFAULT_SELECTION_LIMIT)
    .setOrderedSelection(true)
    .setPreSelectedUris(selected.toList())
    .build()

  private fun createPicker() {
    try {
      // AndroidX needs a display-bound context. Assigning the picker features
      // immediately opens a session and requires the provider to be installed.
      val activity = appContext.currentActivity ?: return announceUnavailable("initialization-error")
      val child = EmbeddedPhotoPickerView(activity)
      child.setProvider(EmbeddedPhotoPickerProviderFactory.create(activity))
      child.addEmbeddedPhotoPickerStateChangeListener(listener)
      picker = child
      addView(child, MATCH_PARENT, MATCH_PARENT)
      child.setEmbeddedPhotoPickerFeatureInfo(featureInfo())
    } catch (_: RuntimeException) {
      announceUnavailable("initialization-error")
    } catch (_: LinkageError) {
      announceUnavailable("initialization-error")
    }
  }

  private fun announceUnavailable(reason: String) {
    if (unavailableSent) return
    unavailableSent = true
    post { onUnavailable(mapOf("reason" to reason)) }
  }
}
