import Foundation

private func planFailure(_ failure: AppInvitePlanMemberFailureFfi) -> String {
  switch failure {
  case .eventTooLarge: return "too_large"
  case .directoryLookupIncomplete: return "incomplete"
  default: return wireName(failure)
  }
}

private func deliveryWire(_ delivery: InviteDeliveryFfi) -> Document {
  let status: String
  var reason: String?
  switch delivery.state {
  case .waiting: status = "waiting"
  case .sending(let problem):
    status = "sending"
    reason = problem.map { wireName($0) }
  case .relayAccepted: status = "relay_accepted"
  case .undeliverable(let cause):
    status = "undeliverable"
    reason = wireName(cause)
  case .cancelled(let cause):
    status = "cancelled"
    reason = wireName(cause)
  }
  return [
    "account": delivery.recipientHex, "status": status, "reason": bridgeValue(reason),
    "devices": Int(delivery.deviceCount), "accepted": Int(delivery.acceptedDeviceCount),
    "createdMs": Double(delivery.devices.map(\.createdAt).max() ?? 0) * 1000,
  ]
}

func invitationReport(_ kit: Marmot, _ owner: String, _ group: String) async throws -> Document {
  let plans = try await kit.invitePlans(accountRef: owner, groupIdHex: group)
  let latest = plans.max { $0.createdAtMs < $1.createdAtMs }
  let pending = plans.filter { $0.status == .active || $0.planId == latest?.planId }.flatMap { plan in
    plan.members.compactMap { member -> Document? in
      let status: String
      var reason: String?
      switch member.status {
      case .pending: status = plan.heldReason.map { wireName($0) } ?? "queued"
      case .inFlight: status = plan.heldReason.map { wireName($0) } ?? "publishing"
      case .failed(let failure):
        status = "failed"
        reason = planFailure(failure)
      case .confirmed, .alreadyMember: return nil
      }
      return ["account": member.accountIdHex, "status": status, "reason": bridgeValue(reason),
              "createdMs": Double(plan.createdAtMs)]
    }
  }
  let deliveries = try await kit.inviteDeliveries(accountRef: owner, groupIdHex: group)
  let expired = try await kit.expiredInvitations(accountRef: owner, groupIdHex: group)
  return [
    "active": plans.contains { $0.status == .active },
    "pending": pending,
    "deliveries": deliveries.map(deliveryWire),
    "expired": expired.map { row -> Document in
      ["id": row.custodyId, "account": row.inviteeAccountIdHex,
       "own": row.isOwnDevice, "expiredAt": Double(row.availableUntil)]
    },
  ]
}
