package app.boop.marmot

import app.boop.social.ffi.CipherRequest
import app.boop.social.ffi.HostException
import app.boop.social.ffi.HostIdentityRequest
import app.boop.social.ffi.HostIdentityState
import app.boop.social.ffi.HostModerationSnapshot
import app.boop.social.ffi.HostMuteList
import app.boop.social.ffi.HostNotification
import app.boop.social.ffi.HostSigner
import app.boop.social.ffi.IdentityBase
import app.boop.social.ffi.IdentityChange
import app.boop.social.ffi.IdentityKind
import app.boop.social.ffi.ListEntry
import app.boop.social.ffi.ListPrivacy
import dev.ipf.marmotkit.Marmot
import app.boop.social.ffi.SignEventRequest
import app.boop.social.ffi.SigningPurpose
import app.boop.social.ffi.SessionPolicy
import org.json.JSONObject
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.isActive

/** Native bridge from the independent Social FFI to this account's MDK signer. */
internal class SocialHostSigner(
  private val account: String,
  private val currentPolicy: () -> SocialPolicy,
  private val eligible: suspend (String) -> Boolean,
  private val signWithMdk: suspend (String, String) -> String,
  private val writeIdentity: suspend (HostIdentityRequest, () -> Unit) -> Unit,
  private val cipherWithMdk: suspend (CipherRequest) -> String,
  private val readBlockList: suspend (String) -> HostModerationSnapshot,
  private val waitForBlockListChange: suspend (String, ULong) -> HostModerationSnapshot,
  private val readAuthoritativeIdentity: suspend (String, IdentityKind) -> String?,
  private val postNotification: suspend (HostNotification, () -> Unit) -> Unit,
  private val readAuthoritativeMutes: suspend (String, () -> Unit) -> HostMuteList,
) : HostSigner {
  @Volatile private var sessionGeneration: ULong? = null

  fun bindGeneration(generation: ULong) {
    sessionGeneration = generation
  }

  override suspend fun publicKey(): String = account

  override suspend fun authorize(account: String, generation: ULong) {
    authorization(account, generation)
  }

  private suspend fun authorization(account: String, generation: ULong): () -> Unit {
    val policy = currentPolicy()
    val check = {
      if (account != this.account || generation != sessionGeneration ||
          generation != policy.generation || !policy.permits() || currentPolicy() !== policy) {
        throw HostException.Unauthorized()
      }
    }
    check()
    val isEligible = try {
      eligible(account)
    } catch (_: CancellationException) {
      throw HostException.Cancelled()
    } catch (_: Throwable) {
      false
    }
    if (!isEligible) throw HostException.Unauthorized()
    if (!currentCoroutineContext().isActive) throw HostException.Cancelled()
    check()
    return check
  }

  override suspend fun signEvent(request: SignEventRequest): String {
    val check = authorization(request.account, request.generation)
    if (request.version != 1.toUShort()) {
      throw HostException.Unauthorized()
    }
    val event = runCatching { JSONObject(request.unsignedJson) }.getOrElse {
      throw HostException.SigningFailed()
    }
    val kind = event.optInt("kind", -1)
    val permitted = when (request.purpose) {
      SigningPurpose.PRIVATE_INBOX_AUTH -> kind == 22242 && permitsInboxAuth(event)
      SigningPurpose.PRIVATE_SEAL -> kind == 13 && event.optJSONArray("tags")?.length() == 0 &&
        event.optString("content").let { it.length in 132..32768 && it.startsWith("A") }
      SigningPurpose.PUBLIC_EVENT -> kind in setOf(1, 6, 7, 16, 20, 21, 22, 1018, 1068, 1111, 30023, 34235, 34236)
      SigningPurpose.PUBLIC_MEDIA_UPLOAD -> kind == 24242 && permitsPublicMediaUpload(event)
      SigningPurpose.PUBLIC_LIST -> kind in setOf(10001, 10003, 10015, 30000, 30003, 30004, 30005, 30006, 30007, 30015, 39089, 39092)
      SigningPurpose.PUBLIC_REPORT -> kind == 1984
      SigningPurpose.PUBLIC_LIKE_WITHDRAWAL -> kind == 5 && permitsLikeWithdrawal(event)
    }
    if (!permitted || event.optString("pubkey") != account || event.optJSONArray("tags") == null ||
      event.opt("id") !is String || event.opt("created_at") !is Number || event.opt("content") !is String) {
      throw HostException.Unauthorized()
    }
    val signature = try {
      signWithMdk(account, request.unsignedJson)
    } catch (_: CancellationException) {
      throw HostException.Cancelled()
    } catch (_: Throwable) {
      try {
        authorize(request.account, request.generation)
      } catch (_: CancellationException) {
        throw HostException.Cancelled()
      } catch (_: Throwable) {
        throw HostException.Unauthorized()
      }
      throw HostException.SigningFailed()
    }
    authorize(request.account, request.generation)
    check()
    return signature
  }

  override suspend fun transformCipher(request: CipherRequest): String {
    val check = authorization(request.account, request.generation)
    if (!request.nip44 && (request.encrypt || request.peer != account)) throw HostException.Unauthorized()
    val transformed = try {
      cipherWithMdk(request)
    } catch (_: CancellationException) {
      throw HostException.Cancelled()
    } catch (error: HostException) {
      throw error
    } catch (_: Throwable) {
      throw HostException.IdentityUnavailable()
    }
    authorize(request.account, request.generation)
    check()
    return transformed
  }

  override suspend fun blockList(account: String, generation: ULong): HostModerationSnapshot =
    readModeration(account, generation) { readBlockList(account) }

  override suspend fun observeBlockList(account: String, generation: ULong, revision: ULong): HostModerationSnapshot =
    readModeration(account, generation) { waitForBlockListChange(account, revision) }

  private suspend fun readModeration(
    account: String,
    generation: ULong,
    read: suspend () -> HostModerationSnapshot,
  ): HostModerationSnapshot {
    val check = authorization(account, generation)
    val snapshot = try {
      read()
    } catch (_: CancellationException) {
      throw HostException.Cancelled()
    } catch (_: Throwable) {
      throw HostException.IdentityUnavailable()
    }
    authorize(account, generation)
    check()
    return snapshot
  }

  override suspend fun deliverNotification(request: HostNotification) {
    val check = authorization(request.account, request.generation)
    try {
      currentCoroutineContext().ensureActive()
      postNotification(request, check)
    } catch (_: CancellationException) {
      throw HostException.Cancelled()
    } catch (error: HostException) {
      throw error
    } catch (_: Throwable) {
      throw HostException.NotificationDeliveryFailed()
    }
    authorize(request.account, request.generation)
    check()
  }

  private fun permitsInboxAuth(event: JSONObject): Boolean {
    val tags = event.optJSONArray("tags") ?: return false
    val challenge = tags.optJSONArray(0) ?: return false
    val relay = tags.optJSONArray(1) ?: return false
    val now = System.currentTimeMillis() / 1000
    return event.opt("content") == "" && event.optLong("created_at", -1) in (now - 60)..(now + 60) &&
      tags.length() == 2 && challenge.length() == 2 && challenge.opt(0) == "challenge" &&
      ((challenge.opt(1) as? String)?.length ?: 0) in 1..1024 && relay.length() == 2 && relay.opt(0) == "relay" &&
      relay.optString(1).startsWith("wss://")
  }

  private fun permitsLikeWithdrawal(event: JSONObject): Boolean {
    if (event.opt("content") != "") return false
    val tags = event.optJSONArray("tags") ?: return false
    if (tags.length() !in 2..66) return false
    val kind = tags.optJSONArray(tags.length() - 1) ?: return false
    if (kind.length() != 2 || kind.opt(0) != "k" || kind.opt(1) != "7") return false
    val eventId = Regex("[0-9a-f]{64}")
    return (0 until tags.length() - 1).all { index ->
      val tag = tags.optJSONArray(index) ?: return@all false
      val id = tag.opt(1) as? String ?: return@all false
      tag.length() == 2 && tag.opt(0) == "e" && id.matches(eventId)
    }
  }

  private fun permitsPublicMediaUpload(event: JSONObject): Boolean {
    val content = event.opt("content") as? String ?: return false
    if (content.isBlank() || content.toByteArray(Charsets.UTF_8).size > 256) return false
    val tags = event.optJSONArray("tags") ?: return false
    if (tags.length() != 4) return false
    val fields = mutableMapOf<String, String>()
    for (index in 0 until tags.length()) {
      val tag = tags.optJSONArray(index) ?: return false
      if (tag.length() != 2 || tag.opt(0) !is String || tag.opt(1) !is String) return false
      if (fields.put(tag.getString(0), tag.getString(1)) != null) return false
    }
    val hash = fields["x"] ?: return false
    val server = fields["server"] ?: return false
    val expiration = fields["expiration"]?.toLongOrNull() ?: return false
    val created = event.optLong("created_at", -1)
    val now = System.currentTimeMillis() / 1000
    return fields["t"] == "upload" && hash.matches(Regex("[0-9a-f]{64}")) &&
      server.length <= 253 && server.matches(Regex("[a-z0-9-]+(\\.[a-z0-9-]+)+")) &&
      created in (now - 60)..now && expiration in (now + 1)..(now + 300)
  }

  override suspend fun identityState(account: String, generation: ULong, kind: IdentityKind): HostIdentityState {
    val check = authorization(account, generation)
    val state = try {
      if (kind == IdentityKind.MUTES) {
        val list = readAuthoritativeMutes(account, check)
        HostIdentityState.Mutes(list)
      } else {
        val event = readAuthoritativeIdentity(account, kind)
        HostIdentityState.Document(event)
      }
    } catch (_: CancellationException) {
      throw HostException.Cancelled()
    } catch (error: HostException) {
      throw error
    } catch (_: Throwable) {
      throw HostException.IdentityUnavailable()
    }
    authorize(account, generation)
    check()
    return state
  }

  override suspend fun mutateIdentity(request: HostIdentityRequest) {
    val check = try {
      authorization(request.account, request.generation)
    } catch (_: HostException) {
      throw HostException.IdentityUnavailable()
    }
    if (request.version != 2.toUShort()) throw HostException.Unauthorized()
    try {
      val dispatchContext = currentCoroutineContext()
      writeIdentity(request) {
        if (!dispatchContext.isActive) throw HostException.IdentityUnavailable()
        try { check() } catch (_: HostException) { throw HostException.IdentityUnavailable() }
      }
    } catch (_: CancellationException) {
      throw HostException.Cancelled()
    } catch (error: HostException) {
      throw error
    } catch (_: Throwable) {
      throw HostException.SigningFailed()
    }
  }
}

internal data class SocialPolicy(
  val enabled: Boolean = false,
  val foreground: Boolean = false,
  val unlocked: Boolean = false,
  val generation: ULong? = null,
) {
  fun permits() = enabled && foreground && unlocked

  fun ffi() = SessionPolicy(enabled = enabled, foreground = foreground, unlocked = unlocked)
}

internal suspend fun Marmot.readSocialIdentity(account: String, kind: IdentityKind): String? =
  socialIdentityHead(account, when (kind) {
    IdentityKind.PROFILE -> 0uL
    IdentityKind.FOLLOWS -> 3uL
    IdentityKind.RELAY_DECLARATION -> 10_002uL
    IdentityKind.MUTES -> throw HostException.IdentityUnavailable()
  })

internal suspend fun Marmot.applySocialIdentity(request: HostIdentityRequest, check: () -> Unit) {
  val expected = when (val base = request.base) {
    is IdentityBase.Current -> base.eventId
    IdentityBase.Initialize -> null
  }
  suspend fun publish(kind: ULong) =
    publishSocialIdentityEdit(request.account, kind, expected, request.tags, request.content)
  check()
  val outcome = when (val change = request.change) {
    is IdentityChange.SetProfileField -> publish(0uL)
    is IdentityChange.SetFollow -> publish(3uL)
    is IdentityChange.SetRelay -> publish(10_002uL)
    is IdentityChange.SetMuteListEntry -> {
      if (change.entry is ListEntry.Author || change.entry is ListEntry.Address) throw HostException.Unauthorized()
      editSocialMutes(request.account, request.tags, change.privacy == ListPrivacy.PRIVATE, change.present, expected)
    }
  }
  when (outcome) {
    true -> Unit
    false -> throw HostException.IdentityConflict()
    null -> throw HostException.IdentityUnavailable()
  }
}
