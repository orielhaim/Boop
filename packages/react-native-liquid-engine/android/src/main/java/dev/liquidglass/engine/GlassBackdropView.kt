package dev.liquidglass.engine

import android.content.Context
import android.graphics.Canvas
import android.graphics.Rect
import android.graphics.RenderNode
import android.os.Build
import android.os.Trace
import android.view.View
import android.view.ViewTreeObserver
import android.view.WindowManager
import expo.modules.kotlin.AppContext
import expo.modules.kotlin.viewevent.EventDispatcher
import expo.modules.kotlin.views.ExpoView
import java.lang.ref.WeakReference
import java.util.WeakHashMap

internal fun View.allowsGlass(appContext: AppContext): Boolean {
  val activity = appContext.currentActivity ?: return false
  val windowFlags = activity.window.attributes.flags
  val rootFlags = (rootView.layoutParams as? WindowManager.LayoutParams)?.flags ?: 0
  return isAttachedToWindow && isShown && windowVisibility == View.VISIBLE &&
    (windowFlags or rootFlags) and WindowManager.LayoutParams.FLAG_SECURE == 0
}

internal class GlassBackdropView(context: Context, private val modules: AppContext) :
  ExpoView(context, modules) {
  var sourceId: String? = null
    set(value) {
      if (value == field) return
      unregister()
      field = value
      if (isAttachedToWindow) register()
      invalidate()
    }
  private var sourceRoot: View? = null
  private var recordedBackground = false
  internal var recording: RenderNode? = null
    private set
  private var childrenRecording: RenderNode? = null
  private val consumers = LinkedHashSet<GlassOpticsView>()
  private val onAnchorChange by EventDispatcher()
  private val visibleRect = Rect()
  private val location = IntArray(2)
  private val lastPosition = Rect()
  private var observed: ViewTreeObserver? = null
  private var projector: GlassOpticsView? = null
  var projectable = false
    set(value) {
      field = value
      if (!value) projector?.let { releaseProjection(it) }
      if (value && isAttachedToWindow) GlassPrograms.Projection.prepare(this)
    }
  var trackPosition = false
    set(value) {
      field = value
      observePosition()
    }

  private val positionCheck = ViewTreeObserver.OnPreDrawListener {
    val visible = isShown && getGlobalVisibleRect(visibleRect)
    getLocationInWindow(location)
    val x = location[0]
    val y = location[1]
    val w = if (visible) width else 0
    val h = if (visible) height else 0
    if (x != lastPosition.left || y != lastPosition.top || w != lastPosition.width() || h != lastPosition.height()) {
      lastPosition.set(x, y, x + w, y + h)
      onAnchorChange(mapOf("visible" to visible))
    }
    true
  }

  private fun observePosition() {
    val enabled = trackPosition && isAttachedToWindow
    if (enabled == (observed != null)) return
    if (enabled) {
      lastPosition.setEmpty()
      observed = viewTreeObserver
      observed?.addOnPreDrawListener(positionCheck)
    } else stopObserving()
  }

  private fun stopObserving() {
    observed?.takeIf { it.isAlive }?.removeOnPreDrawListener(positionCheck)
    observed = null
  }

  /** Only an explicit source may lend its live display list to a sibling. */
  fun project(consumer: GlassOpticsView, needsInk: Boolean): Boolean {
    if (!projectable || projector != null && projector !== consumer || !allowsGlass(modules)) return false
    if (projector !== consumer) {
      projector = consumer
      invalidate()
    }
    if (needsInk) acquire(consumer) else release(consumer)
    return true
  }

  fun releaseProjection(consumer: GlassOpticsView) {
    if (projector !== consumer) return
    projector = null
    release(consumer)
    invalidate()
  }

  fun acquire(consumer: GlassOpticsView) {
    if (consumers.add(consumer) && consumers.size == 1) invalidate()
  }

  fun release(consumer: GlassOpticsView) {
    if (consumers.remove(consumer) && consumers.isEmpty()) {
      // Remove the discarded node from this view's own display list, too.
      discardRecording()
      invalidate()
    }
  }

  override fun onLayout(changed: Boolean, left: Int, top: Int, right: Int, bottom: Int) = Unit

  private fun register() {
    val id = sourceId ?: return
    val root = rootView
    sourceRoot = root
    val peers = sources.getOrPut(root) { HashMap() }.getOrPut(id) { ArrayList() }
    peers.add(WeakReference(this))
  }

  private fun unregister() {
    val root = sourceRoot ?: return
    sourceRoot = null
    val index = sources[root] ?: return
    val peers = index[sourceId] ?: return
    peers.removeAll { val peer = it.get(); peer == null || peer === this }
    if (peers.isEmpty()) index.remove(sourceId)
    if (index.isEmpty()) sources.remove(root)
  }

  override fun onAttachedToWindow() {
    super.onAttachedToWindow()
    register()
    observePosition()
    if (projectable) GlassPrograms.Projection.prepare(this)
  }

  override fun dispatchDraw(canvas: Canvas) {
    if (Build.VERSION.SDK_INT < 33 || !canvas.isHardwareAccelerated || width <= 0 || height <= 0 ||
        !allowsGlass(modules)) {
      discardRecording()
      super.dispatchDraw(canvas)
      return
    }
    if (consumers.isEmpty()) {
      discardRecording()
      if (projectable) GlassPrograms.Projection.warm(canvas, context)
      if (projector == null) super.dispatchDraw(canvas)
      return
    }

    val node = recording ?: RenderNode("Glass source").also { recording = it }
    val children = childrenRecording ?: RenderNode("Glass source children").also {
      it.setClipToBounds(false)
      childrenRecording = it
    }
    Trace.beginSection("Boop/Glass/recordSource")
    val newlyAvailable = !node.hasDisplayList()
    try {
      children.setPosition(0, 0, width, height)
      val target = children.beginRecording()
      try {
        super.dispatchDraw(target)
      } finally {
        children.endRecording()
      }
      val background = background
      if (newlyAvailable || node.width != width || node.height != height ||
          recordedBackground || background != null) {
        node.setPosition(0, 0, width, height)
        val sample = node.beginRecording()
        try {
          // View.draw already paints the background on the display canvas.
          background?.draw(sample)
          sample.drawRenderNode(children)
        } finally {
          node.endRecording()
        }
        recordedBackground = background != null
      }
    } finally {
      Trace.endSection()
    }
    if (projector == null) canvas.drawRenderNode(children)
    val save = canvas.save()
    canvas.clipRect(0, 0, 0, 0)
    canvas.drawRenderNode(node)
    canvas.restoreToCount(save)
    // Consumers that are already drawing this node see updated descendants through HWUI.
    // Only views that previously drew a fallback need to rebuild their display list.
    if (newlyAvailable) for (consumer in consumers) consumer.sourceAvailabilityChanged()
  }

  override fun onDetachedFromWindow() {
    stopObserving()
    projector = null
    unregister()
    discardRecording()
    consumers.clear()
    super.onDetachedFromWindow()
  }

  private fun discardRecording() {
    val node = recording ?: return
    node.discardDisplayList()
    childrenRecording?.discardDisplayList()
    recording = null
    childrenRecording = null
    for (consumer in consumers) consumer.sourceAvailabilityChanged()
  }
}

internal fun View.backdropInWindow(id: String, artwork: Boolean = false): GlassBackdropView? {
  val candidates = sources[rootView]?.get(id) ?: return null
  var match: GlassBackdropView? = null
  for (entry in candidates) {
    val candidate = entry.get() ?: continue
    if (candidate.projectable != artwork) continue
    if (artwork && (candidate === this || isInside(candidate))) return null
    if (match != null) return null
    match = candidate
  }
  val backdrop = match ?: return null
  val outerSource = closestBackdropAncestor()
  if (outerSource == null) return backdrop

  // A consumer inside a recording may read a separate, strictly deeper
  // recording in that scope. Requiring downward dependencies prevents cycles.
  var ancestor = backdrop.parent
  while (ancestor is View) {
    if (ancestor === outerSource) return backdrop
    ancestor = ancestor.parent
  }
  return null
}

private fun View.isInside(view: View): Boolean {
  var current = parent
  while (current is View) {
    if (current === view) return true
    current = current.parent
  }
  return false
}

private fun View.closestBackdropAncestor(): GlassBackdropView? {
  var ancestor = parent
  while (ancestor is View) {
    // Projectable artwork is never a source for an ordinary backdrop read.
    // A glass control inside it must retain its previous capture scope.
    if (ancestor is GlassBackdropView && !ancestor.projectable) return ancestor
    ancestor = ancestor.parent
  }
  return null
}

private val sources = WeakHashMap<View, MutableMap<String, MutableList<WeakReference<GlassBackdropView>>>>()
