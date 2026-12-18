package app.boop.marmot

import app.boop.social.ffi.CipherRequest
import app.boop.social.ffi.SocialEngine
import app.boop.social.ffi.SocialOptions
import app.boop.social.ffi.SocialSession
import app.boop.social.ffi.HostException
import app.boop.social.ffi.HostModerationSnapshot
import app.boop.social.ffi.HostMuteList
import app.boop.social.ffi.HostNotification
import app.boop.social.ffi.HostIdentityRequest
import java.util.concurrent.atomic.AtomicReference
import kotlinx.coroutines.NonCancellable
import kotlinx.coroutines.withContext
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock

/** Native-only owner for the independent Social engine and its MDK-backed signer. */
internal class SocialNativeOwner(
  private val storageRoot: String,
  private val accountEligible: suspend (String) -> Boolean,
  private val signWithMdk: suspend (String, String) -> String,
  private val cipherWithMdk: suspend (CipherRequest) -> String,
  private val readBlockList: suspend (String) -> HostModerationSnapshot,
  private val waitForBlockListChange: suspend (String, ULong) -> HostModerationSnapshot,
  private val postNotification: suspend (HostNotification, () -> Unit) -> Unit,
  private val readAuthoritativeIdentity: suspend (String, app.boop.social.ffi.IdentityKind) -> String? = { _, _ ->
    throw HostException.IdentityUnavailable()
  },
  allowLoopbackRelay: Boolean = false,
  private val writeIdentity: (suspend (HostIdentityRequest, () -> Unit) -> Unit)? = null,
  private val readAuthoritativeMutes: suspend (String, () -> Unit) -> HostMuteList = { key, check ->
    check()
    readBlockList(key).muteList ?: throw HostException.IdentityUnavailable()
  },
) {
  private val lifecycle = Mutex()
  private val policyMonitor = Any()
  private val policy = AtomicReference(SocialPolicy())
  private val engine = SocialEngine.newRestricted(
    SocialOptions(
      storageRoot = storageRoot,
      cacheMib = 64u,
      operationTimeoutMs = 5_000u,
      allowLoopbackRelay = allowLoopbackRelay,
    ),
  )
  @Volatile private var session: SocialSession? = null
  private var retiringGeneration: ULong? = null // Guarded by policyMonitor.
  private var foregroundGeneration = 0L
  private var closed = false

  /** Called by the native feature owner; a newly activated session stays denied by default. */
  suspend fun activate(
    account: String,
    storageKey: ByteArray,
    foreground: Boolean = false,
    foregroundGeneration: Long = 0L,
  ): SocialSession = lifecycle.withLock {
    check(!closed) { "Social native owner is closed" }
    retireLocked()
    synchronized(policyMonitor) {
      val current = policy.get()
      val selectedForeground = if (foregroundGeneration >= this.foregroundGeneration) {
        this.foregroundGeneration = foregroundGeneration
        foreground
      } else current.foreground
      policy.set(SocialPolicy(foreground = selectedForeground))
    }
    val hostSigner = SocialHostSigner(
      account = account,
      currentPolicy = policy::get,
      eligible = accountEligible,
      signWithMdk = signWithMdk,
      writeIdentity = writeIdentity,
      cipherWithMdk = cipherWithMdk,
      readBlockList = readBlockList,
      waitForBlockListChange = waitForBlockListChange,
      readAuthoritativeIdentity = readAuthoritativeIdentity,
      postNotification = postNotification,
      readAuthoritativeMutes = readAuthoritativeMutes,
    )
    withContext(NonCancellable) {
      val opened = engine.activate(account, hostSigner, storageKey)
      try {
        synchronized(policyMonitor) {
          hostSigner.bindGeneration(opened.generation())
          policy.set(policy.get().copy(generation = opened.generation()))
          session = opened
          opened.setPolicy(policy.get().ffi())
        }
      } catch (error: Throwable) {
        runCatching { retireLocked() }
        throw error
      }
      opened
    }
  }

  fun setForeground(foreground: Boolean, generation: Long) {
    synchronized(policyMonitor) {
      if (generation < foregroundGeneration) return
      val changed = generation != foregroundGeneration
      foregroundGeneration = generation
      val next = policy.updateAndGet { if (!changed && it.foreground == foreground) it else it.copy(foreground = foreground) }
      runCatching { session?.setPolicy(next.ffi()) }
    }
  }

  /** `unlocked` must be supplied by the native owner of app security state. */
  fun setAuthorization(current: SocialSession, enabled: Boolean, unlocked: Boolean) {
    synchronized(policyMonitor) {
      if (session !== current || retiringGeneration == current.generation()) return
      val next = policy.updateAndGet { if (it.enabled == enabled && it.unlocked == unlocked) it else it.copy(enabled = enabled, unlocked = unlocked) }
      runCatching { current.setPolicy(next.ffi()) }
    }
  }

  suspend fun retire(account: String? = null) = lifecycle.withLock {
    if (account == null || session?.account() == account) retireLocked()
  }

  suspend fun retireIf(account: String, stillRetired: suspend () -> Boolean) = lifecycle.withLock {
    if (session?.account() == account && stillRetired()) retireLocked()
  }

  suspend fun removeAccount(account: String) = lifecycle.withLock {
    check(!closed) { "Social native owner is closed" }
    if (session?.account() == account) retireLocked()
    engine.removeAccount(account)
  }

  suspend fun shutdown() = lifecycle.withLock {
    if (closed) return@withLock
    retireLocked()
    engine.shutdown()
    closed = true
  }

  private suspend fun retireLocked() {
    val current = synchronized(policyMonitor) {
      val foreground = policy.get().foreground
      policy.set(SocialPolicy(foreground = foreground))
      session.also {
        if (it != null) {
          retiringGeneration = it.generation()
          it.invalidate()
        }
      }
    }
    if (current != null) {
      engine.retire(current.generation())
      synchronized(policyMonitor) {
        if (session === current) session = null
        retiringGeneration = null
      }
    }
  }
}
