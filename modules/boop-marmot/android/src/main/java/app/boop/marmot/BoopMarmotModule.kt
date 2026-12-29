package app.boop.marmot

import android.content.ActivityNotFoundException
import android.content.ClipData
import android.content.ComponentCallbacks2
import android.content.Context
import android.content.Intent
import android.content.pm.ApplicationInfo
import android.content.res.Configuration
import android.graphics.Bitmap
import android.graphics.BitmapFactory
import android.media.ExifInterface
import android.media.MediaMetadataRetriever
import android.media.ThumbnailUtils
import android.util.Size
import android.os.SystemClock
import android.util.Log
import app.boop.social.ffi.HostException
import app.boop.social.ffi.HostModerationSnapshot
import app.boop.social.ffi.HostMuteList
import app.boop.social.ffi.SocialSession
import app.boop.social.ffi.SocialException
import app.boop.social.ffi.SocialWindow
import app.boop.social.ffi.SocialCancellation
import app.boop.social.ffi.RelayConfig
import app.boop.social.ffi.relayCheckHealth
import app.boop.social.ffi.ReplyOrder
import app.boop.social.ffi.WindowActivity
import app.boop.social.ffi.WindowRevision
import app.boop.social.ffi.PublicMediaDownload
import dev.ipf.marmotkit.*
import expo.modules.kotlin.exception.CodedException
import expo.modules.kotlin.functions.Coroutine
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition
import expo.modules.kotlin.modules.ModuleDefinitionBuilder
import kotlinx.coroutines.*
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import org.json.JSONObject
import java.io.File
import java.net.URI
import java.nio.ByteBuffer
import java.nio.file.Files
import java.nio.file.LinkOption
import java.nio.file.StandardOpenOption
import java.util.UUID
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicLong

private const val ATTACHMENT_CANCEL_TIMEOUT_MS = 10_000L
private const val ATTACHMENT_HANDOFF_REQUEST = 18438

private fun relayHealthDocument(health: AccountRelayHealthFfi): Map<String, Any?> = mapOf(
  "inboxList" to health.inboxList.name.lowercase(),
  "rows" to health.rows.map { row -> mapOf(
    "url" to row.url, "roles" to row.roles.map { it.name.lowercase() },
    "state" to row.state.name.lowercase(), "fault" to row.fault?.name?.lowercase(),
    "liveness" to row.liveness.name.lowercase(), "checkedAtUnix" to row.checkedAtUnix?.toDouble(),
    "checking" to row.checking, "lastHealthyUnix" to row.lastHealthyUnix?.toDouble(),
    "unhealthySinceUnix" to row.unhealthySinceUnix?.toDouble(),
    "consecutiveFailures" to row.consecutiveFailures.toDouble(),
    "capabilities" to mapOf("nip11Status" to row.capabilities.nip11Status.name.lowercase(),
      "effectiveMaxEventBytes" to row.capabilities.effectiveMaxEventBytes?.toDouble(),
      "maxContentLength" to row.capabilities.maxContentLength?.toDouble(),
      "minPowDifficulty" to row.capabilities.minPowDifficulty?.toDouble(),
      "authRequired" to row.capabilities.authRequired, "paymentRequired" to row.capabilities.paymentRequired,
      "restrictedWrites" to row.capabilities.restrictedWrites, "supportsNegentropy" to row.capabilities.supportsNegentropy,
      "name" to row.capabilities.name, "software" to row.capabilities.software, "version" to row.capabilities.version)
  ) },
  "warnings" to health.warnings.map { warning -> mapOf(
    "kind" to warning.kind.name.lowercase(), "severity" to warning.severity.name.lowercase(),
    "relays" to warning.relays, "actions" to warning.actions.map { it.name.lowercase() },
    "observedValue" to warning.observedValue?.toDouble(), "recommendedValue" to warning.recommendedValue?.toDouble(),
    "dismissed" to warning.dismissed, "affectedRelaysFingerprint" to warning.affectedRelaysFingerprint,
    "dismissedUntilUnix" to warning.dismissedUntilUnix?.toDouble()) },
  "highestSeverity" to health.highestSeverity?.name?.lowercase(),
  "fallsBackToDefaults" to health.fallsBackToDefaults,
  "activeHighestSeverity" to health.activeHighestSeverity?.name?.lowercase(),
)

private fun relayRepairProposalDocument(proposal: RelayRepairProposalFfi): Map<String, Any?> {
  fun entry(value: RelayRepairEntryFfi) = mapOf(
    "url" to value.url, "roles" to value.roles.map { it.name.lowercase() }, "reason" to value.reason?.name?.lowercase())
  fun change(value: RelayRepairTagChangeFfi) = mapOf(
    "disposition" to value.disposition.name.lowercase(), "url" to value.url, "rawFields" to value.rawFields,
    "roles" to value.roles.map { it.name.lowercase() }, "reason" to value.reason?.name?.lowercase())
  return mapOf(
    "scope" to proposal.scope.name.lowercase(), "mode" to proposal.mode.name.lowercase(), "proposalId" to proposal.proposalId,
    "baseInboxEventId" to proposal.baseInboxEventId, "baseNip65EventId" to proposal.baseNip65EventId,
    "baseInboxCreatedAt" to proposal.baseInboxCreatedAt?.toDouble(), "baseNip65CreatedAt" to proposal.baseNip65CreatedAt?.toDouble(),
    "inboxChanges" to proposal.inboxChanges.map(::change), "nip65Changes" to proposal.nip65Changes.map(::change),
    "adding" to proposal.adding.map(::entry), "removing" to proposal.removing.map(::entry), "retaining" to proposal.retaining.map(::entry))
}

class BoopMarmotModule : Module() {
  private val lifecycle = Mutex()
  private val socialLifecycle = Mutex()
  private val shutdownTurn = Mutex()
  private val chatPins = Mutex()
  private val observer = CoroutineScope(SupervisorJob() + Dispatchers.IO)
  private data class AccountObservation(val account: String, val events: EventsSubscription, val job: Job)
  private val accountObservations = ConcurrentHashMap<String, AccountObservation>()
  private data class Observation(val ticket: CompletableJob, val accountScoped: Boolean)
  private val observations = ConcurrentHashMap<String, Observation>()
  private val directoryWork = ConcurrentHashMap<Job, Boolean>()
  private data class HistoryCursor<T>(val scope: String, val cursor: T)
  private val accountAttachmentHistoryCursors = ConcurrentHashMap<String, HistoryCursor<AccountAttachmentCursor>>()
  private data class MediaVersion(val scope: String, val account: AccountAttachmentVersion? = null, val group: AttachmentHistoryVersion? = null)

  private val sharedMedia = SharedMediaHistory()
  private val windows = mutableMapOf<String, NativeWindow>()
  private val windowSessions = mutableMapOf<String, Session>()
  // Guarded by lifecycle. The reservation closes the cancel-before-open race;
  // the Job cancels UniFFI's Rust future while it is still opening.
  private val conversationOpens = mutableMapOf<String, ConversationOpenRequest>()
  private val uploads = mutableMapOf<String, MediaFileTransferControlFfi>()
  private var attachmentHandoff: CompletableDeferred<Unit>? = null
  private var session: Session? = null
  private var signerAccount: String? = null
  private var signerGeneration = 0L
  private var signerTransitioning = false
  private class SignerCalls(var count: Int = 0, val drained: CompletableDeferred<Unit> = CompletableDeferred())
  private val signerCalls = mutableMapOf<Long, SignerCalls>()
  private var retiringWindows = 0
  @Volatile private var socialOwner: SocialNativeOwner? = null
  private val socialWindows = SocialWindowRegistry<SocialWindow>()
  private val socialMedia = SocialMediaRegistry<PublicMediaDownload>(release = PublicMediaDownload::release)
  private val socialCancellations = ConcurrentHashMap<String, SocialCancellation>()
  private val socialCancellationLock = Any()
  private data class SocialBridgeSession(val token: String, val session: SocialSession)
  @Volatile private var socialBridgeSession: SocialBridgeSession? = null
  private var socialOwnerClosing = false // Guarded by this@BoopMarmotModule.
  private var marmotRuntime: Marmot? = null
  private var identityImport: Pair<String, PreparedIdentityImport>? = null
  private var runtimeConfiguration: RuntimeConfiguration? = null
  private var runtimeStarted = false
  private var closingAccount = false
  private val transitioningAccounts = mutableSetOf<String>() // Guarded by lifecycle.
  private val attachmentAdmissions = ConcurrentHashMap<String, AtomicBoolean>()
  private val attachmentControls = ConcurrentHashMap<String, AttachmentTransferControl>()
  @Volatile private var downloadsForeground = true
  private val foregroundGeneration = AtomicLong()
  private val foregroundLock = Any()
  private var pressureContext: Context? = null
  private val memoryPressure = object : ComponentCallbacks2 {
    override fun onTrimMemory(level: Int) {
      if (level != ComponentCallbacks2.TRIM_MEMORY_UI_HIDDEN) sendEvent("memoryPressure")
    }
    override fun onConfigurationChanged(newConfig: Configuration) = Unit
    @Deprecated("Fallback for older Android releases")
    override fun onLowMemory() = sendEvent("memoryPressure")
  }

  private fun stopMemoryPressure() {
    pressureContext?.unregisterComponentCallbacks(memoryPressure)
    pressureContext = null
  }

  private fun ModuleDefinitionBuilder.defineSharedMedia() {
    AsyncFunction("existingDirectConversation") Coroutine { owner: String, peer: String ->
      withSession(owner) { active ->
        active.kit.existingDirectConversation(active.account, peer)?.takeIf { it.reusable }?.groupIdHex
      }
    }
    AsyncFunction("sharedMediaPage") Coroutine { owner: String, group: String?, sender: String?, after: Double?, before: Double?, caption: String?, token: String?, baseline: String? ->
      withSession(owner) { active ->
        val query = SharedMediaHistory.Query(group, sender, after?.toULong(), before?.toULong(), caption)
        sharedMedia.page(active.kit, active.account, query, token, baseline)
      }
    }
    AsyncFunction("sharedMediaChanges") Coroutine { owner: String, baseline: String ->
      withSession(owner) { active -> sharedMedia.changes(active.kit, active.account, baseline) }
    }
    AsyncFunction("sharedMediaRelease") Coroutine { handle: String ->
      sharedMedia.release(handle)
      Unit
    }
  }

  private fun ModuleDefinitionBuilder.defineSocial() {
    AsyncFunction("socialActivate") Coroutine { account: String ->
      socialProtocol {
        if (!Regex("[0-9a-f]{64}").matches(account)) throw problem("SocialInvalidArgument")
        socialLifecycle.withLock {
          val opened = activateSocialForNativeOwner(account)
          synchronized(socialCancellationLock) {
            socialWindows.activate(opened.generation()).forEach { it.closeWindow() }
            socialMedia.activate(opened.generation())
            retireSocialCancellations()
            SocialBridgeSession(socialBridgeGeneration.incrementAndGet().toString(), opened).also {
              socialBridgeSession = it
            }.token
          }
        }
      }
    }
    AsyncFunction("socialSetAuthorization") Coroutine { generation: String, enabled: Boolean, unlocked: Boolean ->
      socialProtocol {
        socialLifecycle.withLock {
          val active = socialSession(generation)
          socialOwner?.setAuthorization(active, enabled, unlocked)
          if (!enabled || !unlocked) socialMedia.revoke(active.generation())
        }
      }
    }
    AsyncFunction("socialConfigureRelays") Coroutine { generation: String, relays: List<Map<String, Any>> ->
      socialProtocol {
        val active = socialSession(generation)
        val config = relays.map { relay ->
          RelayConfig(
            url = relay["url"] as? String ?: throw problem("SocialInvalidArgument"),
            read = relay["read"] as? Boolean ?: throw problem("SocialInvalidArgument"),
            write = relay["write"] as? Boolean ?: throw problem("SocialInvalidArgument"),
            discovery = relay["discovery"] as? Boolean ?: throw problem("SocialInvalidArgument"),
          )
        }
        active.configureRelays(config)
        active.configureNotificationRelays(config.asSequence().filter { it.read }.map { it.url }.take(2).toList())
      }
    }
    AsyncFunction("socialRelayConnectionStatuses") Coroutine { generation: String ->
      socialProtocol {
        socialSession(generation).relayConnectionStatuses().map {
          mapOf("url" to it.url, "connected" to it.connected)
        }
      }
    }
    AsyncFunction("socialReconnectRelay") Coroutine { generation: String, url: String ->
      socialProtocol {
        socialSession(generation).socialReconnectRelay(url)
        Unit
      }
    }
    AsyncFunction("relayCheckHealth") Coroutine { account: String, url: String, cancellationId: String ->
      socialProtocol {
        if (!account.matches(Regex("^[0-9a-f]{64}$"))) throw problem("SocialInvalidArgument")
        val token = socialCancellation(cancellationId)
        try {
          synchronized(socialCancellationLock) {
            if (socialCancellations[cancellationId] !== token) throw problem("SocialCancelled")
          }
          withSigner(account) { Unit }
          synchronized(socialCancellationLock) {
            if (socialCancellations[cancellationId] !== token) throw problem("SocialCancelled")
          }
          val result = relayCheckHealth(url, token)
          synchronized(socialCancellationLock) {
            if (socialCancellations[cancellationId] !== token) throw problem("SocialCancelled")
          }
          mapOf(
            "connectivity" to result.connectivity,
            "protocol" to result.protocol,
            "latencyMs" to result.latencyMs?.toDouble(),
          )
        } finally { socialCancellations.remove(cancellationId, token) }
      }
    }
    AsyncFunction("socialRetire") Coroutine { generation: String ->
      socialProtocol {
        socialLifecycle.withLock {
          val active = socialSession(generation)
          retireSocialOwner(active.account())
        }
      }
    }
    AsyncFunction("socialOpenFeed") Coroutine { generation: String, sourceJson: String, size: Int, cancellationId: String ->
      socialProtocol {
        requireSocialJson(sourceJson, 32_768)
        val active = socialSession(generation)
        val accessEpoch = socialMedia.epoch(active.generation()) ?: throw problem("SocialSessionClosed")
        val token = socialCancellation(cancellationId)
        try {
          val window = active.openBrowsingFeed(sourceJson, size.toUInt(), token)
          socialOpened(generation, active, window, accessEpoch, cancellationId, token)
        } finally { socialCancellations.remove(cancellationId, token) }
      }
    }
    AsyncFunction("socialOpenThread") Coroutine { generation: String, targetJson: String, size: Int, cancellationId: String ->
      socialProtocol {
        requireSocialJson(targetJson, 32_768)
        val active = socialSession(generation)
        val accessEpoch = socialMedia.epoch(active.generation()) ?: throw problem("SocialSessionClosed")
        val token = socialCancellation(cancellationId)
        try {
          val window = active.openBrowsingThread(targetJson, size.toUInt(), token)
          socialOpened(generation, active, window, accessEpoch, cancellationId, token)
        } finally { socialCancellations.remove(cancellationId, token) }
      }
    }
    AsyncFunction("socialWindowSnapshot") Coroutine { generation: String, id: String ->
      socialProtocol {
        val active = socialSession(generation)
        val accessEpoch = socialMedia.epoch(active.generation()) ?: throw problem("SocialSessionClosed")
        val snapshot = socialWindow(generation, id).snapshotJson()
        socialWindow(generation, id)
        if (!socialMedia.isCurrent(active.generation(), accessEpoch)) throw problem("SocialSessionClosed")
        snapshot
      }
    }
    AsyncFunction("socialWindowObserve") Coroutine { generation: String, id: String, revisionGeneration: String, sequence: String, cancellationId: String ->
      socialProtocol {
        val active = socialSession(generation)
        val accessEpoch = socialMedia.epoch(active.generation()) ?: throw problem("SocialSessionClosed")
        val window = socialWindow(generation, id)
        val token = socialCancellation(cancellationId)
        try {
          val update = window.observeJson(WindowRevision(revisionGeneration.toULong(), sequence.toULong()), token)
          socialWindow(generation, id)
          if (socialCancellations[cancellationId] !== token || !socialMedia.isCurrent(active.generation(), accessEpoch))
            throw problem("SocialCancelled")
          update
        } finally { socialCancellations.remove(cancellationId, token) }
      }
    }
    AsyncFunction("socialWindowCommand") Coroutine { generation: String, id: String, command: String, revisionGeneration: String, sequence: String, target: String? ->
      socialProtocol {
        val active = socialSession(generation)
        val accessEpoch = socialMedia.epoch(active.generation()) ?: throw problem("SocialSessionClosed")
        val window = socialWindow(generation, id)
        val revision = WindowRevision(revisionGeneration.toULong(), sequence.toULong())
        val navigation = when (command) {
          "next" -> mapOf("revision" to socialRevision(window.loadNext(revision)), "target" to null)
          "previous" -> mapOf("revision" to socialRevision(window.loadPrevious(revision)), "target" to null)
          "refresh" -> mapOf("revision" to socialRevision(window.refresh(revision)), "target" to null)
          "anchor" -> mapOf("revision" to socialRevision(window.setAnchor(revision, target ?: throw problem("SocialInvalidArgument"))), "target" to null)
          "order_replies" -> {
            val order = when (target) {
              "newest" -> ReplyOrder.NEWEST
              "popular" -> ReplyOrder.POPULAR
              "private" -> ReplyOrder.PRIVATE
              else -> throw problem("SocialInvalidArgument")
            }
            mapOf("revision" to socialRevision(window.orderReplies(revision, order)), "target" to null)
          }
          "private_older", "private_newer" -> {
            val next = window.pagePrivateReplies(revision, target ?: throw problem("SocialInvalidArgument"), command == "private_older")
            mapOf("revision" to socialRevision(next), "target" to null)
          }
          "reveal" -> {
            val result = window.revealReply(revision, target ?: throw problem("SocialInvalidArgument"))
            mapOf("revision" to socialRevision(result.revision), "target" to result.target)
          }
          "jump" -> {
            val result = window.jumpToStart(revision)
            mapOf("revision" to socialRevision(result.revision), "target" to result.target)
          }
          else -> throw problem("SocialInvalidArgument")
        }
        socialWindow(generation, id)
        if (!socialMedia.isCurrent(active.generation(), accessEpoch)) throw problem("SocialSessionClosed")
        navigation
      }
    }
    AsyncFunction("socialWindowActivity") Coroutine { generation: String, id: String, activity: String, visibleIds: List<String> ->
      socialProtocol {
        val mode = when (activity) {
          "suspended" -> WindowActivity.SUSPENDED
          "preparing" -> WindowActivity.PREPARING
          "visible" -> WindowActivity.VISIBLE
          "focused" -> WindowActivity.FOCUSED
          else -> throw problem("SocialInvalidArgument")
        }
        socialWindow(generation, id).setActivity(mode, visibleIds)
      }
    }
    AsyncFunction("socialCloseWindow") Coroutine { generation: String, id: String ->
      socialProtocol {
        val active = socialSession(generation)
        (socialWindows.remove(active.generation(), id) ?: throw problem("SocialWindowClosed")).closeWindow()
      }
    }
    AsyncFunction("socialBrowse") Coroutine { generation: String, requestJson: String, cancellationId: String ->
      socialProtocol {
        requireSocialJson(requestJson, 65_536)
        val active = socialSession(generation)
        val accessEpoch = socialMedia.epoch(active.generation()) ?: throw problem("SocialSessionClosed")
        val token = socialCancellation(cancellationId)
        try {
          val result = active.browseJson(requestJson, token)
          socialSession(generation)
          if (socialCancellations[cancellationId] !== token || !socialMedia.isCurrent(active.generation(), accessEpoch))
            throw problem("SocialCancelled")
          result
        } finally { socialCancellations.remove(cancellationId, token) }
      }
    }
    AsyncFunction("socialAction") Coroutine { generation: String, requestJson: String, cancellationId: String ->
      socialProtocol {
        requireSocialJson(requestJson, 65_536)
        val active = socialSession(generation)
        val accessEpoch = socialMedia.epoch(active.generation()) ?: throw problem("SocialSessionClosed")
        val token = socialCancellation(cancellationId)
        try {
          val result = active.actionJson(requestJson, token)
          socialSession(generation)
          if (socialCancellations[cancellationId] !== token || !socialMedia.isCurrent(active.generation(), accessEpoch))
            throw problem("SocialCancelled")
          result
        } finally { socialCancellations.remove(cancellationId, token) }
      }
    }
    AsyncFunction("socialUploadAttachment") Coroutine { generation: String, uri: String, mime: String, server: String, cancellationId: String ->
      socialProtocol {
        if (uri.toByteArray(Charsets.UTF_8).size > 4_096 || mime.length !in 1..256 || server.length !in 1..2_048)
          throw problem("SocialInvalidArgument")
        val active = socialSession(generation)
        val accessEpoch = socialMedia.epoch(active.generation()) ?: throw problem("SocialSessionClosed")
        val token = socialCancellation(cancellationId)
        var source: app.boop.social.ffi.PublicMediaSource? = null
        try {
          val file = socialPickerFile(uri)
          val channel = Files.newByteChannel(file, StandardOpenOption.READ, LinkOption.NOFOLLOW_LINKS)
          channel.use { input ->
            if (!Files.isRegularFile(file, LinkOption.NOFOLLOW_LINKS) || input.size() == 0L)
              throw problem("SocialInvalidMedia")
            if (input.size() > 256L * 1024 * 1024) throw problem("SocialMediaTooLarge")
            socialSession(generation)
            if (socialCancellations[cancellationId] !== token || !socialMedia.isCurrent(active.generation(), accessEpoch))
              throw problem("SocialCancelled")
            val stage = active.beginPublicMediaUpload(token)
            source = stage
            val buffer = ByteBuffer.allocate(1024 * 1024)
            var uploaded = 0L
            var offset = 0uL
            while (true) {
              buffer.clear()
              val count = input.read(buffer)
              if (count < 0) break
              if (count == 0) continue
              uploaded += count
              if (uploaded > 256L * 1024 * 1024) throw problem("SocialMediaTooLarge")
              socialSession(generation)
              if (socialCancellations[cancellationId] !== token || !socialMedia.isCurrent(active.generation(), accessEpoch))
                throw problem("SocialCancelled")
              val nextOffset = active.appendPublicMedia(stage, offset, buffer.array().copyOf(count), token)
              if (nextOffset != uploaded.toULong()) throw problem("SocialNativeFailure")
              offset = nextOffset
            }
            if (uploaded == 0L) throw problem("SocialInvalidMedia")
            socialSession(generation)
            if (socialCancellations[cancellationId] !== token || !socialMedia.isCurrent(active.generation(), accessEpoch))
              throw problem("SocialCancelled")
            val result = active.uploadAttachmentJson(stage, server, mime, token)
            socialSession(generation)
            if (socialCancellations[cancellationId] !== token || !socialMedia.isCurrent(active.generation(), accessEpoch))
              throw problem("SocialCancelled")
            result
          }
        } finally {
          source?.release()
          socialCancellations.remove(cancellationId, token)
        }
      }
    }
    AsyncFunction("socialOpenMedia") Coroutine { generation: String, attachmentJson: String, cancellationId: String ->
      socialProtocol {
        requireSocialJson(attachmentJson, 32_768)
        val active = socialSession(generation)
        val generationId = active.generation()
        val mediaEpoch = socialMedia.epoch(generationId) ?: throw problem("SocialSessionClosed")
        val token = socialCancellation(cancellationId)
        try {
          val media = active.downloadBrowsingMedia(attachmentJson, token)
          var mediaId: String? = null
          try {
            socialSession(generation)
            synchronized(socialCancellationLock) {
              if (socialCancellations[cancellationId] !== token) throw problem("SocialCancelled")
              val registeredId = socialMedia.register(generationId, mediaEpoch, media)
                ?: throw problem("SocialSessionClosed")
              mediaId = registeredId
              mapOf("id" to registeredId, "path" to media.localPath(), "mime" to media.mimeType())
            }
          } catch (error: Throwable) {
            mediaId?.let { socialMedia.remove(generationId, it) }
            media.release()
            throw error
          }
        } finally { socialCancellations.remove(cancellationId, token) }
      }
    }
    AsyncFunction("socialCloseMedia") Coroutine { generation: String, id: String ->
      socialProtocol {
        val active = socialSession(generation)
        socialMedia.remove(active.generation(), id)?.release() ?: throw problem("SocialMediaClosed")
        Unit
      }
    }
    AsyncFunction("socialCancel") Coroutine { cancellationId: String ->
      socialProtocol {
        synchronized(socialCancellationLock) { socialCancellations.remove(cancellationId)?.cancel() }
      }
    }
  }

  override fun definition() = ModuleDefinition {
    Name("BoopMarmot")
    Events("onboardingProgress", "windowChanged", "windowClosed", "attachmentProgress", "directorySearchResults", "relayLiveness", "blockedUsers", "backupRestore", "memoryPressure", "accountEvent")
    defineSocial()
    OnStartObserving("memoryPressure") {
      if (pressureContext == null) {
        pressureContext = appContext.reactContext?.applicationContext
        pressureContext?.registerComponentCallbacks(memoryPressure)
      }
    }
    OnStopObserving("memoryPressure") { stopMemoryPressure() }
    OnActivityEntersForeground {
      val generation = synchronized(foregroundLock) {
        downloadsForeground = true
        foregroundGeneration.incrementAndGet()
      }
      socialOwner?.setForeground(true, generation)
    }
    OnActivityEntersBackground {
      val generation = synchronized(foregroundLock) {
        downloadsForeground = false
        foregroundGeneration.incrementAndGet()
      }
      socialOwner?.setForeground(false, generation)
      synchronized(socialCancellationLock) {
        socialBridgeSession?.let { socialMedia.revoke(it.session.generation()) }
      }
      observations.forEach { (id, observation) ->
        if (!observation.accountScoped && observations.remove(id, observation)) observation.ticket.cancel()
      }
      directoryWork.forEach { (job, foreground) -> if (foreground) job.cancel() }
      attachmentAdmissions.values.forEach { it.set(true) }
      val controls = attachmentControls.values.toList()
      observer.launch {
        lifecycle.withLock { discardImport() }
        controls.forEach { runCatching { it.cancel() } }
      }
    }

    defineAccounts()
    defineDirectory()
    defineAccountLifecycle()
    defineRelayCommands()
    defineWindows()
    defineGroups()
    defineMediaInspection()
    defineAttachments()
    defineMessages()
    defineModeration()
    defineConversationActions()
    defineSharedMedia()
    defineOutgoingCommands()
    defineBackupRestore()
    defineDeviceCommands(this@BoopMarmotModule)
    OnDestroy {
      stopMemoryPressure()
      observer.launch { try { shutdown(closeRuntime = true) } finally { observer.cancel() } }
    }
  }

  private fun ModuleDefinitionBuilder.defineAccounts() {
    AsyncFunction("listAccounts") Coroutine { general: List<String>, discovery: List<String>, mediaOrigin: String? ->
      socialLifecycle.withLock {
        val accounts = withRuntime(general, discovery, mediaOrigin, reconfigure = false, start = false) { kit ->
          kit.listAccounts().filter { it.localSigning }.map {
            mapOf("key" to it.accountIdHex, "signedOut" to it.signedOut, "unlinked" to it.unlinked,
              "readiness" to if (kit.onboardingRecoveryRequired(it.accountIdHex)) "recovery_required" else kit.accountSetupReadiness(it.accountIdHex).name.lowercase())
          }
        }
        recoverPendingSocialCleanup(accounts.mapNotNull { it["key"] as? String }.toSet())
        accounts
      }
    }
    AsyncFunction("startAccountEvents") Coroutine { subscriptionId: String, account: String ->
      startAccountEvents(subscriptionId, account)
    }
    AsyncFunction("stopAccountEvents") Coroutine { subscriptionId: String ->
      stopAccountEvents(subscriptionId)
    }
    AsyncFunction("prepareIdentityImport") Coroutine { token: String, input: String, password: String ->
      lifecycle.withLock {
        protocol {
          if (!downloadsForeground || closingAccount) throw problem("AccountClosed")
          discardImport()
          val generation = foregroundGeneration.get()
          val kit = marmotRuntime ?: throw problem("AccountClosed")
          val prepared = kit.prepareIdentityImport(input, password)
          if (!downloadsForeground || generation != foregroundGeneration.get()) {
            prepared.close()
            throw problem("AccountClosed")
          }
          identityImport = token to prepared
          prepared.publicKey()
        }
      }
    }
    AsyncFunction("discardIdentityImport") Coroutine { token: String ->
      lifecycle.withLock { if (identityImport?.first == token) discardImport() }
    }
    AsyncFunction("accountSetupDestinations") Coroutine { token: String?, declared: List<String>, selected: List<String>, selectedOnly: Boolean ->
      lifecycle.withLock {
        protocol {
          val kit = marmotRuntime ?: throw problem("AccountClosed")
          val account = token?.let { request ->
            val key = identityImport?.takeIf { it.first == request }?.second?.publicKey()
              ?: throw problem("IdentityImportExpired")
            key.takeIf { kit.listAccounts().any { it.accountIdHex == key } }
          }
          kit.accountSetupDestinations(account, declared, selected, selectedOnly).map {
            mapOf("endpoint" to it.endpoint, "declared" to it.declared, "selected" to it.selected, "publicIndexer" to it.publicIndexer)
          }
        }
      }
    }
    AsyncFunction("installAccount") Coroutine { token: String?, name: String?, about: String?, general: List<String>, inbox: List<String>, discovery: List<String>, selectedRelaysOnly: Boolean ->
      socialLifecycle.withLock {
        withRuntime(general, discovery, null, reconfigure = false) { kit ->
          if (!downloadsForeground) throw problem("AccountClosed")
          val account = if (token != null) {
            val prepared = identityImport?.takeIf { it.first == token }?.second ?: throw problem("IdentityImportExpired")
            identityImport = null
            try {
              kit.beginPreparedOnboarding(prepared, OnboardingOptionsFfi(
                defaultRelays = general, discoveryRelays = discovery, inboxRelays = inbox,
                selectedRelaysOnly = selectedRelaysOnly,
              )).accountIdHex
            } finally { prepared.close() }
          } else {
            val profile = UserProfileMetadataFfi(name, name, about, null, null, null, null)
            kit.createIdentityWithInitialProfile(profile, general, general, inbox, selectedRelaysOnly).account.accountIdHex
          }
          disableAutomaticAttachmentAcquisition(kit, account)
          account
        }
      }
    }
    AsyncFunction("accountOnboarding") Coroutine { key: String, action: String, step: String?, revision: String?, epoch: String?, progressId: String? ->
      lifecycle.withLock {
        protocol {
          if (transitioningAccounts.isNotEmpty() || closingAccount) throw problem("AccountBusy")
          val kit = marmotRuntime ?: throw problem("AccountClosed")
          if (action != "read") startRuntime(kit)
          val selectedStep = { OnboardingStepFfi.valueOf(step?.uppercase() ?: throw problem("InvalidOnboardingStep")) }
          val snapshot = withOnboardingProgress(kit, key, progressId) {
            when (action) {
            "read" -> kit.onboardingSnapshot(key)
            "run" -> kit.runOnboarding(key)
            "retry" -> kit.retryOnboardingStep(key, selectedStep())
            "skip" -> kit.continueOnboardingWithout(key, selectedStep())
            "propose" -> kit.proposeOnboardingRecommendedRelays(key, selectedStep())
            "approve" -> {
              val displayed = revision?.toULongOrNull() ?: throw problem("InvalidOnboardingRevision")
              if (epoch == null) kit.approveOnboardingRepair(key, displayed)
              else kit.approveOnboardingRepairInEpoch(key, displayed, epoch)
            }
            "acknowledge" -> {
              val displayed = revision?.toULongOrNull() ?: throw problem("InvalidOnboardingRevision")
              if (epoch == null) kit.acknowledgeOnboardingSingleDevice(key, displayed)
              else kit.acknowledgeOnboardingSingleDeviceInEpoch(key, displayed, epoch)
            }
            "cancelRepair" -> kit.cancelOnboardingRepair(key)
            "recover" -> { kit.recoverOnboarding(key, true); null }
            "cancel" -> { kit.cancelOnboarding(key); null }
            else -> throw problem("InvalidOnboardingAction")
            }
          }
          snapshot?.let {
            mapOf("ready" to it.ready, "revision" to it.revision.toString(), "epoch" to it.recoveryEpoch,
              "proposal" to it.proposal?.let { proposal ->
                mapOf("read" to proposal.readRelays, "write" to proposal.writeRelays,
                  "inconclusive" to proposal.inconclusive)
              },
              "deviceNotice" to it.singleDeviceNotice?.let { notice ->
                mapOf("discovery" to notice.discovery.name.lowercase(), "complete" to notice.discoveryComplete)
              },
              "steps" to it.steps.map { row ->
                mapOf("step" to row.step.name.lowercase(), "status" to row.status.name.lowercase(),
                  "issues" to row.findings.map { it.issue.name.lowercase() }.distinct(),
                  "actions" to row.actions.map { action -> action.name.lowercase() })
              })
          }
        }
      }
    }
    AsyncFunction("selectSigner") Coroutine { key: String ->
      lifecycle.withLock {
        protocol {
          val kit = marmotRuntime ?: throw problem("AccountClosed")
          if (closingAccount || signerTransitioning || key in transitioningAccounts || signerAccount?.let { it != key } == true)
            throw problem("AccountBusy")
          if (kit.listAccounts().none { it.accountIdHex == key && it.localSigning && !it.signedOut && !it.unlinked })
            throw problem("AccountSignedOut")
          kit.localAccountKeyPackages(key)
          val profile = kit.userProfile(key)
          if (signerAccount != key) {
            signerAccount = key
            signerGeneration++
          }
          mapOf("name" to (profile?.displayName ?: profile?.name), "about" to profile?.about)
        }
      }
    }
  }

  private fun projectProfile(item: CachedIdentityProjectionFfi): Document? {
    val key = item.accountIdHex ?: return null
    return profileDocument(key, item.profile ?: return null, item.website, item.bot)
  }

  private fun ModuleDefinitionBuilder.defineDirectory() {
    AsyncFunction("readProfiles") Coroutine { owner: String, keys: List<String> ->
      withSigner(owner) { kit -> kit.cachedIdentityProjections(keys).mapNotNull(::projectProfile) }
    }
    AsyncFunction("refreshProfiles") Coroutine { owner: String, keys: List<String>, hints: List<String> ->
      withDirectory(owner) { kit ->
        val result = if (keys.size == 1 && hints.isNotEmpty() && !kit.accountSelectedRelaysOnly(owner)) {
          kit.refreshProfile(keys.single(), hints)
          kit.cachedIdentityProjections(keys)
        } else kit.refreshProfiles(owner, keys)
        result.mapNotNull(::projectProfile)
      }
    }
    AsyncFunction("updatePublicProfile") Coroutine { owner: String, fields: Map<String, String> ->
      withDirectory(owner) { kit -> kit.updateUserProfileUsingAccountRelays(owner, fields); Unit }
    }
    Function("decodeIdentityReference") { reference: String ->
      initializeBindings(appContext.reactContext ?: throw problem("ContextUnavailable"))
      referenceDocument(reference, ReferenceContextFfi.IDENTITY)
    }
    AsyncFunction("cachedDirectorySearch") Coroutine { owner: String, query: String ->
      withSigner(owner) { kit -> kit.searchCachedUsers(owner, query, 48u).map { searchResultDocument(it) } }
    }
    Function("prepareObservation") { id: String, accountScoped: Boolean ->
      if (observations.size >= 8) throw problem("SearchInProgress")
      observations.putIfAbsent(id, Observation(Job(), accountScoped)) == null
    }
    AsyncFunction("searchDirectory") Coroutine { owner: String, id: String, query: String ->
      withObservation(owner, id) { kit ->
        kit.searchUsers(owner, query, 0u, 2u).use { search ->
          while (true) {
            val update = search.nextUpdate() ?: break
            currentCoroutineContext().ensureActive()
            if (update.trigger is SearchUpdateTriggerFfi.Error) continue
            val rows = (update.newResults + update.updatedResults).take(48).map { searchResultDocument(it) }
            if (rows.isNotEmpty()) {
              withDirectory(owner) { Unit }
              sendEvent("directorySearchResults", mapOf("id" to id, "rows" to rows))
            }
          }
        }
      }
    }
    Function("cancelObservation") { id: String -> observations.remove(id)?.ticket?.cancel(); Unit }
    AsyncFunction("requestAvatarAssets") Coroutine { owner: String, targets: List<String> ->
      withSession(owner) { active ->
        active.kit.requestAvatarAssets(active.account, targets).map { it.document() }
      }
    }
    AsyncFunction("readAvatarAssets") Coroutine { owner: String, references: List<String> ->
      withSession(owner) { active ->
        active.kit.readAvatarAssets(active.account, references, 4uL * 1024uL * 1024uL).map { asset ->
          val mime = asset.mediaType
          val uri = if (asset.bytes.isNotEmpty() && mime != null && mime in setOf("image/jpeg", "image/png", "image/webp", "image/gif")) {
            val data = android.util.Base64.encodeToString(asset.bytes, android.util.Base64.NO_WRAP)
            "data:$mime;base64,$data"
          } else null
          mapOf("reference" to asset.reference, "revision" to asset.contentRevision.toString(),
            "availability" to asset.availability.name.lowercase(), "deferred" to asset.deferred, "uri" to uri)
        }
      }
    }
    AsyncFunction("clearMarmotAvatarCache") Coroutine { owner: String ->
      withDirectory(owner) { it.clearAvatarCache(owner) }
    }
    AsyncFunction("accountNetworkReady") Coroutine { key: String ->
      withSigner(key) { it.accountSetupReadiness(key) == AccountSetupReadinessFfi.NETWORK_READY }
    }
  }

  private fun ModuleDefinitionBuilder.defineAccountLifecycle() {
    AsyncFunction("removeAccount") Coroutine { key: String ->
      socialLifecycle.withLock {
        lifecycle.withLock {
          if (closingAccount || signerAccount == key || session?.account == key || key in transitioningAccounts)
            throw problem("AccountBusy")
          if (marmotRuntime == null) throw problem("AccountClosed")
          transitioningAccounts += key
        }
        try {
          protocol {
            retireSocialOwner(key)
            markPendingSocialCleanup(key)
            lifecycle.withLock {
              val kit = marmotRuntime ?: throw problem("AccountClosed")
              if (kit.listAccounts().any { it.accountIdHex == key && it.localSigning }) kit.removeAccount(key)
            }
            cleanupSocialAccount(key)
          }
        } finally {
          withContext(NonCancellable) { lifecycle.withLock { transitioningAccounts -= key } }
        }
      }
    }
    AsyncFunction("retrySocialCleanup") Coroutine { key: String ->
      socialLifecycle.withLock {
        lifecycle.withLock {
          protocol {
            if (key in transitioningAccounts || closingAccount || signerAccount == key || session?.account == key)
              throw problem("AccountBusy")
            val kit = marmotRuntime ?: throw problem("AccountClosed")
            if (kit.listAccounts().any { it.accountIdHex == key && it.localSigning }) throw problem("AccountBusy")
          }
          transitioningAccounts += key
        }
        try {
          protocol { cleanupSocialAccount(key) }
        } finally {
          withContext(NonCancellable) { lifecycle.withLock { transitioningAccounts -= key } }
        }
      }
    }
    AsyncFunction("signOutAccount") Coroutine { key: String, deleteKeyPackages: Boolean ->
      socialLifecycle.withLock {
        val signerGenerationToDrain = lifecycle.withLock {
          if (session?.account == key || closingAccount || key in transitioningAccounts) throw problem("AccountBusy")
          if (marmotRuntime == null) throw problem("AccountClosed")
          transitioningAccounts += key
          signerGeneration.takeIf { signerAccount == key }
        }
        try {
          protocol {
            retireSocialOwner(key)
            signerGenerationToDrain?.let { awaitSignerCalls(it) }
            lifecycle.withLock {
              val outcome = (marmotRuntime ?: throw problem("AccountClosed")).signOut(key, deleteKeyPackages)
              accountObservations.filterValues { it.account == key }.keys.toList().forEach(::stopAccountEventsLocked)
              if (signerAccount == key) { signerAccount = null; signerGeneration++ }
              signOutOutcomeWire(outcome)
            }
          }
        } finally {
          withContext(NonCancellable) { lifecycle.withLock { transitioningAccounts -= key } }
        }
      }
    }
    AsyncFunction("signOutAndWipeAccount") Coroutine { key: String ->
      socialLifecycle.withLock {
        val signerGenerationToDrain = lifecycle.withLock {
          if ((session?.account != null && session?.account != key) || closingAccount || key in transitioningAccounts)
            throw problem("AccountBusy")
          if (marmotRuntime == null) throw problem("AccountClosed")
          transitioningAccounts += key
          signerGeneration.takeIf { signerAccount == key }
        }
        try {
          protocol {
            retireSocialOwner(key)
            signerGenerationToDrain?.let { awaitSignerCalls(it) }
            markPendingSocialCleanup(key)
            withContext(NonCancellable + Dispatchers.IO) { shutdownLocked(false, false) }
            val outcome = lifecycle.withLock {
              if (closingAccount || session != null) throw problem("AccountBusy")
              val outcome = (marmotRuntime ?: throw problem("AccountClosed")).signOutAndWipe(key)
              accountObservations.filterValues { it.account == key }.keys.toList().forEach(::stopAccountEventsLocked)
              if (signerAccount == key) { signerAccount = null; signerGeneration++ }
              outcome
            }
            val socialCleanup = if (outcome.localCleanup.completed) {
              runCatching { cleanupSocialAccount(key) }.fold(
                onSuccess = { mapOf("completed" to true, "reason" to null) },
                onFailure = { mapOf("completed" to false, "reason" to "SocialCleanupFailedAfterAccountRemoval") },
              )
            } else {
              mapOf("completed" to false, "reason" to "MarmotCleanupIncomplete")
            }
            wipeOutcomeWire(outcome).toMutableMap().apply { put("socialCleanup", socialCleanup) }
          }
        } finally {
          withContext(NonCancellable) { lifecycle.withLock { transitioningAccounts -= key } }
        }
      }
    }
    AsyncFunction("resumeAccountSetup").Coroutine<Unit> {
      lifecycle.withLock { protocol {
        if (transitioningAccounts.isNotEmpty() || closingAccount) throw problem("AccountBusy")
        startRuntime(marmotRuntime ?: throw problem("AccountClosed"))
      } }
    }
    AsyncFunction("signInAccount") Coroutine { key: String ->
      lifecycle.withLock { protocol {
        if (key in transitioningAccounts || closingAccount) throw problem("AccountBusy")
        (marmotRuntime ?: throw problem("AccountClosed")).signInAccount(key)
        Unit
      } }
    }
    AsyncFunction("releaseSignerAccount") Coroutine { key: String ->
      socialLifecycle.withLock {
        val retiringGeneration = lifecycle.withLock {
          if (session?.account == key || closingAccount || key in transitioningAccounts) throw problem("AccountBusy")
          if (signerTransitioning) throw problem("AccountBusy")
          val generation = signerGeneration.takeIf { signerAccount == key }
          if (generation != null) { signerAccount = null; signerGeneration++ }
          signerTransitioning = generation != null
          transitioningAccounts += key
          generation
        }
        try {
          withContext(NonCancellable) {
            try {
              protocol { retireSocialOwner(key) }
            } finally {
              if (retiringGeneration != null) awaitSignerCalls(retiringGeneration)
            }
          }
        } finally {
          withContext(NonCancellable) { lifecycle.withLock {
            signerTransitioning = false
            transitioningAccounts -= key
          } }
        }
      }
    }
    AsyncFunction("openAccount") Coroutine { key: String, general: List<String>, discovery: List<String>, mediaOrigin: String?, chatRead: List<String>? ->
      socialLifecycle.withLock {
        withRuntime(general, discovery, mediaOrigin, chatRead, key) { kit ->
          if (transitioningAccounts.isNotEmpty()) throw problem("AccountBusy")
          if (signerAccount != key) throw problem("IdentityMismatch")
          val known = kit.listAccounts().singleOrNull { it.accountIdHex == key && it.localSigning }
            ?: throw problem("IdentityMismatch")
          if (known.unlinked || known.signedOut) throw problem("AccountSignedOut")
          val current = session
          if (current != null && current.account != key) throw problem("IdentityMismatch")
          val opened = current ?: Session(key, kit)
          val readiness = opened.readiness()
          session = opened
          AttachmentHandoffProvider.activate(opened.account, opened.generation)
          readiness
        }
      }
    }
    AsyncFunction("signNostrEvent") Coroutine { key: String, event: String ->
      withSigner(key) { it.signNostrEvent(key, event) }
    }
    AsyncFunction("nostrCipher") Coroutine { key: String, peer: String, value: String, nip44: Boolean, encrypt: Boolean ->
      withSigner(key) { it.nostrCipher(key, peer, value, nip44, encrypt) }
    }
    AsyncFunction("exportIdentity") Coroutine { key: String, password: String? ->
      withSigner(key) { kit ->
        if (password == null) kit.revealNsec(key) else kit.exportEncryptedSecretKey(key, password)
      }
    }
    AsyncFunction("closeAccount") Coroutine { owner: String, pauseMessaging: Boolean ->
      withContext(NonCancellable + Dispatchers.IO) {
        socialLifecycle.withLock {
          val current = lifecycle.withLock { session?.account ?: signerAccount }
          if (current == owner) shutdownLocked(false, pauseMessaging)
        }
      }
    }
    AsyncFunction("shutdownRuntime").Coroutine<Unit> { shutdown(closeRuntime = true) }
    AsyncFunction("catchUp") Coroutine { owner: String ->
      withSession(owner) { session ->
        val events = session.kit.subscribeNotificationEvents()
        try {
          val catchUpId = session.kit.catchUpAccountsWithId()
          withTimeoutOrNull(30_000L) {
            while (true) {
              when (val event = events.nextEvent() ?: throw problem("CatchUpCompletionUnavailable")) {
                is NotificationSubscriptionEventFfi.DrainedThrough ->
                  if (event.catchUpId == catchUpId) return@withTimeoutOrNull Unit
                is NotificationSubscriptionEventFfi.Notification -> Unit
              }
            }
          } ?: throw problem("CatchUpCompletionUnavailable")
        } finally {
          events.close()
        }
      }
    }
    AsyncFunction("nextRetentionSweepDue") Coroutine { owner: String, nowMs: Double ->
      withSession(owner) { session ->
        mapOf("dueAtMs" to session.kit.nextRetentionSweepDue(owner, nowMs.toLong().toULong()).dueAtMs?.toDouble())
      }
    }
    AsyncFunction("sweepExpiredRetention") Coroutine { owner: String, nowMs: Double ->
      withSession(owner) { session ->
        val report = session.kit.sweepExpiredRetention(owner, nowMs.toLong().toULong())
        if (report.groups.any { it.status == RetentionSweepStatusFfi.FAILED }) throw problem("RetentionSweepFailed")
      }
    }
    AsyncFunction("notifyConnectivityRestored") Coroutine { owner: String ->
      withSession(owner) { it.kit.notifyConnectivityRestored() }
    }
  }

  private fun ModuleDefinitionBuilder.defineRelayCommands() {
    AsyncFunction("accountRelayLists") Coroutine { key: String ->
      withSigner(key) { kit ->
        val lists = kit.accountRelayLists(key)
        val general = kit.accountNip65Relays(key)
        val inbox = lists.inbox.relays
        val allowed = kit.classifyRelayEndpoints((general + inbox).distinct())
          .filter { it.policy == RelayEndpointPolicyFfi.ALLOWED }.map { it.endpoint }
        mapOf("general" to general, "write" to lists.nip65.relays, "inbox" to inbox,
          "bootstrap" to lists.bootstrapRelays, "allowed" to allowed,
          "retiredHosts" to kit.retiredRelayHosts())
      }
    }
    AsyncFunction("accountRelayHealth") Coroutine { key: String, check: Boolean ->
      withSession(key) { session ->
        relayHealthDocument(if (check) session.kit.checkAccountRelays(key) else session.kit.accountRelayHealth(key))
      }
    }
    AsyncFunction("accountSelectedRelaysOnly") Coroutine { key: String -> withSigner(key) { it.accountSelectedRelaysOnly(key) } }
    AsyncFunction("setAccountSelectedRelaysOnly") Coroutine { key: String, selected: Boolean -> withSigner(key) { it.setAccountSelectedRelaysOnly(key, selected) } }
    AsyncFunction("dismissRelayWarning") Coroutine { key: String, kind: String, fingerprint: String ->
      withSigner(key) { kit -> relayHealthDocument(kit.dismissRelayWarning(key, RelayWarningKindFfi.valueOf(kind.uppercase()), fingerprint)) }
    }
    AsyncFunction("clearDismissedRelayWarnings") Coroutine { key: String -> withSigner(key) { kit -> relayHealthDocument(kit.clearDismissedRelayWarnings(key)) } }
    AsyncFunction("proposeRelayRepair") Coroutine { key: String ->
      withSession(key) { session ->
        val proposal = session.kit.proposeRelayRepair(key, RelayRepairScopeFfi.ALL)
        session.repair.set(proposal)
        relayRepairProposalDocument(proposal)
      }
    }
    AsyncFunction("applyRelayRepair") Coroutine { key: String, proposalId: String ->
      withSession(key) { session ->
        val proposal = session.repair.get()
        if (proposal == null || proposal.proposalId != proposalId ||
            proposal.mode != RelayRepairModeFfi.APPLICABLE || !session.repair.compareAndSet(proposal, null))
          throw problem("StaleRelayRepairProposal")
        val outcome = session.kit.applyRelayRepair(key, proposal)
        mapOf("inboxPublished" to outcome.inboxPublished, "nip65Published" to outcome.nip65Published,
          "inboxError" to outcome.inboxError, "nip65Error" to outcome.nip65Error,
          "health" to relayHealthDocument(outcome.health))
      }
    }
    AsyncFunction("refreshAccountRelayLists") Coroutine { key: String, urls: List<String> ->
      withDirectory(key) { kit -> kit.refreshUserRelayLists(key, urls); Unit }
    }
    AsyncFunction("classifyRelays") Coroutine { key: String, urls: List<String> ->
      withSigner(key) { kit ->
        kit.classifyRelayEndpoints(urls).map { it.policy.name.lowercase() }
      }
    }
    AsyncFunction("setAccountRelays") Coroutine { key: String, inbox: Boolean, urls: List<String>, bootstrap: List<String> ->
      withDirectory(key) { kit ->
        if (inbox) kit.setAccountInboxRelays(key, urls, bootstrap)
        else kit.setAccountNip65Relays(key, urls, bootstrap)
        Unit
      }
    }
    AsyncFunction("reconnectMarmotRelay") Coroutine { owner: String, url: String ->
      withSession(owner) { it.kit.reconnectRelay(it.account, url); Unit }
    }
    AsyncFunction("watchRelayLiveness") Coroutine { key: String, id: String ->
      withObservation(key, id) { kit ->
        kit.subscribeRelayLiveness(key).use { stream ->
          suspend fun emit(rows: List<RelayLivenessFfi>) {
            withDirectory(key) { Unit }
            sendEvent("relayLiveness", mapOf("id" to id, "rows" to rows.map {
              mapOf("url" to it.url, "status" to it.status.name.lowercase(),
                "lastError" to it.lastError, "lastAttempt" to it.lastAttemptUnix?.toDouble())
            }))
          }
          try {
            emit(stream.snapshot())
            while (true) {
              val rows = stream.next() ?: break
              currentCoroutineContext().ensureActive()
              emit(rows)
            }
          } finally { stream.cancel() }
        }
      }
    }
  }

  private fun ModuleDefinitionBuilder.defineWindows() {
    AsyncFunction("conversationSuccessors") Coroutine { owner: String ->
      withSession(owner) { it.kit.conversationSuccessors(it.account) }
    }
    AsyncFunction("openChatList") Coroutine { owner: String, id: String, view: String, invitations: Boolean, search: String? ->
      withSession(owner) { active ->
        val selected = ChatListViewFfi.valueOf(view.uppercase())
        val pending = ChatListFilterNodeFfi.Condition(ChatListConditionFfi.PENDING_INVITE)
        val filter = when {
          invitations -> listOf(pending)
          search != null -> listOf(ChatListFilterNodeFfi.All(listOf(1u, 2u)), ChatListFilterNodeFfi.Not(3u), ChatListFilterNodeFfi.Text(search), pending)
          else -> listOf(ChatListFilterNodeFfi.Not(1u), pending)
        }
        val handle = active.kit.openChatListQueryWindow(active.account, ChatListViewQueryFfi(selected, filter), 40u)
        install(active, id, ChatListWindow(handle))
      }
    }
    AsyncFunction("openAttention") Coroutine { owner: String, id: String ->
      withSession(owner) { active ->
        install(active, id, AttentionWindow(active.kit.subscribeAccountAttention(), active.account))
      }
    }
    AsyncFunction("openGroupState") Coroutine { owner: String, id: String, group: String, roster: Boolean ->
      withSession(owner) { active ->
        val handle = active.kit.subscribeGroupState(active.account, group)
        val read: suspend () -> Document = {
          if (roster) rosterDocument(active.kit, active.account, group)
          else groupDocument(active.kit, active.account, group)
        }
        val details = try { read() } catch (error: Throwable) { handle.close(); throw error }
        install(active, id, GroupStateWindow(id, handle, details, if (roster) "groupRoster" else "groupState", read))
      }
    }
    AsyncFunction("openConversation") Coroutine { owner: String, id: String, group: String, target: String?, speculative: Boolean ->
      val requested = SystemClock.elapsedRealtime()
      withSession(owner) { active ->
        val openJob = currentCoroutineContext().job
        lifecycle.withLock {
          val request = conversationOpens[id] ?: throw problem("WindowClosed")
          if (request.owner !== active || request.cancelled) throw CancellationException("WindowClosed")
          request.job = openJob
        }
        val started = SystemClock.elapsedRealtime()
        val mode = when {
          target != null -> ConversationOpenModeFfi.MESSAGE
          speculative -> ConversationOpenModeFfi.LATEST
          else -> ConversationOpenModeFfi.AUTOMATIC
        }
        val rows = if (speculative) 56u else if (target != null) 40u else 100u
        val timeoutMs = if (speculative) 1_500u else 0u
        currentCoroutineContext().ensureActive()
        val handle = active.kit.openConversationWindow(
          active.account, group, mode, target, rows, timeoutMs,
        )
        try {
          currentCoroutineContext().ensureActive()
        } catch (error: Throwable) {
          withContext(NonCancellable) { ConversationWindow(handle).stop() }
          throw error
        }
        try {
          val snapshot = install(active, id, ConversationWindow(handle), id)
          if (isDebuggable()) Log.i(
            "BoopMarmot",
            "conversation_open admissionMs=${started - requested} elapsedMs=${SystemClock.elapsedRealtime() - started} speculative=$speculative rows=$rows ok=true",
          )
          snapshot
        } catch (error: Throwable) {
          if (isDebuggable()) Log.i(
            "BoopMarmot",
            "conversation_open admissionMs=${started - requested} elapsedMs=${SystemClock.elapsedRealtime() - started} speculative=$speculative rows=$rows ok=false",
          )
          throw error
        }
      }
    }
    AsyncFunction("beginConversationOpen") Coroutine { owner: String, id: String ->
      withSession(owner) { active ->
        lifecycle.withLock {
          if (id in windows || id in conversationOpens) throw problem("WindowLimit")
          val pending = conversationOpens.values.count { !it.installed }
          if (windows.size + retiringWindows + pending >= 16) throw problem("WindowLimit")
          conversationOpens[id] = ConversationOpenRequest(active)
        }
      }
      Unit
    }
    AsyncFunction("cancelConversationOpen") Coroutine { id: String ->
      val request = lifecycle.withLock {
        conversationOpens[id]?.also {
          it.cancelled = true
          it.installed = false
        }
      }
      request?.job?.cancel(CancellationException("WindowClosed"))
      if (request != null) releaseWindow(id)
      Unit
    }
    AsyncFunction("finishConversationOpen") Coroutine { id: String ->
      lifecycle.withLock { conversationOpens.remove(id) }
      Unit
    }
    AsyncFunction("openGroupCall") Coroutine { owner: String, id: String, group: String ->
      withSession(owner) { active ->
        val kinds = listOf(24884uL)
        val handle = active.kit.subscribeMessages(active.account, group, 64u, kinds)
        install(active, id, GroupCallWindow(id, handle) { active.kit.messages(active.account, group, 64u, kinds) })
      }
    }
    AsyncFunction("observeWindow") Coroutine { id: String ->
      lifecycle.withLock {
        requireWindowAccount(id)
        val window = windows[id] ?: throw problem("WindowClosed")
        if (window.job == null) window.job = observer.launch {
          try {
            while (isActive) {
              val value = window.next() ?: break
              lifecycle.withLock { requireWindowAccount(id) }
              val delta = windowDelta(window.latest, value)
              window.latest = value
              sendEvent("windowChanged", if (delta == null) mapOf("id" to id, "snapshot" to value)
                else mapOf("id" to id, "delta" to delta))
            }
            sendEvent("windowClosed", mapOf("id" to id, "code" to "WindowClosed"))
          } catch (e: CancellationException) {
            throw e
          } catch (e: Exception) {
            sendEvent("windowClosed", mapOf("id" to id, "code" to errorCode(e)))
          }
        }
      }
    }
    AsyncFunction("closeWindow") Coroutine { id: String ->
      releaseWindow(id)
    }
    AsyncFunction("windowSnapshot") Coroutine { id: String ->
      withWindow(id) { it.latest }
    }
    AsyncFunction("pageWindow") Coroutine { id: String, generation: String, sequence: String, direction: String ->
      withWindow(id) { it.page(generation, sequence.toULong(), direction) }
    }
    AsyncFunction("anchorWindow") Coroutine { id: String, generation: String, sequence: String, target: String ->
      withWindow(id) { it.anchor(generation, sequence.toULong(), target) }
    }
    AsyncFunction("jumpToMessage") Coroutine { id: String, generation: String, sequence: String, target: String ->
      withWindow(id) { window ->
        (window as? ConversationWindow ?: throw problem("InvalidWindow")).jump(generation, sequence.toULong(), target)
      }
    }
  }

  private fun ModuleDefinitionBuilder.defineGroups() {
    AsyncFunction("startDirect") Coroutine { account: String, peer: String ->
      withSession(account) { it.kit.startDirectConversation(it.account, peer) }
    }
    AsyncFunction("prewarmInvitees") Coroutine { owner: String, members: List<String> ->
      withSession(owner) { it.kit.prewarmGroupMemberKeyPackages(it.account, members); Unit }
    }
    AsyncFunction("createGroup") Coroutine { owner: String, name: String, description: String?, members: List<String>, image: String?, admins: List<String> ->
      withSession(owner) {
        val initial = image?.let { path -> InitialGroupImageFfi(groupImageInput(path), "image/jpeg", null, null, null) }
        val options = CreateGroupOptionsFfi(description, initial, 0uL, admins)
        val result = it.kit.createGroupWithOptionsDetailed(it.account, name, members, options)
        mapOf("groupId" to result.created?.groupIdHex,
          "createdAt" to result.created?.chatListRow?.conversationCreatedAt?.toDouble(), "members" to result.memberOutcomes.map { member ->
          mapOf("account" to member.accountIdHex, "status" to member.status.name.lowercase(), "devices" to member.selectedDeviceCount.toInt())
        })
      }
    }
    AsyncFunction("respondToInvitation") Coroutine { owner: String, group: String, accept: Boolean ->
      withSession(owner) {
        if (accept) it.kit.acceptGroupInvite(it.account, group)
        else it.kit.declineGroupInvite(it.account, group)
        Unit
      }
    }
    AsyncFunction("pendingExternalTreeInvites") Coroutine { owner: String ->
      withSession(owner) { active ->
        active.kit.pendingExternalTreeInvites(active.account).map { invite ->
          mapOf(
            "deliveryId" to invite.deliveryIdHex,
            "transportSender" to invite.transportSenderHex,
            "unverifiedGroupId" to invite.unverifiedGroupIdHex,
            "unverifiedGroupName" to invite.unverifiedGroupName,
            "unverifiedGroupDescription" to invite.unverifiedGroupDescription,
            "externalHosts" to invite.externalHosts.map { host -> mapOf("ascii" to host.ascii, "unicode" to host.unicode) },
            "blobSize" to invite.blobSize.toDouble(),
            "receivedAt" to invite.receivedAt.toDouble(),
            "availableUntil" to invite.availableUntil.toDouble(),
          )
        }
      }
    }
    AsyncFunction("acceptExternalTreeInvite") Coroutine { owner: String, deliveryId: String ->
      withSession(owner) { active ->
        when (val outcome = active.kit.acceptExternalTreeInvite(active.account, deliveryId)) {
          is ExternalTreeInviteAcceptOutcomeFfi.Joined -> mapOf("kind" to "joined", "groupId" to outcome.groupIdHex)
          is ExternalTreeInviteAcceptOutcomeFfi.RejoinOfferCreated -> mapOf("kind" to "rejoinOfferCreated", "groupId" to outcome.groupIdHex)
          ExternalTreeInviteAcceptOutcomeFfi.AlreadyProcessed -> mapOf("kind" to "alreadyProcessed")
        }
      }
    }
    AsyncFunction("declineExternalTreeInvite") Coroutine { owner: String, deliveryId: String ->
      withSession(owner) { active -> active.kit.declineExternalTreeInvite(active.account, deliveryId) }
    }
    AsyncFunction("groupDiagnostics") Coroutine { owner: String, group: String ->
      withSession(owner) { groupDiagnostics(it.kit, it.account, group) }
    }
    AsyncFunction("dismissReinitSuccessorNotice") Coroutine { owner: String, group: String ->
      withSession(owner) {
        val record = it.kit.groupDetails(it.account, group).group
        if (record.groupIdHex != group || record.successorStatus != ReInitSuccessorStatusFfi.NOT_RECEIVED)
          throw problem("GroupStateChanged")
        it.kit.dismissReinitSuccessorNotice(it.account, group)
      }
    }
    AsyncFunction("groupAccess") Coroutine { owner: String, group: String, includeMembers: Boolean ->
      withSession<Document>(owner) {
        val details = it.kit.groupDetails(it.account, group)
        val row = if (includeMembers) it.kit.chatListRow(it.account, group) else null
        mapOf(
          "id" to details.group.groupIdHex,
          "membership" to details.group.selfMembership.name.lowercase(),
          "pendingInvitation" to details.group.pendingConfirmation,
          "pendingLeave" to details.group.leaveRequestPending,
          "unrecoverable" to details.mlsState.unrecoverable,
          "disbanding" to details.mlsState.disbanding,
          "lifecycle" to details.mlsState.lifecycleState.name.lowercase(),
          "encryptionStatus" to details.mlsState.encryptionStatus.name.lowercase(),
          "reinitialized" to details.group.reinitialized,
          "successorStatus" to details.group.successorStatus?.name?.lowercase(),
          "kind" to row?.conversationKind?.name?.lowercase(),
          "members" to if (includeMembers) details.members.map { member -> member.memberIdHex } else emptyList(),
        )
      }
    }
    AsyncFunction("groupInvitation") Coroutine { owner: String, group: String, preview: Boolean ->
      withSession<Document>(owner) {
        val details = it.kit.groupDetails(it.account, group)
        mapOf(
          "inviter" to details.group.welcomerAccountIdHex.takeIf { _ -> details.group.pendingConfirmation },
          "name" to details.group.name,
          "memberCount" to details.members.size,
          "members" to if (preview) details.members.asSequence().filterNot { member -> member.isSelf }.take(16).map { member ->
            mapOf("id" to member.memberIdHex, "npub" to member.npub, "name" to member.displayName)
          }.toList() else emptyList(),
        )
      }
    }
    AsyncFunction("groupMemberIds") Coroutine { owner: String, groups: List<String> ->
      withSession(owner) { it.kit.groupMemberIdsPage(it.account, groups).associate { row -> row.groupIdHex to row.memberIdsHex } }
    }
    AsyncFunction("updateGroup") Coroutine { owner: String, group: String, name: String?, description: String? ->
      withSession(owner) { it.kit.updateGroupProfile(it.account, group, name, description).acceptDisposition.name.lowercase() }
    }
    AsyncFunction("updateGroupImage") Coroutine { owner: String, group: String, path: String? ->
      withSession(owner) {
        val result = if (path == null) it.kit.clearGroupImage(it.account, group)
        else it.kit.updateGroupImage(it.account, group, groupImageInput(path), "image/jpeg")
        result.acceptDisposition.name.lowercase()
      }
    }
    AsyncFunction("updateGroupMedia") Coroutine { owner: String, group: String, origins: List<String> ->
      withSession(owner) {
        it.kit.replaceEncryptedMediaBlobEndpoints(it.account, group, origins.map { origin -> AppBlobEndpointFfi("blossom", origin) })
          .acceptDisposition.name.lowercase()
      }
    }
    AsyncFunction("viewGroupImage") Coroutine { owner: String, group: String, hash: String ->
      withSession(owner) {
        val details = it.kit.groupDetails(it.account, group).group
        if (details.pendingConfirmation || details.selfMembership != SelfMembershipFfi.MEMBER ||
          details.imageHashHex != hash) throw problem("MediaUnavailable")
        val bytes = it.kit.downloadGroupBlossomImage(it.account, group)
        val current = it.kit.groupDetails(it.account, group).group
        if (bytes.isEmpty() || bytes.size > MAX_GROUP_IMAGE || current.pendingConfirmation ||
          current.selfMembership != SelfMembershipFfi.MEMBER || current.imageHashHex != hash)
          throw problem("MediaUnavailable")
        val bounds = BitmapFactory.Options().apply { inJustDecodeBounds = true }
        BitmapFactory.decodeByteArray(bytes, 0, bytes.size, bounds)
        val mime = bounds.outMimeType?.takeIf { it in setOf("image/jpeg", "image/png", "image/webp", "image/gif") }
          ?: throw problem("InvalidMedia")
        if (bounds.outWidth !in 1..4096 || bounds.outHeight !in 1..4096) throw problem("InvalidMedia")
        val encoded = android.util.Base64.encodeToString(bytes, android.util.Base64.NO_WRAP)
        "data:$mime;base64,$encoded"
      }
    }
    AsyncFunction("invitationReport") Coroutine { key: String, group: String ->
      withSession(key) { invitationReport(it.kit, key, group) }
    }
    AsyncFunction("dismissExpiredInvitation") Coroutine { key: String, id: String ->
      withSession(key) { it.kit.dismissExpiredInvitation(key, id) }
    }
    AsyncFunction("inviteMembers") Coroutine { key: String, group: String, members: List<String>, admins: List<String> ->
      withSession(key) { session ->
        val result = session.kit.inviteMembersWithPlan(key, group, members, admins)
        mapOf(
          "planned" to (result.plan != null),
          "disposition" to result.invite.summary?.acceptDisposition?.name?.lowercase(),
          "members" to result.invite.memberOutcomes.map {
            mapOf("account" to it.accountIdHex, "status" to it.status.name.lowercase(), "devices" to it.selectedDeviceCount.toLong())
          },
        )
      }
    }
    AsyncFunction("changeMember") Coroutine { owner: String, group: String, member: String, action: String ->
      withSession(owner) {
        val result = when (action) {
          "remove" -> it.kit.removeMembers(it.account, group, listOf(member))
          "promote" -> it.kit.promoteAdmin(it.account, group, member)
          "demote" -> it.kit.demoteAdmin(it.account, group, member)
          "stepDown" -> it.kit.selfDemoteAdmin(it.account, group)
          else -> throw problem("InvalidGroupAction")
        }
        result.acceptDisposition.name.lowercase()
      }
    }
    AsyncFunction("changeMembership") Coroutine { owner: String, group: String, action: String ->
      withSession(owner) {
        when (action) {
          "leave" -> it.kit.leaveGroup(it.account, group).acceptDisposition.name.lowercase()
          "cancelLeave" -> { it.kit.cancelLeave(it.account, group); null }
          "deleteLocal" -> { it.kit.deleteGroupLocal(it.account, group); null }
          "disband" -> { it.kit.disbandGroup(it.account, group); null }
          "enableDisbanding" -> it.kit.enableGroupDisbanding(it.account, group).summary.acceptDisposition.name.lowercase()
          else -> throw problem("InvalidGroupAction")
        }
      }
    }
    AsyncFunction("respondToRejoin") Coroutine { owner: String, welcome: String, token: String? ->
      withSession(owner) {
        if (token == null) it.kit.declineGroupRejoin(it.account, welcome)
        else it.kit.confirmGroupRejoin(it.account, welcome, token)
        Unit
      }
    }
  }

  private fun ModuleDefinitionBuilder.defineMediaInspection() {
    AsyncFunction("audioMetadata") Coroutine { path: String ->
      protocol {
        val context = appContext.reactContext ?: throw problem("ContextUnavailable")
        val base = File(context.applicationInfo.dataDir).canonicalFile
        val file = File(path).canonicalFile
        if (!file.toPath().startsWith(base.toPath()) || !file.isFile) throw problem("InvalidMediaPath")
        MediaMetadataRetriever().use { reader ->
          reader.setDataSource(file.path)
          val data = mutableMapOf<String, Any>()
          val keys = mapOf(
            "title" to MediaMetadataRetriever.METADATA_KEY_TITLE,
            "artist" to MediaMetadataRetriever.METADATA_KEY_ARTIST,
            "album" to MediaMetadataRetriever.METADATA_KEY_ALBUM
          )
          for ((key, field) in keys) {
            reader.extractMetadata(field)?.trim()?.take(500)?.takeIf { it.isNotEmpty() }?.let { data[key] = it }
          }
          reader.extractMetadata(MediaMetadataRetriever.METADATA_KEY_DURATION)
            ?.toDoubleOrNull()?.takeIf { it.isFinite() && it > 0 }?.let { data["duration"] = it / 1000 }
          reader.embeddedPicture?.takeIf { it.size <= 512 * 1024 }?.let { picture ->
            val options = BitmapFactory.Options().apply { inJustDecodeBounds = true }
            BitmapFactory.decodeByteArray(picture, 0, picture.size, options)
            val mime = options.outMimeType
            if (mime in setOf("image/jpeg", "image/png", "image/webp") &&
              options.outWidth in 1..2048 && options.outHeight in 1..2048
            ) {
              data["artworkUrl"] = "data:$mime;base64," + android.util.Base64.encodeToString(picture, android.util.Base64.NO_WRAP)
            }
          }
          data
        }
      }
    }
    AsyncFunction("inspectMediaFile") Coroutine { path: String, image: Boolean, poster: Boolean ->
      protocol {
        val context = appContext.reactContext ?: throw problem("ContextUnavailable")
        val base = File(context.applicationInfo.dataDir).canonicalFile
        val file = File(path).canonicalFile
        if (!file.toPath().startsWith(base.toPath()) || !file.isFile) throw problem("InvalidMediaPath")
        if (image) {
          val options = BitmapFactory.Options().apply { inJustDecodeBounds = true }
          BitmapFactory.decodeFile(file.path, options)
          val rotates = runCatching {
            ExifInterface(file.path).getAttributeInt(ExifInterface.TAG_ORIENTATION, 1) in 5..8
          }.getOrDefault(false)
          return@protocol mapOf("dimensions" to if (rotates) dimensions(options.outHeight, options.outWidth)
            else dimensions(options.outWidth, options.outHeight))
        }
        val metadata = MediaMetadataRetriever().use { reader ->
          reader.setDataSource(file.path)
          val width = reader.extractMetadata(MediaMetadataRetriever.METADATA_KEY_VIDEO_WIDTH)?.toIntOrNull() ?: 0
          val height = reader.extractMetadata(MediaMetadataRetriever.METADATA_KEY_VIDEO_HEIGHT)?.toIntOrNull() ?: 0
          val rotate = reader.extractMetadata(MediaMetadataRetriever.METADATA_KEY_VIDEO_ROTATION) in setOf("90", "270")
          val duration = reader.extractMetadata(MediaMetadataRetriever.METADATA_KEY_DURATION)?.toLongOrNull()?.takeIf { it > 0 }
          mapOf("dimensions" to if (rotate) dimensions(height, width) else dimensions(width, height),
            "duration" to duration?.div(1000.0))
        }
        if (!poster) return@protocol metadata
        val thumbnail = runCatching { ThumbnailUtils.createVideoThumbnail(file, Size(144, 144), null) }.getOrNull()
          ?: return@protocol metadata
        try {
          val output = File.createTempFile("marmot-poster-", ".jpg", context.cacheDir)
          try {
            output.outputStream().use { if (!thumbnail.compress(Bitmap.CompressFormat.JPEG, 75, it)) throw problem("MediaUnavailable") }
            metadata + ("path" to output.canonicalPath)
          } catch (error: Exception) {
            output.delete()
            throw error
          }
        } finally { thumbnail.recycle() }
      }
    }
  }

  private fun ModuleDefinitionBuilder.defineAttachments() {
    AsyncFunction("retainedAttachment") Coroutine { owner: String, group: String, id: String, source: String, index: Int ->
      withSession(owner) { active ->
        val target = AttachmentLocalTargetFfi(id, source, index.toUInt())
        active.kit.attachmentLocalAssets(active.account, group, listOf(target))
          .firstOrNull()?.retainedDocument()
      }
    }
    AsyncFunction("attachmentTransferState") Coroutine { owner: String, group: String, id: String, source: String, index: Int ->
      withSession(owner) { active ->
        val target = AttachmentLocalTargetFfi(id, source, index.toUInt())
        active.kit.attachmentTransferSnapshot(active.account, group, listOf(target)).items.firstOrNull()?.state?.name?.lowercase()
      }
    }
    AsyncFunction("controlAttachment") Coroutine { owner: String, group: String, id: String, source: String, index: Int, action: String ->
      withSession(owner) { active ->
        val target = AttachmentLocalTargetFfi(id, source, index.toUInt())
        val item = active.kit.attachmentTransferSnapshot(active.account, group, listOf(target)).items.firstOrNull()
        val control = if (action == "remove") AttachmentControlFfi.REMOVE else AttachmentControlFfi.CANCEL
        item?.reference?.let { active.kit.controlAttachment(active.account, it, control) } ?: false
      }
    }
    Function("registerAttachmentTransfer") { transfer: String ->
      val admission = AtomicBoolean()
      attachmentAdmissions[transfer] = admission
      if (!downloadsForeground) admission.set(true)
    }
    AsyncFunction("interruptAttachmentTransfer") Coroutine { transfer: String ->
      val admission = attachmentAdmissions[transfer] ?: return@Coroutine
      admission.set(true)
      attachmentControls[transfer]?.cancel()
    }
    AsyncFunction("downloadAttachment") Coroutine { owner: String, group: String, id: String, source: String, index: Int, transfer: String ->
      val admission = attachmentAdmissions[transfer] ?: throw problem("MediaUnavailable")
      try {
        withSession(owner) { active ->
          if (admission.get()) return@withSession "cancelled"
          val target = AttachmentLocalTargetFfi(id, source, index.toUInt())
          val before = active.kit.attachmentTransferSnapshot(active.account, group, listOf(target)).items.firstOrNull()
          val reference = when (before?.state) {
            AttachmentTransferStateFfi.READY -> return@withSession "ready"
            AttachmentTransferStateFfi.REMOVED, AttachmentTransferStateFfi.CLEANED_BY_SETTING,
            AttachmentTransferStateFfi.PREVIOUSLY_ACQUIRED_UNAVAILABLE, AttachmentTransferStateFfi.COMPLETED_UNRETAINED ->
              active.kit.downloadAttachmentAgain(active.account, group, target)
            AttachmentTransferStateFfi.FAILED, AttachmentTransferStateFfi.RETRY_EXHAUSTED,
            AttachmentTransferStateFfi.CANCELLED, AttachmentTransferStateFfi.STORAGE_BLOCKED,
            AttachmentTransferStateFfi.PAUSED -> before.reference?.takeIf {
              active.kit.controlAttachment(active.account, it, AttachmentControlFfi.RETRY)
            }
            AttachmentTransferStateFfi.QUEUED, AttachmentTransferStateFfi.DOWNLOADING, AttachmentTransferStateFfi.VERIFYING_CIPHERTEXT,
            AttachmentTransferStateFfi.DECRYPTING, AttachmentTransferStateFfi.VERIFYING_PLAINTEXT,
            AttachmentTransferStateFfi.RETRY_SCHEDULED -> before.reference
            else -> active.kit.requestExplicitAttachment(active.account, group, target)
          } ?: return@withSession before?.state?.name?.lowercase() ?: "unavailable"
          if (admission.get()) {
            active.kit.controlAttachment(active.account, reference, AttachmentControlFfi.CANCEL)
            return@withSession "cancelled"
          }
          val control = AttachmentTransferControl(active.kit, active.account, reference)
          attachmentControls[transfer] = control
          if (admission.get()) {
            control.cancel()
            return@withSession "cancelled"
          }
          active.kit.subscribeAttachmentTransfers(active.account, group, listOf(target)).use { updates ->
            var lastProgress = before?.takeIf { it.reference == reference }?.let { it.state.name.lowercase() to it.received }
            while (true) {
              val snapshot = updates.next()
              val item = snapshot?.items?.firstOrNull()
              if (item == null) {
                return@withSession if (admission.get()) "cancelled" else "interrupted"
              }
              if (item.reference != reference) return@withSession "unavailable"
              val state = item.state.name.lowercase()
              val progress = state to item.received
              if (progress != lastProgress) {
                lastProgress = progress
                sendEvent("attachmentProgress", mapOf("transfer" to transfer, "received" to item.received.toDouble(), "total" to item.total?.toDouble(), "state" to state))
              }
              when (item.state) {
                AttachmentTransferStateFfi.READY, AttachmentTransferStateFfi.FAILED, AttachmentTransferStateFfi.UNAVAILABLE,
                AttachmentTransferStateFfi.POLICY_BLOCKED, AttachmentTransferStateFfi.REMOVED,
                AttachmentTransferStateFfi.PREVIOUSLY_ACQUIRED_UNAVAILABLE, AttachmentTransferStateFfi.RETRY_EXHAUSTED,
                AttachmentTransferStateFfi.CANCELLED, AttachmentTransferStateFfi.STORAGE_BLOCKED, AttachmentTransferStateFfi.PAUSED,
                AttachmentTransferStateFfi.CLEANED_BY_SETTING, AttachmentTransferStateFfi.COMPLETED_UNRETAINED ->
                  return@withSession state
                else -> Unit
              }
            }
            @Suppress("UNREACHABLE_CODE")
            "interrupted"
          }
        }
      } finally {
        attachmentControls.remove(transfer)
        attachmentAdmissions.remove(transfer)
      }
    }
    AsyncFunction("openAttachment") Coroutine { owner: String, group: String, id: String, source: String, index: Int ->
      withSession(owner) {
        MediaFileTransferControlFfi().use { control ->
          it.kit.openAttachmentHandoff(it.account, group, AttachmentLocalTargetFfi(id, source, index.toUInt()), control)?.let { file ->
            val registered = try {
              lifecycle.withLock {
                if (closingAccount || session !== it || it.closing) false else {
                  requireEligibleAccount(it.kit, it.account)
                  AttachmentHandoffProvider.register(it.account, it.generation, file.lease, file.path,
                    file.verification.fileName)
                }
              }
            } catch (error: Throwable) {
              runCatching { it.kit.releaseAttachmentHandoff(file.lease) }
              throw error
            }
            if (!registered) {
              runCatching { it.kit.releaseAttachmentHandoff(file.lease) }
              throw problem("AccountClosed")
            }
            mapOf("lease" to file.lease, "path" to file.path, "verification" to file.verification.document())
          }
        }
      }
    }
    AsyncFunction("releaseAttachment") Coroutine { owner: String, lease: String ->
      AttachmentHandoffProvider.release(lease)
      withSession(owner) { it.kit.releaseAttachmentHandoff(lease) }
    }
    AsyncFunction("handoffAttachment") Coroutine { lease: String, share: Boolean, excludeBoop: Boolean ->
      // The handoff provider checks the opaque lease against both account and generation.
      val result = withSession(null) { active ->
        withContext(Dispatchers.Main.immediate) {
          if (attachmentHandoff != null) throw problem("TransferInProgress")
          if (!downloadsForeground) throw problem("MediaUnavailable")
          val activity = appContext.currentActivity ?: throw problem("ContextUnavailable")
          val (uri, mime) = AttachmentHandoffProvider.uri(activity, active.account, active.generation, lease)
            ?: throw problem("MediaUnavailable")
          val result = CompletableDeferred<Unit>()
          fun launch(intent: Intent) {
            intent.clipData = ClipData.newRawUri(null, uri)
            intent.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
            val target = if (share || excludeBoop || intent.action == Intent.ACTION_SEND) {
              Intent.createChooser(intent, null).apply {
                if (excludeBoop) putExtra(Intent.EXTRA_EXCLUDE_COMPONENTS, arrayOf(activity.componentName))
              }
            } else intent
            activity.startActivityForResult(target, ATTACHMENT_HANDOFF_REQUEST)
          }
          fun shareFile() = launch(Intent(Intent.ACTION_SEND).setType(mime).putExtra(Intent.EXTRA_STREAM, uri))
          attachmentHandoff = result
          try {
            if (share) shareFile()
            else try {
              launch(Intent(Intent.ACTION_VIEW).setDataAndType(uri, mime))
            } catch (_: ActivityNotFoundException) {
              shareFile()
            }
          } catch (error: Throwable) {
            attachmentHandoff = null
            throw error
          }
          result
        }
      }
      result.await()
    }
    OnActivityResult { _, payload ->
      if (payload.requestCode == ATTACHMENT_HANDOFF_REQUEST) {
        val result = attachmentHandoff
        attachmentHandoff = null
        result?.complete(Unit)
      }
    }
    AsyncFunction("storageUsage") Coroutine { owner: String ->
      withSession(owner) {
        val usage = it.kit.attachmentStorageUsage(it.account)
        (usage.mediaBytes + usage.legacyBytes).toDouble()
      }
    }
    AsyncFunction("clearDownloads") Coroutine { owner: String ->
      withSession(owner) { it.kit.removeAttachmentsOlderThan(it.account, (System.currentTimeMillis() / 1_000 + 1).toULong(), null); Unit }
    }
    AsyncFunction("recentVoiceNotes") Coroutine { sender: String, since: Double, onlyOutgoing: Boolean, token: String? ->
      withSession(sender) { active ->
        val scope = "voice:$sender:${since.toLong()}:$onlyOutgoing"
        val cursor = token?.let {
          val saved = accountAttachmentHistoryCursors.remove(it) ?: throw problem("AttachmentHistoryCursorMismatch")
          if (saved.scope != scope) {
            saved.cursor.destroy()
            throw problem("AttachmentHistoryCursorMismatch")
          }
          saved.cursor
        }
        if (token != null && cursor == null) throw problem("AttachmentHistoryCursorMismatch")
        if (token == null) accountAttachmentHistoryCursors.entries.filter { it.value.scope.startsWith("voice:$sender:") }.forEach {
          if (accountAttachmentHistoryCursors.remove(it.key, it.value)) it.value.cursor.destroy()
        }
        val query = AccountAttachmentQueryFfi(emptyList(), if (onlyOutgoing) listOf(sender) else emptyList(), since.toULong(), null)
        val read = cursor.use {
          active.kit.accountAttachmentHistoryPage(active.account, query, 24u, it)
        }.let {
          if (it == AccountAttachmentPageReadFfi.RestartRequired)
            active.kit.accountAttachmentHistoryPage(active.account, query, 24u, null)
          else it
        }
        val page = (read as? AccountAttachmentPageReadFfi.Page)?.page
          ?: throw problem("AttachmentHistoryUnavailable")
        page.use {
          val notes = mutableListOf<Map<String, Any?>>()
          val metadataById = mutableMapOf<Pair<String, String>, TimelineMessageRecordFfi>()
          for ((key, entries) in page.entries.filter { it.entry.category == AttachmentCategoryFfi.AUDIO }
            .groupBy { it.groupIdHex to it.entry.timelineAt }) {
            val (group, at) = key
            val metadata = active.kit.timelineRowsAt(active.account, group, at, entries.map { it.entry.messageIdHex }.toSet(), 3u)
            for ((id, row) in metadata) metadataById[group to id] = row
          }
          for (item in page.entries) {
            val entry = item.entry
            if (entry.category != AttachmentCategoryFfi.AUDIO) continue
            val accepted = entry.attachment as? MediaAttachmentOutcomeFfi.Accepted ?: continue
            val reference = accepted.reference
            if (reference.version != EncryptedMediaVersionFfi.V2 || !reference.mediaType.startsWith("audio/")) continue
            val row = metadataById[item.groupIdHex to entry.messageIdHex]?.takeIf {
              !it.deleted && it.invalidationStatus == null && it.sourceMessageIdHex == entry.sourceMessageIdHex
            } ?: continue
            val source = entry.sourceMessageIdHex
            val index = accepted.attachmentIndex
            val tag = row.tags.singleOrNull { tag -> tag.values.size == 6 && tag.values[0] == "boop-media" &&
              tag.values[1] == index.toString() && tag.values[5] == "voice" }?.values ?: continue
            notes.add(mapOf("target" to listOf(item.groupIdHex, row.messageIdHex, source, index.toInt()),
              "hash" to reference.plaintextSha256, "sender" to row.sender, "incoming" to (row.sender != sender),
              "duration" to mediaDuration(tag[3]), "expiresAt" to row.retentionExpiresAt?.toDouble()?.times(1000),
              "sentAt" to row.timelineAt.toDouble()))
          }
          val next = page.nextCursor?.let { continuation ->
            UUID.randomUUID().toString().also { id ->
              accountAttachmentHistoryCursors[id] = HistoryCursor(scope, continuation)
              page.nextCursor = null
            }
          }
          mapOf("rows" to notes, "next" to next)
        }
      }
    }
  }

  private fun ModuleDefinitionBuilder.defineMessages() {
    AsyncFunction("editMessage") Coroutine { owner: String, group: String, id: String, content: String ->
      withSession(owner) { it.kit.editMessage(it.account, group, id, content); Unit }
    }
    AsyncFunction("editLocalMessageWithClientToken") Coroutine { owner: String, group: String, originalToken: String, content: String, editToken: String ->
      withSession(owner) { it.kit.editLocalMessageWithClientToken(it.account, group, originalToken, content, editToken).messageIdHex }
    }
    AsyncFunction("searchConversation") Coroutine { owner: String, group: String, text: String, before: Double?, id: String? ->
      withSession(owner) {
        val query = TimelineMessageQueryFfi(group, text, null, null, null,
          attachmentType = 0u, cursorGroupId = null, before = before?.toULong(),
          beforeMessageId = id, after = null, afterMessageId = null, limit = 40u)
        conversationSearchPage(it.kit.timelineMessages(it.account, query))
      }
    }
    AsyncFunction("releaseAttachmentHistoryCursor") Coroutine { token: String ->
      accountAttachmentHistoryCursors.remove(token)?.cursor?.destroy()
      Unit
    }
    AsyncFunction("editHistory") Coroutine { owner: String, group: String, message: String, before: Double?, id: String? ->
      withSession(owner) {
        val page = it.kit.messageEditHistory(it.account, group, message, before?.toULong(), id, 25u)
        mapOf("more" to page.hasMoreBefore, "versions" to page.versions.map { row ->
          mapOf("id" to row.messageIdHex, "text" to row.plaintext, "at" to row.editedAt.toDouble())
        })
      }
    }
    AsyncFunction("discardFailedSend") Coroutine { owner: String, group: String, id: String ->
      withSession(owner) {
        it.kit.discardFailedSend(it.account, group, id).outcome.name.lowercase()
      }
    }
    AsyncFunction("deleteMessage") Coroutine { owner: String, group: String, id: String ->
      withSession(owner) { it.kit.deleteMessage(it.account, group, id); Unit }
    }
    AsyncFunction("reportMessage") Coroutine { owner: String, group: String, id: String, spam: Boolean ->
      withSession(owner) {
        val reason = if (spam) ReportReasonFfi.SPAM else ReportReasonFfi.OTHER
        it.kit.reportMessage(it.account, group, id, reason, "")
        Unit
      }
    }
    AsyncFunction("reactToMessage") Coroutine { owner: String, group: String, id: String, emoji: String, remove: Boolean ->
      withSession(owner) {
        if (remove) it.kit.unreactFromMessageMatching(it.account, group, id, emoji)
        else it.kit.reactToMessage(it.account, group, id, emoji)
        Unit
      }
    }
    AsyncFunction("markRead") Coroutine { owner: String, group: String, id: String ->
      withSession(owner) { it.kit.markTimelineMessageRead(it.account, group, id); Unit }
    }
    AsyncFunction("setArchived") Coroutine { owner: String, group: String, archived: Boolean ->
      withSession(owner) { it.kit.setGroupArchived(it.account, group, archived); Unit }
    }
    AsyncFunction("setPinned") Coroutine { owner: String, groups: List<String>, pinned: Boolean ->
      withSession(owner) { active ->
        chatPins.withLock {
          for (group in groups.asReversed()) active.kit.setChatPinned(active.account, group, pinned)
        }
      }
    }
    AsyncFunction("reorderPinnedChats") Coroutine { owner: String, visibleOrder: List<String> ->
      withSession(owner) { active ->
        chatPins.withLock {
          reorderPinnedChats(active.kit, active.account, visibleOrder)
        }
      }
    }
    AsyncFunction("setChatMuted") Coroutine { owner: String, group: String, until: Long? ->
      withSession(owner) {
        it.kit.setChatMuted(it.account, group, until); Unit
      }
    }
    AsyncFunction("setChatNotificationMode") Coroutine { owner: String, group: String, mode: String ->
      withSession(owner) { active ->
        val nativeMode = when (mode) {
          "all" -> ChatNotificationModeFfi.ALL
          "mentions" -> ChatNotificationModeFfi.DIRECT_MENTIONS_ONLY
          else -> throw problem("InvalidNotificationMode")
        }
        active.kit.setChatNotificationMode(active.account, group, nativeMode)
        Unit
      }
    }
    AsyncFunction("clearChatMuted") Coroutine { owner: String, group: String ->
      withSession(owner) { it.kit.clearChatMuted(it.account, group); Unit }
    }
  }

  private fun ModuleDefinitionBuilder.defineModeration() {
    AsyncFunction("watchBlockedUsers") Coroutine { owner: String, id: String ->
      withObservation(owner, id) { kit ->
        kit.subscribeBlockedUsers(owner).use { stream ->
          fun emit(snapshot: BlockListSnapshotFfi) {
            sendEvent("blockedUsers", mapOf("id" to id, "rows" to snapshot.document()))
          }
          currentCoroutineContext().ensureActive()
          emit(stream.snapshot() ?: throw problem("BlockListUnavailable"))
          while (true) {
            val snapshot = stream.next() ?: break
            currentCoroutineContext().ensureActive()
            emit(snapshot)
          }
        }
      }
    }
    AsyncFunction("setBlocked") Coroutine { owner: String, key: String, blocked: Boolean ->
      withDirectory(owner) { kit ->
        if (blocked) kit.blockUser(owner, key) else kit.unblockUser(owner, key)
        kit.subscribeBlockedUsers(owner).use { stream ->
          (stream.snapshot() ?: throw problem("BlockListUnavailable")).document()
        }
      }
    }
  }

  private fun ModuleDefinitionBuilder.defineConversationActions() {
    AsyncFunction("retryConversation") Coroutine { owner: String, group: String ->
      withSession(owner) { it.kit.retryGroupConvergence(it.account, group); Unit }
    }
    AsyncFunction("vote") Coroutine { owner: String, group: String, message: String, selected: List<String> ->
      withSession(owner) {
        if (selected.isEmpty()) it.kit.withdrawPollVote(owner, group, message)
        else it.kit.castPollVote(owner, group, message, selected)
        Unit
      }
    }
  }

  private fun ModuleDefinitionBuilder.defineOutgoingCommands() {
    AsyncFunction("queuedSendStatus") Coroutine { account: String, group: String, token: String ->
      withSession(account) { active ->
        when (val status = active.kit.localSendStatus(active.account, group, token)) {
          null -> mapOf("state" to "absent")
          is LocalSendStatusFfi.Queued -> mapOf("state" to "admitted", "id" to status.messageIdHex)
          is LocalSendStatusFfi.EngineOwned -> mapOf("state" to "owned", "id" to status.messageIdHex)
          is LocalSendStatusFfi.Completed -> mapOf("state" to "completed")
          LocalSendStatusFfi.Rejected -> mapOf("state" to "rejected")
          LocalSendStatusFfi.RefusedNewMembers -> mapOf("state" to "refused")
        }
      }
    }
    AsyncFunction("sendQueuedText") Coroutine { account: String, group: String, text: String, token: String, reply: String?, tags: List<List<String>> ->
      withSession(account) { active ->
        val receipt = if (reply == null) active.kit.submitTaggedText(active.account, group, text, tags, token)
          else active.kit.submitTaggedReply(active.account, group, reply, text, tags, token)
        receipt.messageIdHex
      }
    }
    AsyncFunction("sendQueuedSpecial") Coroutine { account: String, group: String, kind: Int, body: String, tags: List<List<String>>, recipients: List<String>, token: String ->
      withSession(account) { active ->
        if (kind != 24881 && kind != 24883) throw problem("InvalidApplicationEvent")
        if (account !in recipients) throw problem("InvalidApplicationEvent")
        active.kit.sendCustomEventToMembersWithClientToken(
          account, group, kind.toULong(), tags, body, recipients, token
        ).messageIdHex
      }
    }
    AsyncFunction("stageOutgoingFile") Coroutine { account: String, source: String, destination: String, keyHex: String, transfer: String ->
      withSession(account) { active ->
        val context = appContext.reactContext ?: throw problem("ContextUnavailable")
        val base = File(context.applicationInfo.dataDir).canonicalFile.toPath()
        val sourceFile = File(source).canonicalFile
        val destinationFile = File(destination)
        val destinationParent = destinationFile.parentFile?.canonicalFile ?: throw problem("InvalidMediaPath")
        val target = File(destinationParent, destinationFile.name)
        requireOutgoingStagePath(active.account, target, context.filesDir)
        val targetExists = Files.exists(target.toPath(), LinkOption.NOFOLLOW_LINKS)
        if ((targetExists && (!target.isFile || Files.isSymbolicLink(target.toPath()))) ||
          (!targetExists && (!sourceFile.toPath().startsWith(base) || !sourceFile.isFile)) ||
          !destinationParent.toPath().startsWith(base)) throw problem("InvalidMediaPath")
        withUploadControl(active, transfer) { control ->
          sendEvent("attachmentProgress", mapOf("transfer" to transfer, "received" to 0.0, "state" to "preparing"))
          active.kit.stageOutgoingFile(active.account, sourceFile.path, target.path, keyHex, control).toDouble()
        }
      }
    }
    AsyncFunction("sendQueuedMedia") Coroutine { account: String, group: String, files: List<Map<String, String>>, caption: String?, token: String, servers: List<String>, mirror: Boolean, tags: List<List<String>> ->
      withSession(account) { active ->
        if (active.kit.groupDetails(active.account, group).group.encryptedMedia.version != EncryptedMediaVersionFfi.V2)
          throw problem("MediaNotConfigured")
        val inputs = sealedUploadInputs(active.account, files)
        val metadata = inputs.mapIndexed { index, input ->
          val file = files[index]
          mediaMetadata(index, input.expectedSize ?: throw problem("InvalidMediaPath"),
            mediaDuration(file["duration"]), mediaWaveform(file["waveform"]),
            mediaPresentation(file["presentation"], input.mediaType))
        }
        val keys = inputs.indices.associate { inputs[it].sourcePath to files[it].getValue("keyHex") }
        if (keys.size != inputs.size || servers.isEmpty()) throw problem("InvalidMediaPath")
        val upload = MediaFileTransferControlFfi.sealedUpload(keys, servers, mirror)
        withUploadControl(active, token, upload) { control ->
          val total = inputs.sumOf { it.expectedSize?.toLong() ?: 0L } * 3.0
          try {
            coroutineScope {
              sendEvent("attachmentProgress", mapOf("transfer" to token, "received" to 0.0,
                "total" to total, "state" to "uploading"))
              val progress = launch {
                while (isActive) {
                  sendEvent("attachmentProgress", mapOf("transfer" to token,
                    "received" to control.processedBytes().toDouble(), "total" to total, "state" to "uploading"))
                  delay(250)
                }
              }
              try {
                val request = MediaFileUploadRequestFfi(inputs, caption, true, null, metadata + tags)
                val result = active.kit.uploadMediaFilesWithClientToken(active.account, group, request, control, token)
                result.acceptance?.messageIdHex ?: throw problem("MediaSendNotAccepted")
              } finally { progress.cancelAndJoin() }
            }
          } catch (error: MarmotKitException) {
            if (control.isCancelled()) throw problem("MediaCancelled")
            if (error is MarmotKitException.Refused && error.code == "upload_endpoint_failed")
              throw problem("UploadEndpointFailed")
            throw error
          }
        }
      }
    }
    AsyncFunction("saveDraft") Coroutine { account: String, group: String, text: String, reply: String? ->
      withSession(account) { active ->
        retryDraftEdit {
          active.kit.selectedMessageDraft(active.account, group).use { selected ->
            if (text.isBlank() && selected.draft?.mediaAttachments.orEmpty().isEmpty()) {
              active.kit.clearMessageDraftIfRevision(active.account, selected.revision).destroy()
            } else {
              active.kit.saveMessageDraftInputsIfRevision(active.account, selected.revision, text, reply, emptyList()).destroy()
            }
          }
        }
      }
    }
    AsyncFunction("announceGroupCall") Coroutine { account: String, group: String, body: String ->
      withSession(account) {
        it.kit.sendCustomEvent(account, group, 24884uL, emptyList(), body)
        Unit
      }
    }
    AsyncFunction("cancelUpload") Coroutine { token: String ->
      synchronized(uploads) { uploads[token]?.also { it.cancel() } != null }
    }
    AsyncFunction("sendQueuedPoll") Coroutine { account: String, group: String, question: String, options: List<String>, multiple: Boolean, expiresAt: Double?, token: String, tags: List<List<String>> ->
      withSession(account) {
        val type = if (multiple) PollTypeFfi.MULTIPLE_CHOICE else PollTypeFfi.SINGLE_CHOICE
        it.kit.submitTaggedPoll(it.account, group, question, options, type, expiresAt?.toULong(), tags, token).messageIdHex
      }
    }
  }

  private fun backupDocument(settings: BackupSettingsFfi, restore: BackupRestoreStatusFfi): Document = mapOf(
    "enabled" to settings.enabled, "thisDeviceWrites" to settings.thisDeviceWrites,
    "phase" to restore.phase.name.lowercase(), "operation" to restore.operation,
    "imported" to restore.importedEvents.toDouble(),
    "failed" to (restore.failedArchives + restore.failedBundles).toDouble(),
    "skipped" to restore.skippedBundles.toDouble(),
  )

  private fun ModuleDefinitionBuilder.defineBackupRestore() {
    AsyncFunction("backupState") Coroutine { owner: String ->
      this@BoopMarmotModule.withSession(owner) {
        val settings = it.kit.backupSettings(it.account)
        val restore = it.kit.backupRestoreStatus(it.account)
        backupDocument(settings, restore)
      }
    }
    AsyncFunction("watchBackupRestore") Coroutine { owner: String, id: String ->
      this@BoopMarmotModule.withObservation(owner, id) { kit ->
        kit.watchBackupRestore(owner).use { stream ->
          suspend fun emit(restore: BackupRestoreStatusFfi) {
            val settings = kit.backupSettings(owner)
            this@BoopMarmotModule.sendEvent("backupRestore", mapOf("id" to id, "rows" to backupDocument(settings, restore)))
          }
          currentCoroutineContext().ensureActive()
          val initial = stream.snapshot() ?: throw problem("BackupRestoreUnavailable")
          emit(initial)
          while (true) {
            val status = stream.next() ?: break
            currentCoroutineContext().ensureActive()
            emit(status)
          }
        }
      }
    }
    AsyncFunction("beginBackup") Coroutine { owner: String ->
      this@BoopMarmotModule.withSession(owner) {
        val setup = it.kit.beginRecoveryWords(it.account)
        mapOf("words" to setup.words, "positions" to setup.confirmPositions.map(UInt::toInt))
      }
    }
    AsyncFunction("backupAction") Coroutine { owner: String, action: String, words: List<String> ->
      this@BoopMarmotModule.withSession(owner) {
        when (action) {
          "confirm" -> it.kit.confirmRecoveryWords(it.account, words)
          "cancel" -> it.kit.cancelRecoveryWords(it.account)
          "disable" -> it.kit.turnOffBackups(it.account)
          "restore" -> it.kit.beginBackupRestore(it.account, words.single())
          "cancelRestore" -> it.kit.cancelBackupRestore(it.account, words.single())
          else -> throw problem("InvalidBackupAction")
        }
        Unit
      }
    }
    AsyncFunction("backupConditions") Coroutine { owner: String, wifi: Boolean, charging: Boolean ->
      this@BoopMarmotModule.withSession(owner) { it.kit.setRuntimeBackupBackgroundConditions(wifi, charging) }
    }
    AsyncFunction("backupNow") Coroutine { owner: String ->
      this@BoopMarmotModule.withSession(owner) { it.kit.runDueBackupPass(it.account).name.lowercase() }
    }
  }

  private fun dimensions(width: Int, height: Int): String? =
    if (width > 0 && height > 0) "${width}x$height" else null

  private fun sealedUploadInputs(account: String, files: List<Map<String, String>>): List<MediaFileUploadAttachmentRequestFfi> {
    val context = appContext.reactContext ?: throw problem("ContextUnavailable")
    val base = File(context.applicationInfo.dataDir).canonicalFile.toPath()
    if (files.isEmpty() || files.size > 64) throw problem("InvalidMedia")
    return files.map { file ->
      val input = File(file.getValue("path"))
      if (Files.isSymbolicLink(input.toPath())) throw problem("InvalidMediaPath")
      val path = input.canonicalFile
      val size = file.getValue("size").toULongOrNull() ?: throw problem("InvalidMediaPath")
      val keyHex = file.getValue("keyHex")
      if (!Regex("[0-9a-fA-F]{64}").matches(keyHex) || !path.toPath().startsWith(base) || !path.isFile ||
        size == 0uL || size > maxFileMediaCiphertextBytes() - 16uL)
        throw problem("InvalidMediaPath")
      requireOutgoingStagePath(account, path, context.filesDir)
      MediaFileUploadAttachmentRequestFfi(
        path.path, size, file.getValue("name"), file.getValue("type"),
        file["dimensions"], file["thumbhash"],
      )
    }
  }

  private fun requireOutgoingStagePath(account: String, file: File, documentDirectory: File) {
    val accountHash = java.security.MessageDigest.getInstance("SHA-256")
      .digest(account.toByteArray(Charsets.UTF_8))
      .joinToString("") { (it.toInt() and 0xff).toString(16).padStart(2, '0') }
    val documentRoot = documentDirectory.canonicalFile
    val rootPath = File(documentRoot, "outgoing-media")
    if (Files.isSymbolicLink(rootPath.toPath())) throw problem("InvalidMediaPath")
    val root = rootPath.canonicalFile
    val accountPath = File(root, accountHash)
    if (root.parentFile != documentRoot || Files.isSymbolicLink(accountPath.toPath()))
      throw problem("InvalidMediaPath")
    val accountDir = accountPath.canonicalFile
    val operationPath = file.parentFile ?: throw problem("InvalidMediaPath")
    if (Files.isSymbolicLink(operationPath.toPath())) throw problem("InvalidMediaPath")
    val parent = operationPath.canonicalFile
    val operation = parent.name
    if (accountDir.parentFile != root || parent.parentFile?.canonicalFile != accountDir ||
      !Regex("[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[1-8][0-9a-fA-F]{3}-[89abAB][0-9a-fA-F]{3}-[0-9a-fA-F]{12}").matches(operation) ||
      !Regex("[0-9]+\\.stage").matches(file.name)) throw problem("InvalidMediaPath")
  }

  private suspend fun install(
    owner: Session,
    id: String,
    window: NativeWindow,
    conversationOpenId: String? = null,
  ): Document {
    try {
      val initial = window.initial() ?: throw problem("WindowClosed")
      lifecycle.withLock {
        if (session !== owner || closingAccount || owner.closing) throw problem("AccountClosed")
        requireEligibleAccount(owner.kit, owner.account)
        if (conversationOpenId != null) {
          val request = conversationOpens[conversationOpenId]
            ?: throw problem("WindowClosed")
          if (request.owner !== owner || request.cancelled || request.job?.isActive != true)
            throw CancellationException("WindowClosed")
          request.installed = true
        }
        if (id in windows || windows.size + retiringWindows >= 16) throw problem("WindowLimit")
        window.latest = initial
        windows[id] = window
        windowSessions[id] = owner
      }
      return initial
    } catch (error: Throwable) {
      withContext(NonCancellable) { window.stop() }
      throw error
    }
  }

  private suspend fun releaseWindow(id: String): Unit = withContext(NonCancellable + Dispatchers.IO) {
    val (owner, window) = lifecycle.withLock {
      val window = windows.remove(id) ?: return@withContext
      val owner = checkNotNull(windowSessions.remove(id))
      owner.activeCalls++
      retiringWindows++
      owner to window
    }
    try { window.stop() } finally {
      lifecycle.withLock {
        retiringWindows--
        releaseSessionCallLocked(owner)
      }
    }
  }

  private suspend fun shutdown(closeRuntime: Boolean = false, pauseMessaging: Boolean = false) = withContext(NonCancellable + Dispatchers.IO) {
    socialLifecycle.withLock { shutdownLocked(closeRuntime, pauseMessaging) }
  }

  private suspend fun shutdownLocked(closeRuntime: Boolean, pauseMessaging: Boolean) {
    if (closeRuntime) {
      lifecycle.withLock {
        closingAccount = true
        if (signerAccount != null) {
          signerAccount = null
          signerGeneration++
        }
      }
      val owner = synchronized(this@BoopMarmotModule) {
        socialOwnerClosing = true
        socialOwner
      }
      var socialShutdownSucceeded = owner == null
      try {
        try {
          retireSocialBridgeAccount()
        } finally {
          owner?.shutdown()
          socialShutdownSucceeded = true
        }
      } catch (error: Throwable) {
        Log.w("BoopMarmot", "Social shutdown failed", error)
      } finally {
        synchronized(this@BoopMarmotModule) {
          if (socialShutdownSucceeded && owner != null && socialOwner === owner) socialOwner = null
        }
      }
    }
    shutdownTurn.withLock {
      val work = lifecycle.withLock {
        closingAccount = true
        if (closeRuntime && signerAccount != null) {
          signerAccount = null
          signerGeneration++
        }
        directoryWork.keys.toList()
      }
      observations.values.toList().also { observations.clear() }.forEach { it.ticket.cancel() }
      work.forEach { it.cancel() }
      try {
        work.joinAll()
        if (closeRuntime || pauseMessaging) awaitSignerCalls()
        drain(pauseMessaging, closeRuntime)
      } finally {
        accountAttachmentHistoryCursors.values.forEach { it.cursor.destroy() }
        accountAttachmentHistoryCursors.clear()
        sharedMedia.close()
        lifecycle.withLock { closingAccount = false }
        if (closeRuntime) synchronized(this@BoopMarmotModule) { socialOwnerClosing = false }
      }
    }
  }

  private suspend fun drain(pauseMessaging: Boolean, closeRuntime: Boolean) {
    val closing = lifecycle.withLock {
      if (closeRuntime) signerAccount = null
      val active = session ?: run {
        if (closeRuntime) stopRuntime()
        else if (pauseMessaging) pauseRuntime()
        return@withLock null
      }
      session = null
      active.closing = true
      if (active.activeCalls == 0) active.callsDrained.complete(Unit)
      synchronized(uploads) { uploads.values.toList() }.also { controls -> controls.forEach { it.cancel() } }
      attachmentAdmissions.values.forEach { it.set(true) }
      val transferControls = attachmentControls.values.toList()
      val open = windows.toMap()
      windows.clear()
      windowSessions.clear()
      val openingJobs = conversationOpens.values.mapNotNull { request ->
        request.cancelled = true
        request.job
      }
      conversationOpens.clear()
      ClosingSessionWork(active, open, transferControls, openingJobs)
    } ?: return
    val (active, open, transferControls, openingJobs) = closing
    openingJobs.forEach { it.cancel(CancellationException("AccountClosed")) }
    transferControls.forEach { runCatching { it.cancel() } }
    try {
      for ((id, window) in open) {
        window.stop()
        sendEvent("windowClosed", mapOf("id" to id, "code" to "AccountClosed"))
      }
    } finally {
      active.callsDrained.await()
      AttachmentHandoffProvider.retire(active.account, active.generation)
      if (!closeRuntime && !pauseMessaging) active.kit.setRuntimeBackupBackgroundConditions(false, false)
      lifecycle.withLock {
        if (closeRuntime) stopRuntime()
        else if (pauseMessaging) pauseRuntime()
      }
    }
  }

  private fun requireEligibleAccount(kit: Marmot, key: String) {
    val account = kit.listAccounts().singleOrNull { it.accountIdHex == key && it.localSigning }
      ?: throw problem("AccountSignedOut")
    if (account.unlinked) throw problem("AccountUnlinked")
    if (account.signedOut) throw problem("AccountSignedOut")
  }

  private fun requireSession(): Session = (session ?: throw problem("AccountClosed")).also { active ->
    if (closingAccount || active.closing) throw problem("AccountClosed")
    requireEligibleAccount(active.kit, active.account)
  }

  private fun requireWindowAccount(id: String) {
    val active = requireSession()
    if (windowSessions[id] !== active) throw problem("WindowClosed")
  }
  private fun isDebuggable() =
    ((appContext.reactContext?.applicationInfo?.flags ?: 0) and ApplicationInfo.FLAG_DEBUGGABLE) != 0

  private suspend fun <T> withSession(expectedAccount: String?, work: suspend (Session) -> T): T = protocol {
    val active = lifecycle.withLock {
      requireSession().also {
        if (expectedAccount != null && it.account != expectedAccount) throw problem("AccountClosed")
        it.activeCalls++
      }
    }
    try { work(active) } finally { finishSessionCall(active) }
  }

  private suspend fun finishSessionCall(active: Session): Unit = withContext(NonCancellable) {
    lifecycle.withLock { releaseSessionCallLocked(active) }
  }

  private fun releaseSessionCallLocked(active: Session) {
    active.activeCalls--
    if (active.closing && active.activeCalls == 0) active.callsDrained.complete(Unit)
  }
  private inline fun retryDraftEdit(edit: () -> Unit) {
    repeat(3) { attempt ->
      try {
        edit()
        return
      } catch (error: MarmotKitException.MessageDraftRevisionConflict) {
        if (attempt == 2) throw error
      }
    }
  }

  private suspend fun <T> withUploadControl(
    active: Session, token: String, transfer: MediaFileTransferControlFfi = MediaFileTransferControlFfi(),
    work: suspend (MediaFileTransferControlFfi) -> T,
  ): T = transfer.use { control ->
    lifecycle.withLock {
      if (session !== active || active.closing) throw problem("AccountClosed")
      requireEligibleAccount(active.kit, active.account)
      synchronized(uploads) {
        if (uploads.containsKey(token)) throw problem("TransferInProgress")
        uploads[token] = control
      }
    }
    try {
      work(control)
    } finally {
      synchronized(uploads) { uploads.remove(token) }
    }
  }
  private suspend fun <T> withWindow(id: String, work: suspend (NativeWindow) -> T): T = protocol {
    val (active, window) = lifecycle.withLock {
      val current = requireSession()
      requireWindowAccount(id)
      val selected = windows[id] ?: throw problem("WindowClosed")
      current.activeCalls += 1
      current to selected
    }
    try { work(window) } finally { finishSessionCall(active) }
  }

  private data class Session(
    val account: String,
    val kit: Marmot,
    val generation: String = UUID.randomUUID().toString(),
    var activeCalls: Int = 0,
    var closing: Boolean = false,
    val callsDrained: CompletableDeferred<Unit> = CompletableDeferred(),
    val repair: java.util.concurrent.atomic.AtomicReference<RelayRepairProposalFfi?> = java.util.concurrent.atomic.AtomicReference(),
  ) {
    fun readiness() = kit.accountSetupReadiness(account).name.lowercase()
  }

  private data class ConversationOpenRequest(
    val owner: Session,
    var job: Job? = null,
    var cancelled: Boolean = false,
    var installed: Boolean = false,
  )

  private data class ClosingSessionWork(
    val session: Session,
    val windows: Map<String, NativeWindow>,
    val transferControls: List<AttachmentTransferControl>,
    val openingJobs: List<Job>,
  )

  private data class RuntimeConfiguration(
    val general: List<String>, val discovery: List<String>, val mediaOrigin: String?,
    val chatRead: List<String>? = null,
    val chatAccount: String? = null,
  )

  private fun discardImport() {
    identityImport?.second?.close()
    identityImport = null
  }

  private suspend fun stopRuntime() {
    discardImport()
    accountObservations.keys.toList().forEach(::stopAccountEventsLocked)
    val kit = marmotRuntime ?: return
    marmotRuntime = null
    runtimeConfiguration = null
    runtimeStarted = false
    try {
      withContext(NonCancellable) { kit.shutdownAndClose() }
    } finally {
      try { kit.close() } finally { runtimeOwner.unlock(this) }
    }
  }

  private suspend fun makeRuntime(configuration: RuntimeConfiguration): Marmot {
    val context = appContext.reactContext ?: throw problem("ContextUnavailable")
    runtimeOwner.lock(this)
    try {
      initializeBindings(context)
      val kit = Marmot.newWithConfiguration(
        File(context.noBackupFilesDir, "marmot-accounts").canonicalPath,
        configuration.general.distinct(),
        MarmotOptions(
          clientName = "Boop", devicePlatform = "Android",
          attachmentAcquisitionMode = AttachmentAcquisitionModeFfi.HOST_MANAGED,
          parallelExplicitDownloads = true,
          disablePublicAvatarAcquisition = true,
          chatReadRelays = configuration.chatRead.orEmpty(),
          chatAccount = configuration.chatAccount,
          deployment = marmotDeploymentNeutral().copy(
            keychainService = "app.boop.accounts",
            discoveryIndexerRelays = configuration.discovery,
            groupImageEndpoint = configuration.mediaOrigin,
            newGroupMediaEndpoints = listOfNotNull(configuration.mediaOrigin),
          ),
        ),
      )
      runtimeConfiguration = configuration
      marmotRuntime = kit
      return kit
    } catch (error: Throwable) {
      runtimeOwner.unlock(this)
      throw error
    }
  }

  private suspend fun pauseRuntime() {
    val configuration = runtimeConfiguration ?: return
    if (!runtimeStarted) return
    stopRuntime()
    makeRuntime(configuration)
  }

  private suspend fun <T> withRuntime(
    general: List<String>, discovery: List<String>, mediaOrigin: String?,
    chatRead: List<String>? = null,
    chatAccount: String? = null,
    reconfigure: Boolean = true, start: Boolean = true,
    work: suspend (Marmot) -> T,
  ): T = lifecycle.withLock {
    protocol {
      if (closingAccount) throw problem("AccountBusy")
      val configuration = RuntimeConfiguration(general, discovery, mediaOrigin, chatRead, chatAccount)
      if (reconfigure && marmotRuntime != null && runtimeConfiguration != configuration && signerCalls.isNotEmpty())
        throw problem("AccountBusy")
      val kit = if (marmotRuntime != null && (!reconfigure || runtimeConfiguration == configuration)) {
        checkNotNull(marmotRuntime)
      } else {
        if (session != null) throw problem("AccountBusy")
        stopRuntime()
        makeRuntime(configuration)
      }
      if (start) startRuntime(kit)
      work(kit)
    }
  }

  private suspend fun <T> withOnboardingProgress(kit: Marmot, key: String, id: String?, command: suspend () -> T): T {
    if (id == null) return command()
    return coroutineScope {
      kit.subscribeOnboarding(key).use { subscription ->
        val watch = launch(start = CoroutineStart.UNDISPATCHED) {
          var step: OnboardingStepFfi? = null
          var snapshot = subscription.snapshot()
          while (isActive && snapshot.accountIdHex == key) {
            val current = snapshot.steps.firstOrNull {
              it.status != OnboardingStatusFfi.PASSED && it.status != OnboardingStatusFfi.SKIPPED
            }?.step
            if (current != null && step != current) {
              step = current
              sendEvent("onboardingProgress", mapOf("id" to id, "step" to current.name.lowercase()))
            }
            snapshot = subscription.next() ?: break
          }
        }
        try { command() } finally { watch.cancelAndJoin() }
      }
    }
  }

  private suspend fun startRuntime(kit: Marmot) {
    if (runtimeStarted) return
    try {
      val selected = runtimeConfiguration?.chatAccount
      kit.listAccounts().filter {
        it.localSigning && !it.unlinked && !it.signedOut && (selected == null || it.accountIdHex == selected)
      }.forEach { account ->
        disableAutomaticAttachmentAcquisition(kit, account.accountIdHex)
      }
      kit.setRuntimeBackupBackgroundConditions(false, false)
      kit.start()
      runtimeStarted = true
    } catch (error: Throwable) {
      if (signerCalls.isEmpty()) withContext(NonCancellable) {
        val configuration = runtimeConfiguration
        runCatching { stopRuntime() }
        if (signerAccount != null && configuration != null) runCatching { makeRuntime(configuration) }
      } else {
        Log.w("BoopMarmot", "Marmot start failed while Social signer leases remain open", error)
      }
      throw error
    }
  }

  private suspend fun disableAutomaticAttachmentAcquisition(kit: Marmot, account: String) {
    val current = kit.automaticFetchPolicy(account)
    if (current.images == AutoFetchNetworkRuleFfi.NEVER &&
      current.videos == AutoFetchNetworkRuleFfi.NEVER &&
      current.audio == AutoFetchNetworkRuleFfi.NEVER &&
      current.files == AutoFetchNetworkRuleFfi.NEVER) return
    kit.setAutomaticFetchPolicy(account, AutomaticFetchPolicyFfi(
      images = AutoFetchNetworkRuleFfi.NEVER,
      videos = AutoFetchNetworkRuleFfi.NEVER,
      audio = AutoFetchNetworkRuleFfi.NEVER,
      files = AutoFetchNetworkRuleFfi.NEVER,
      remoteAvatars = current.remoteAvatars,
      senderAudience = current.senderAudience,
      hostPolicy = current.hostPolicy,
    ))
  }

  private suspend fun withObservation(owner: String, id: String, work: suspend (Marmot) -> Unit) {
    val observation = observations[id] ?: throw problem("AccountClosed")
    val ticket = observation.ticket
    val job = currentCoroutineContext().job
    val cancellation = ticket.invokeOnCompletion { if (ticket.isCancelled) job.cancel() }
    try {
      withDirectory(owner, foreground = !observation.accountScoped, work = work)
    } finally {
      cancellation.dispose()
      observations.remove(id, observation)
      ticket.complete()
    }
  }

  private suspend fun <T> withDirectory(owner: String, foreground: Boolean = true, work: suspend (Marmot) -> T): T = protocol {
    val job = currentCoroutineContext().job
    val kit = lifecycle.withLock {
      if (closingAccount || (foreground && !downloadsForeground) || signerAccount != owner) throw problem("AccountClosed")
      (marmotRuntime ?: throw problem("AccountClosed")).also {
        requireEligibleAccount(it, owner)
        directoryWork[job] = foreground
      }
    }
    try { work(kit) } finally { directoryWork.remove(job) }
  }

  private suspend fun <T> withSigner(key: String, work: suspend (Marmot) -> T): T =
    lifecycle.withLock {
      protocol {
        if (closingAccount || key in transitioningAccounts || !downloadsForeground || signerAccount != key) throw problem("AccountClosed")
        val kit = marmotRuntime ?: throw problem("AccountClosed")
        requireEligibleAccount(kit, key)
        work(kit)
      }
    }

  private fun nativeSocialOwner(): SocialNativeOwner {
    socialOwner?.let { return it }
    val context = appContext.reactContext?.applicationContext ?: throw problem("AccountClosed")
    return synchronized(this) {
      check(!socialOwnerClosing) { "Social runtime is closing" }
      socialOwner ?: SocialNativeOwner(
        storageRoot = File(context.noBackupFilesDir, "boop-social").absolutePath,
        accountEligible = { key ->
          withSigner(key) { kit ->
            kit.listAccounts().any {
              it.accountIdHex == key && it.localSigning && !it.signedOut && !it.unlinked
            }
          }
        },
        signWithMdk = { key, event ->
          withSignerLease(key) { kit -> kit.signNostrEvent(key, event) }
        },
        cipherWithMdk = { request ->
          withSignerLease(request.account) { kit ->
            try {
              kit.nostrCipher(request.account, request.peer, request.payload, request.nip44, request.encrypt)
            } catch (_: MarmotKitException.InvalidIdentity) {
              throw HostException.SigningFailed()
            }
          }
        },
        readBlockList = { key -> readSocialModeration(key, null) },
        waitForBlockListChange = ::readSocialModeration,
        readAuthoritativeIdentity = { key, kind ->
          withSignerLease(key) { kit -> kit.readSocialIdentity(key, kind) }
        },
        readAuthoritativeMutes = { key, check ->
          withSignerLease(key) { kit ->
            currentCoroutineContext().ensureActive()
            check()
            val snapshot = kit.refreshSocialMuteList(key)
            HostMuteList(snapshot.muteListEventId, snapshot.muteListCreatedAt, snapshot.publicMutes, snapshot.privateMutes)
          }
        },
        postNotification = { notification, check ->
          postSocialNotification(context, notification.id, check)
        },
        writeIdentity = { request, check ->
          withSignerLease(request.account, verifyAfter = false) { kit -> kit.applySocialIdentity(request, check) }
        },
      ).also { socialOwner = it }
    }
  }

  private suspend fun awaitSignerCalls(generation: Long? = null) {
    val drains = lifecycle.withLock {
      if (generation == null) signerCalls.values.map { it.drained }
      else listOfNotNull(signerCalls[generation]?.drained)
    }
    drains.forEach { it.await() }
  }

  private suspend fun cleanupSocialAccount(account: String) {
    val context = appContext.reactContext?.applicationContext ?: throw problem("SocialCleanupFailedAfterAccountRemoval")
    if (!Regex("[0-9a-f]{64}").matches(account)) throw problem("SocialCleanupFailedAfterAccountRemoval")
    val root = File(context.noBackupFilesDir, "boop-social")
    val accountRoot = File(root, account)
    try {
      if (socialOwner != null || accountRoot.exists()) {
        (socialOwner ?: nativeSocialOwner()).removeAccount(account)
      }
      SocialStorageKey.remove(context, account)
      clearPendingSocialCleanup(context, account)
    } catch (error: CancellationException) {
      throw error
    } catch (_: Throwable) {
      throw problem("SocialCleanupFailedAfterAccountRemoval")
    }
  }

  private suspend fun recoverPendingSocialCleanup(existingAccounts: Set<String>) {
    val context = appContext.reactContext?.applicationContext ?: return
    val pending = File(File(context.noBackupFilesDir, "boop-social"), "pending-cleanup")
    pending.listFiles()?.forEach { record ->
      val account = record.name
      if (!Regex("[0-9a-f]{64}").matches(account)) {
        record.delete()
      } else if (account in existingAccounts) {
        try {
          clearPendingSocialCleanup(context, account)
        } catch (error: CancellationException) {
          throw error
        } catch (error: Exception) {
          Log.w("BoopMarmot", "Could not clear stale Social cleanup marker (${error.javaClass.simpleName})")
        }
      } else {
        try {
          cleanupSocialAccount(account)
        } catch (error: CancellationException) {
          throw error
        } catch (error: Exception) {
          Log.w("BoopMarmot", "Could not finish pending Social account cleanup (${error.javaClass.simpleName})")
        }
      }
    }
  }

  private fun markPendingSocialCleanup(account: String) {
    if (!Regex("[0-9a-f]{64}").matches(account)) throw problem("SocialInvalidArgument")
    val context = appContext.reactContext?.applicationContext ?: throw problem("AccountClosed")
    val directory = File(File(context.noBackupFilesDir, "boop-social"), "pending-cleanup")
    check(directory.exists() || directory.mkdirs())
    val file = File(directory, account)
    val atomic = android.util.AtomicFile(file)
    val output = atomic.startWrite()
    try {
      output.write(account.toByteArray(Charsets.US_ASCII))
      atomic.finishWrite(output)
      check(File(directory, account).readText(Charsets.US_ASCII) == account)
    } catch (error: Throwable) {
      atomic.failWrite(output)
      throw error
    }
  }

  private fun clearPendingSocialCleanup(context: Context, account: String) {
    val record = File(File(File(context.noBackupFilesDir, "boop-social"), "pending-cleanup"), account)
    check(!record.exists() || record.delete())
  }

  private data class SignerLease(val kit: Marmot, val generation: Long)

  private suspend fun <T> withSignerLease(
    account: String,
    verifyAfter: Boolean = true,
    action: suspend (Marmot) -> T,
  ): T = withContext(Dispatchers.IO) {
    val lease = try {
      lifecycle.withLock {
        if (closingAccount || account in transitioningAccounts || !downloadsForeground || signerAccount != account) throw problem("AccountClosed")
        val kit = marmotRuntime ?: throw problem("AccountClosed")
        requireEligibleAccount(kit, account)
        val generation = signerGeneration
        beginSignerCallLocked(generation)
        SignerLease(kit, generation)
      }
    } catch (error: Throwable) {
      if (verifyAfter) throw error
      throw HostException.IdentityUnavailable()
    }
    try {
      val result = action(lease.kit)
      if (verifyAfter) {
        val stillAuthorized = lifecycle.withLock {
          if (closingAccount || !downloadsForeground || signerAccount != account ||
              signerGeneration != lease.generation || marmotRuntime !== lease.kit) {
            false
          } else {
            runCatching { requireEligibleAccount(lease.kit, account) }.isSuccess
          }
        }
        if (!stillAuthorized) throw problem("AccountClosed")
      }
      result
    } finally {
      withContext(NonCancellable) {
        endSignerCall(lease.generation)
      }
    }
  }

  private suspend fun readSocialModeration(key: String, revision: ULong?): HostModerationSnapshot =
    withContext(Dispatchers.IO) {
      val (lease, stream) = lifecycle.withLock {
        if (closingAccount || key in transitioningAccounts || !downloadsForeground || signerAccount != key) throw problem("AccountClosed")
        val kit = marmotRuntime ?: throw problem("AccountClosed")
        requireEligibleAccount(kit, key)
        SignerLease(kit, signerGeneration) to kit.subscribeBlockedUsers(key)
      }
      stream.use {
        var snapshot = stream.snapshot() ?: throw HostException.IdentityUnavailable()
        while (snapshot.revision == revision) {
          snapshot = stream.next() ?: throw HostException.IdentityUnavailable()
        }
        lifecycle.withLock {
          if (closingAccount || key in transitioningAccounts || !downloadsForeground || signerAccount != key ||
              signerGeneration != lease.generation || marmotRuntime !== lease.kit) {
            throw problem("AccountClosed")
          }
          requireEligibleAccount(lease.kit, key)
        }
        HostModerationSnapshot(
          revision = snapshot.revision,
          blocked = snapshot.users.map { it.publicKey },
          muteList = HostMuteList(
            snapshot.muteListEventId, snapshot.muteListCreatedAt, snapshot.publicMutes,
            snapshot.privateMutes,
          ),
        )
      }
    }

  private fun beginSignerCallLocked(generation: Long) {
    signerCalls.getOrPut(generation) { SignerCalls() }.count++
  }

  private suspend fun endSignerCall(generation: Long) = lifecycle.withLock {
    val calls = checkNotNull(signerCalls[generation])
    if (--calls.count == 0) {
      signerCalls.remove(generation)
      calls.drained.complete(Unit)
    }
  }

  /** Called with socialLifecycle held so shutdown cannot race bridge registration. */
  private suspend fun activateSocialForNativeOwner(account: String): SocialSession {
    val context = appContext.reactContext?.applicationContext ?: throw problem("AccountClosed")
    withSigner(account) { Unit }
    val owner = nativeSocialOwner()
    val (foreground, generation) = synchronized(foregroundLock) {
      downloadsForeground to foregroundGeneration.get()
    }
    val storageKey = withContext(Dispatchers.IO) { SocialStorageKey.load(context, account) }
    return try {
      owner.activate(account, storageKey, foreground, generation)
    } finally {
      storageKey.fill(0)
    }
  }

  private suspend fun retireSocialOwner(account: String) {
    try {
      retireSocialBridgeAccount(account)
    } finally {
      socialOwner?.retire(account)
    }
  }

  private fun retireSocialCancellations() = synchronized(socialCancellationLock) {
    socialCancellations.values.forEach { it.cancel() }
    socialCancellations.clear()
  }

  private fun retireSocialBridgeAccount(account: String? = null) {
    synchronized(socialCancellationLock) {
      val active = socialBridgeSession?.session
      if (account != null && active?.account() != account) return
      socialBridgeSession = null
      retireSocialCancellations()
      if (active != null) {
        val generation = active.generation()
        try {
          active.invalidate()
        } finally {
          socialMedia.retire(generation)
          socialWindows.retire(generation).forEach { window ->
            runCatching { window.closeWindow() }
              .onFailure { Log.w("BoopMarmot", "Social window close failed", it) }
          }
        }
      }
    }
  }

  private fun socialSession(generation: String): SocialSession {
    val active = socialBridgeSession ?: throw problem("SocialSessionClosed")
    if (active.token != generation) throw problem("SocialSessionClosed")
    return active.session
  }

  private fun socialPickerFile(uri: String): java.nio.file.Path {
    val parsed = try { URI(uri) } catch (_: Exception) { throw problem("SocialUnsafeMedia") }
    if (parsed.scheme?.equals("file", ignoreCase = true) != true || parsed.rawAuthority != null ||
      parsed.rawQuery != null || parsed.rawFragment != null || parsed.path.isNullOrEmpty())
      throw problem("SocialUnsafeMedia")
    val context = appContext.reactContext?.applicationContext ?: throw problem("ContextUnavailable")
    val cache = try { context.cacheDir.toPath().toRealPath() } catch (_: Exception) { throw problem("SocialUnsafeMedia") }
    val roots = listOf("ImagePicker", "DocumentPicker").mapNotNull { name ->
      val expected = cache.resolve(name)
      if (!Files.exists(expected, LinkOption.NOFOLLOW_LINKS)) return@mapNotNull null
      val root = try { expected.toRealPath() } catch (_: Exception) { throw problem("SocialUnsafeMedia") }
      if (root != expected || !Files.isDirectory(root, LinkOption.NOFOLLOW_LINKS)) throw problem("SocialUnsafeMedia")
      root
    }
    val requested = try { java.nio.file.Paths.get(parsed).toRealPath() } catch (_: Exception) { throw problem("SocialUnsafeMedia") }
    if (roots.none { requested.parent == it }) throw problem("SocialUnsafeMedia")
    return requested
  }

  private fun socialWindow(generation: String, id: String): SocialWindow {
    val active = socialSession(generation)
    return socialWindows.get(active.generation(), id) ?: throw problem("SocialWindowClosed")
  }

  private fun socialOpened(
    generation: String,
    active: SocialSession,
    window: SocialWindow,
    accessEpoch: Long,
    cancellationId: String,
    token: SocialCancellation,
  ): Map<String, Any?> = synchronized(socialCancellationLock) {
    try {
      if (socialCancellations[cancellationId] !== token) throw problem("SocialCancelled")
      socialSession(generation)
      if (!socialMedia.isCurrent(active.generation(), accessEpoch)) throw problem("SocialSessionClosed")
      val id = socialWindows.put(active.generation(), window) ?: throw problem("SocialSessionClosed")
      try {
        val snapshot = window.snapshotJson()
        socialWindow(generation, id)
        if (!socialMedia.isCurrent(active.generation(), accessEpoch)) throw problem("SocialSessionClosed")
        mapOf("id" to id, "snapshot" to snapshot)
      } catch (error: Throwable) {
        socialWindows.remove(active.generation(), id)
        throw error
      }
    } catch (error: Throwable) {
      window.closeWindow()
      throw error
    }
  }

  private fun socialCancellation(id: String): SocialCancellation {
    if (id.length !in 1..100) throw problem("SocialInvalidArgument")
    val token = SocialCancellation()
    if (socialCancellations.putIfAbsent(id, token) != null) throw problem("SocialCancellationInUse")
    return token
  }

  private fun requireSocialJson(value: String, maximumBytes: Int) {
    if (value.toByteArray(Charsets.UTF_8).size !in 2..maximumBytes || value.firstOrNull() != '{')
      throw problem("SocialInvalidArgument")
    try { JSONObject(value) } catch (_: Exception) { throw problem("SocialInvalidArgument") }
  }

  private fun socialRevision(revision: WindowRevision) = mapOf(
    "generation" to revision.generation.toString(), "sequence" to revision.sequence.toString(),
  )

  private suspend fun <T> socialProtocol(work: suspend () -> T): T = try {
    work()
  } catch (error: CancellationException) {
    throw problem("SocialCancelled")
  } catch (error: SocialException) {
    throw problem("Social${error.javaClass.simpleName}")
  } catch (error: CodedException) {
    throw error
  } catch (error: IllegalArgumentException) {
    throw problem("SocialInvalidArgument")
  } catch (error: Exception) {
    throw problem("SocialNativeFailure")
  }

  internal suspend fun <T> withSecurityAccount(key: String, work: suspend (Marmot) -> T): T =
    protocol { withSignerLease(key, action = work) }

  internal suspend fun accountIsUnlinked(key: String): Boolean {
    val (kit, unlinked) = lifecycle.withLock {
      protocol {
        if (closingAccount || signerAccount != key) throw problem("AccountClosed")
        val kit = marmotRuntime ?: throw problem("AccountClosed")
        kit to (kit.listAccounts().singleOrNull { it.accountIdHex == key && it.localSigning }?.unlinked
          ?: throw problem("IdentityMismatch"))
      }
    }
    return unlinked && retireAfterUnlink(key, kit)
  }

  private suspend fun retireAfterUnlink(account: String, observedKit: Marmot): Boolean = withContext(NonCancellable) {
    fun unlinkedLocked() = marmotRuntime === observedKit && observedKit.listAccounts().any {
      it.accountIdHex == account && it.localSigning && it.unlinked
    }
    val unlinked = lifecycle.withLock {
      unlinkedLocked().also { if (it) AttachmentHandoffProvider.retire(account) }
    }
    if (!unlinked) return@withContext false
    runCatching {
      socialOwner?.retireIf(account) { lifecycle.withLock { unlinkedLocked() } }
      if (lifecycle.withLock { unlinkedLocked() }) retireSocialBridgeAccount(account)
    }
      .onFailure { Log.w("BoopMarmot", "Could not finish Social retirement after unlink", it) }
    lifecycle.withLock { unlinkedLocked() }
  }

  private suspend fun startAccountEvents(id: String, account: String) {
    val (kit, unlinked) = lifecycle.withLock {
      protocol {
        if (closingAccount || signerAccount != account) throw problem("AccountClosed")
        val kit = marmotRuntime ?: throw problem("AccountClosed")
        stopAccountEventsLocked(id)
        // Subscribe before reading durable state so a concurrent unlink is either
        // present in this snapshot or queued on the event stream.
        val events = kit.subscribeEvents()
        val job = observer.launch(start = CoroutineStart.LAZY) {
          val ownJob = currentCoroutineContext()[Job]
          try {
            while (isActive) {
              val event = events.next() ?: break
              val (eventAccount, kind) = when (event) {
                is MarmotEventFfi.LinkedDevicesChanged -> event.accountIdHex to "linkedDevicesChanged"
                is MarmotEventFfi.KeyPackageRefreshOverdueChanged -> event.accountIdHex to "keyPackageRefreshOverdueChanged"
                is MarmotEventFfi.UnrecognizedSignInsChanged -> event.accountIdHex to "unrecognizedSignInsChanged"
                is MarmotEventFfi.CompromiseWarningChanged -> event.accountIdHex to "compromiseWarningChanged"
                is MarmotEventFfi.DeviceLinkChanged -> event.accountIdHex to "deviceLinkChanged"
                is MarmotEventFfi.DeviceLinkActivityChanged -> event.accountIdHex to "deviceLinkActivityChanged"
                is MarmotEventFfi.PeerPqKeyAlertsChanged -> event.accountIdHex to "peerPqKeyAlertsChanged"
                is MarmotEventFfi.ChatHistoryImportsChanged -> event.accountIdHex to "chatHistoryImportsChanged"
                is MarmotEventFfi.RecoveryStatusChanged -> event.accountIdHex to "recoveryStatusChanged"
                is MarmotEventFfi.HistoryNoticesChanged -> event.accountIdHex to "recoveryStatusChanged"
                is MarmotEventFfi.DeviceUnlinked -> event.accountIdHex to "deviceUnlinked"
                is MarmotEventFfi.MessageReceived -> event.received.accountIdHex to "retentionChanged"
                is MarmotEventFfi.GroupJoined -> event.accountIdHex to "conversationGroupsChanged"
                is MarmotEventFfi.GroupStateUpdated -> event.accountIdHex to "conversationGroupsChanged"
                is MarmotEventFfi.RelayHealthChanged -> event.accountIdHex to "relayHealthChanged"
                is MarmotEventFfi.InviteDeliveryChanged -> event.accountIdHex to "inviteDeliveryChanged"
                is MarmotEventFfi.PendingExternalTreeInvitesChanged -> event.accountIdHex to "pendingExternalTreeInvitesChanged"
                else -> continue
              }
              if (eventAccount == account && accountObservations[id]?.job === ownJob) {
                if (event is MarmotEventFfi.DeviceUnlinked && !retireAfterUnlink(account, kit)) continue
                if (!isActive || accountObservations[id]?.job !== ownJob) continue
                val group = (event as? MarmotEventFfi.InviteDeliveryChanged)?.delivery?.groupIdHex
                sendEvent("accountEvent", mapOf("account" to account, "subscriptionId" to id, "kind" to kind, "group" to group))
              }
            }
          } finally {
            val current = accountObservations[id]
            if (current != null && current.job === ownJob && accountObservations.remove(id, current)) sendEvent("accountEvent", mapOf("account" to account, "subscriptionId" to id, "kind" to "ended"))
            events.close()
          }
        }
        accountObservations[id] = AccountObservation(account, events, job)
        job.start()
        val summary = kit.listAccounts().singleOrNull { it.accountIdHex == account && it.localSigning }
          ?: run { stopAccountEventsLocked(id); throw problem("IdentityMismatch") }
        kit to summary.unlinked
      }
    }
    if (unlinked && retireAfterUnlink(account, kit)) {
      sendEvent("accountEvent", mapOf("account" to account, "subscriptionId" to id, "kind" to "deviceUnlinked"))
    }
  }

  private suspend fun stopAccountEvents(id: String) = lifecycle.withLock { stopAccountEventsLocked(id) }

  private fun stopAccountEventsLocked(id: String) {
    val observation = accountObservations.remove(id) ?: return
    observation.job.cancel()
    observation.events.close()
    sendEvent("accountEvent", mapOf("account" to observation.account, "subscriptionId" to id, "kind" to "ended"))
  }

  private fun BlockListSnapshotFfi.document(): Document =
    mapOf("revision" to revision.toString(), "keys" to users.map { it.publicKey })

  private fun searchResultDocument(row: UserDirectorySearchResultFfi): Document =
    mapOf("key" to row.accountIdHex, "profile" to row.profile?.let { profileDocument(row.accountIdHex, it, null, false) })

  private fun relayFailuresWire(rows: List<RelayFailureFfi>) = rows.map {
    mapOf("eventId" to it.eventIdHex, "reason" to it.reason)
  }

  private fun localCleanupWire(value: LocalCleanupReportFfi) = mapOf(
    "completed" to value.completed, "reason" to value.reason,
  )

  private fun signOutOutcomeWire(value: SignOutOutcomeFfi): Document = mapOf(
    "keyPackagesDeleted" to value.keyPackagesDeleted.toLong(),
    "keyPackageFailures" to relayFailuresWire(value.keyPackageFailures),
    "localCleanup" to localCleanupWire(value.localCleanup),
  )

  private fun wipeOutcomeWire(value: WipeOutcomeFfi): Document = mapOf(
    "groupsLeft" to value.groupsLeft.toLong(),
    "groupLeaveFailures" to value.groupLeaveFailures.map { mapOf("groupId" to it.groupIdHex, "reason" to it.reason) },
    "keyPackagesDeleted" to value.keyPackagesDeleted.toLong(),
    "keyPackageFailures" to relayFailuresWire(value.keyPackageFailures),
    "localCleanup" to localCleanupWire(value.localCleanup),
    "localAccountRemoved" to value.localCleanup.completed,
    "groupsLeftToSiblings" to value.groupsLeftToSiblings.toLong(),
    "siblingsNotReached" to value.siblingsNotReached,
  )

  private fun profileDocument(key: String, profile: UserProfileMetadataFfi, website: String?, bot: Boolean): Document =
    mapOf("key" to key, "name" to profile.name, "displayName" to profile.displayName,
      "about" to profile.about, "picture" to profile.picture, "banner" to profile.banner,
      "nip05" to profile.nip05, "lud16" to profile.lud16, "website" to website, "bot" to bot)

  private fun groupImageInput(path: String): ByteArray {
    val context = appContext.reactContext ?: throw problem("ContextUnavailable")
    val file = File(path).canonicalFile
    if (!file.toPath().startsWith(File(context.applicationInfo.dataDir).canonicalFile.toPath()) ||
      !file.isFile || file.length() !in 1L..MAX_GROUP_IMAGE.toLong()) throw problem("InvalidMediaPath")
    return file.inputStream().use { stream ->
      val bytes = stream.readNBytes(MAX_GROUP_IMAGE + 1)
      if (bytes.size !in 1..MAX_GROUP_IMAGE) throw problem("InvalidMedia")
      bytes
    }
  }

  companion object {
    private val socialBridgeGeneration = AtomicLong()
    // Expo can create the next module while the previous module drains asynchronously.
    private val runtimeOwner = Mutex()
    private val HEX = Regex("[a-f0-9]{64}")
    private const val MAX_GROUP_IMAGE = 4 * 1024 * 1024
    private var initialized = false
    @Synchronized internal fun initializeBindings(context: Context) {
      if (initialized) return
      MarmotAndroid.initialize(context)
      initialized = true
    }
  }
}

private class AttachmentTransferControl(
  private val kit: Marmot,
  private val account: String,
  private val reference: String,
) {
  private val cancellation = Mutex()
  private var cancelled = false

  suspend fun cancel(): Unit = cancellation.withLock {
    if (cancelled) return@withLock
    val completed = withTimeoutOrNull(ATTACHMENT_CANCEL_TIMEOUT_MS) {
      kit.controlAttachment(account, reference, AttachmentControlFfi.CANCEL)
      true
    } ?: false
    cancelled = completed
    if (!completed) Log.w("BoopMarmot", "Attachment cancellation did not settle before its deadline")
  }
}

internal fun AttachmentVerificationFfi.document(): Document = mapOf(
    "kind" to kind.name.lowercase(), "declaredMediaType" to declaredMediaType,
    "declaredMatch" to declaredMatch.name.lowercase(), "openClass" to openClass.name.lowercase(),
    "fileName" to fileName,
  )

internal fun AttachmentLocalAssetFfi.retainedDocument(): Document? =
  if (reference == null) null else verification?.let {
    mapOf("bytes" to byteCount.toDouble(), "verification" to it.document())
  }

internal fun problem(code: String) = CodedException(code, code, null)
internal fun errorCode(error: Exception) = when (error) {
  is MarmotKitException.MissingKeyPackage -> if (error.reason == MissingKeyPackageReasonFfi.OBSOLETE_ONLY) "ObsoleteKeyPackage" else "MissingKeyPackage"
  is MarmotKitException.InvalidIdentity -> if (error.details == "identity backup exceeds the supported scrypt cost") "BackupCost" else "InvalidIdentity"
  is MarmotKitException.PeerPqKeyUnconfirmed -> "PeerPqKeyUnconfirmed"
  is MarmotKitException.RelayWarningNotDismissible -> "RelayWarningNotDismissible"
  is MarmotKitException.StaleRelayRepairProposal -> "StaleRelayRepairProposal"
  is MarmotKitException.Refused -> when (error.code) {
    "recovery_words_mismatch" -> "RecoveryMismatch"
    "recovery_words_not_started" -> "RecoverySetupExpired"
    "backup_recovery_words" -> "InvalidRecoveryPhrase"
    "device_group_busy" -> "DeviceGroupBusy"
    "device_link_pending" -> "DeviceLinkPending"
    "roster_unavailable" -> "DeviceRosterUnavailable"
    "key_packages_unreachable" -> "DeviceDiscoveryUnavailable"
    "unknown_prompt" -> "PairingChanged"
    "sign_in_unknown",
    "sign_in_answered",
    "sign_in_answered_elsewhere",
    "sign_in_unanswered" -> "SignInChanged"
    else -> error.code
  }
  is MarmotKitException -> error.javaClass.simpleName
  is CodedException -> error.code
  else -> "NativeFailure"
}

private suspend fun <T> protocol(work: suspend () -> T): T = withContext(Dispatchers.IO) {
  try { work() }
  catch (error: CancellationException) { throw error }
  catch (error: Exception) { throw problem(errorCode(error)) }
}
