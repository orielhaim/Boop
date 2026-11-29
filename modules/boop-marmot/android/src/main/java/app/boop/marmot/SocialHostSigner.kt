package app.boop.marmot

import app.boop.social.ffi.HostException
import app.boop.social.ffi.HostIdentityRequest
import app.boop.social.ffi.HostIdentityState
import app.boop.social.ffi.HostModerationSnapshot
import app.boop.social.ffi.HostNotification
import app.boop.social.ffi.HostSigner
import app.boop.social.ffi.IdentityKind
import app.boop.social.ffi.PrivateListCipher
import app.boop.social.ffi.SignEventRequest
import app.boop.social.ffi.SigningPurpose
import app.boop.social.ffi.SessionPolicy
import org.json.JSONObject
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.ensureActive

/** Native bridge from the independent Social FFI to this account's MDK signer. */
internal class SocialHostSigner(
  private val account: String,
  private val currentPolicy: () -> SocialPolicy,
  private val eligible: suspend (String) -> Boolean,
  private val signWithMdk: suspend (String, String) -> String,
  private val writeIdentity: (suspend (HostIdentityRequest) -> Unit)?,
  private val cipherWithMdk: suspend (String, String, Boolean) -> String,
  private val readBlockList: suspend (String) -> HostModerationSnapshot,
  private val waitForBlockListChange: suspend (String, ULong) -> HostModerationSnapshot,
  private val readAuthoritativeIdentity: suspend (String, IdentityKind) -> String?,
  private val postNotification: suspend (HostNotification) -> Unit,
) : HostSigner {
  @Volatile private var sessionGeneration: ULong? = null

  fun bindGeneration(generation: ULong) {
    sessionGeneration = generation
  }

  override suspend fun publicKey(): String = account

  override suspend fun authorize(account: String, generation: ULong) {
    if (account != this.account || generation != sessionGeneration || !currentPolicy().permits()) {
      throw HostException.Unauthorized()
    }
    val isEligible = try {
      eligible(account)
    } catch (_: CancellationException) {
      throw HostException.Cancelled()
    } catch (_: Throwable) {
      false
    }
    if (!isEligible) throw HostException.Unauthorized()
  }

  override suspend fun signEvent(request: SignEventRequest): String {
    authorize(request.account, request.generation)
    if (request.version != 1.toUShort()) {
      throw HostException.Unauthorized()
    }
    val event = runCatching { JSONObject(request.unsignedJson) }.getOrElse {
      throw HostException.SigningFailed()
    }
    val tags = event.optJSONArray("tags") ?: throw HostException.Unauthorized()
    val kind = event.optInt("kind", -1)
    val permitted = when (request.purpose) {
      SigningPurpose.PUBLIC_TEXT_NOTE -> kind == 1 && tags.length() == 0
      SigningPurpose.PUBLIC_EVENT -> kind in setOf(1, 6, 7, 16, 20, 21, 22, 1018, 1068, 1111, 30023, 34235, 34236)
      SigningPurpose.PUBLIC_IDENTITY_STATE -> writeIdentity == null && kind in setOf(0, 3, 10002)
      SigningPurpose.PUBLIC_MEDIA_UPLOAD -> kind == 24242 && permitsPublicMediaUpload(event)
      SigningPurpose.PUBLIC_LIST -> kind in setOf(10001, 10003, 10015, 30000, 30003, 30004, 30005, 30006, 30007, 30015, 39089, 39092)
      SigningPurpose.PUBLIC_REPORT -> kind == 1984
    }
    if (!permitted || event.optString("pubkey") != account ||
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
    return signature
  }

  override suspend fun transformPrivateList(request: PrivateListCipher): String {
    authorize(request.account, request.generation)
    val transformed = try {
      cipherWithMdk(account, request.payload, request.encrypt)
    } catch (_: CancellationException) {
      throw HostException.Cancelled()
    } catch (error: HostException) {
      throw error
    } catch (_: Throwable) {
      throw HostException.IdentityUnavailable()
    }
    authorize(request.account, request.generation)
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
    authorize(account, generation)
    val snapshot = try {
      read()
    } catch (_: CancellationException) {
      throw HostException.Cancelled()
    } catch (_: Throwable) {
      throw HostException.IdentityUnavailable()
    }
    authorize(account, generation)
    return snapshot
  }

  override suspend fun deliverNotification(request: HostNotification) {
    authorize(request.account, request.generation)
    try {
      currentCoroutineContext().ensureActive()
      postNotification(request)
    } catch (_: CancellationException) {
      throw HostException.Cancelled()
    } catch (error: HostException) {
      throw error
    } catch (_: Throwable) {
      throw HostException.NotificationDeliveryFailed()
    }
    authorize(request.account, request.generation)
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
    authorize(account, generation)
    val owned = writeIdentity != null
    if (!owned) return HostIdentityState(false, null, null)
    val state = try {
      if (kind == IdentityKind.MUTES) {
        val list = readBlockList(account).muteList
        HostIdentityState(owned, null, list)
      } else {
        val event = readAuthoritativeIdentity(account, kind)
        HostIdentityState(owned, event, null)
      }
    } catch (_: CancellationException) {
      throw HostException.Cancelled()
    } catch (error: HostException) {
      throw error
    } catch (_: Throwable) {
      throw HostException.IdentityUnavailable()
    }
    authorize(account, generation)
    return state
  }

  override suspend fun mutateIdentity(request: HostIdentityRequest) {
    authorize(request.account, request.generation)
    val writer = writeIdentity ?: throw HostException.Unauthorized()
    if (request.version != 1.toUShort()) throw HostException.Unauthorized()
    try {
      writer(request)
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
) {
  fun permits() = enabled && foreground && unlocked

  fun ffi() = SessionPolicy(enabled = enabled, foreground = foreground, unlocked = unlocked)
}
