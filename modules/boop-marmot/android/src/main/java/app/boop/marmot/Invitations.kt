package app.boop.marmot

import dev.ipf.marmotkit.*

private fun planFailure(failure: AppInvitePlanMemberFailureFfi) = when (failure) {
  AppInvitePlanMemberFailureFfi.MissingKeyPackage -> "missing_key_package"
  AppInvitePlanMemberFailureFfi.ObsoleteKeyPackage -> "obsolete_key_package"
  AppInvitePlanMemberFailureFfi.InvalidKeyPackage -> "invalid_key_package"
  AppInvitePlanMemberFailureFfi.IncompatibleKeyPackage -> "incompatible_key_package"
  AppInvitePlanMemberFailureFfi.MissingInboxRoute -> "missing_inbox_route"
  AppInvitePlanMemberFailureFfi.DirectoryLookupIncomplete -> "incomplete"
  is AppInvitePlanMemberFailureFfi.EventTooLarge -> "too_large"
  AppInvitePlanMemberFailureFfi.NotGroupAdmin -> "not_group_admin"
  AppInvitePlanMemberFailureFfi.GroupTerminal -> "group_terminal"
  AppInvitePlanMemberFailureFfi.GroupUnavailable -> "group_unavailable"
  AppInvitePlanMemberFailureFfi.NoUsableRelay -> "no_usable_relay"
  AppInvitePlanMemberFailureFfi.MissingRequiredCapabilities -> "missing_required_capabilities"
  AppInvitePlanMemberFailureFfi.BlobUploadFailed -> "blob_upload_failed"
  AppInvitePlanMemberFailureFfi.StageFailed -> "stage_failed"
}

private fun deliveryWire(delivery: InviteDeliveryFfi): Document {
  val (status, reason) = when (val state = delivery.state) {
    InviteDeliveryStateFfi.Waiting -> "waiting" to null
    is InviteDeliveryStateFfi.Sending -> "sending" to state.lastProblem?.name?.lowercase()
    InviteDeliveryStateFfi.RelayAccepted -> "relay_accepted" to null
    is InviteDeliveryStateFfi.Undeliverable -> "undeliverable" to state.cause.name.lowercase()
    is InviteDeliveryStateFfi.Cancelled -> "cancelled" to state.reason.name.lowercase()
  }
  return mapOf(
    "account" to delivery.recipientHex, "status" to status, "reason" to reason,
    "devices" to delivery.deviceCount.toLong(), "accepted" to delivery.acceptedDeviceCount.toLong(),
    "createdMs" to (delivery.devices.maxOfOrNull { it.createdAt }?.toDouble() ?: 0.0) * 1000,
  )
}

internal suspend fun invitationReport(kit: Marmot, owner: String, group: String): Document {
  val plans = kit.invitePlans(owner, group)
  val latest = plans.maxByOrNull { it.createdAtMs }
  val pending = plans.filter { it.status == AppInvitePlanStatusFfi.ACTIVE || it === latest }.flatMap { plan ->
    plan.members.mapNotNull { member ->
      val status = when (member.status) {
        AppInvitePlanMemberStatusFfi.Pending -> plan.heldReason?.name?.lowercase() ?: "queued"
        AppInvitePlanMemberStatusFfi.InFlight -> plan.heldReason?.name?.lowercase() ?: "publishing"
        is AppInvitePlanMemberStatusFfi.Failed -> "failed"
        is AppInvitePlanMemberStatusFfi.Confirmed, AppInvitePlanMemberStatusFfi.AlreadyMember -> return@mapNotNull null
      }
      val failure = (member.status as? AppInvitePlanMemberStatusFfi.Failed)?.failure
      mapOf("account" to member.accountIdHex, "status" to status, "reason" to failure?.let(::planFailure),
        "createdMs" to plan.createdAtMs.toDouble())
    }
  }
  return mapOf(
    "active" to plans.any { it.status == AppInvitePlanStatusFfi.ACTIVE },
    "pending" to pending,
    "deliveries" to kit.inviteDeliveries(owner, group).map(::deliveryWire),
    "expired" to kit.expiredInvitations(owner, group).map {
      mapOf("id" to it.custodyId, "account" to it.inviteeAccountIdHex,
        "own" to it.isOwnDevice, "expiredAt" to it.availableUntil.toDouble())
    },
  )
}
