package app.boop.marmot

import app.boop.social.ffi.HostException
import app.boop.social.ffi.HostIdentityRequest
import app.boop.social.ffi.HostSigner
import app.boop.social.ffi.IdentityKind
import app.boop.social.ffi.SignEventRequest
import app.boop.social.ffi.SigningPurpose
import app.boop.social.ffi.SessionPolicy
import org.json.JSONObject
import kotlinx.coroutines.CancellationException

/** Native bridge from the independent Social FFI to this account's MDK signer. */
internal class SocialHostSigner(
  private val account: String,
  private val currentPolicy: () -> SocialPolicy,
  private val eligible: suspend (String) -> Boolean,
  private val signWithMdk: suspend (String, String) -> String,
  private val writeIdentity: (suspend (HostIdentityRequest) -> Unit)?,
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
      SigningPurpose.PUBLIC_EVENT -> kind in setOf(1, 6, 7, 16)
      SigningPurpose.PUBLIC_IDENTITY_STATE -> writeIdentity == null && kind in setOf(0, 3, 10000, 10002)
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

  override suspend fun identityOwned(account: String, generation: ULong, kind: IdentityKind): Boolean {
    authorize(account, generation)
    return writeIdentity != null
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
    try {
      authorize(request.account, request.generation)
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
