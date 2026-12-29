import AVFoundation
import BoopSocial
import ExpoModulesCore
import Darwin
import Foundation
import CryptoKit
import ImageIO
import UIKit


private func relayHealthDocument(_ health: AccountRelayHealthFfi) -> Document {
  return [
    "inboxList": wireName(health.inboxList),
    "rows": health.rows.map { row -> Document in
      ["url": row.url, "roles": row.roles.map { wireName($0) }, "state": wireName(row.state),
       "fault": bridgeValue(row.fault.map { wireName($0) }), "liveness": wireName(row.liveness),
       "checkedAtUnix": bridgeValue(row.checkedAtUnix.map { Double($0) }), "checking": row.checking,
       "lastHealthyUnix": bridgeValue(row.lastHealthyUnix.map { Double($0) }),
       "unhealthySinceUnix": bridgeValue(row.unhealthySinceUnix.map { Double($0) }),
       "consecutiveFailures": Int(row.consecutiveFailures),
       "capabilities": ["nip11Status": wireName(row.capabilities.nip11Status),
         "effectiveMaxEventBytes": bridgeValue(row.capabilities.effectiveMaxEventBytes.map { Double($0) }),
         "maxContentLength": bridgeValue(row.capabilities.maxContentLength.map { Double($0) }),
         "minPowDifficulty": bridgeValue(row.capabilities.minPowDifficulty.map { Int($0) }),
         "authRequired": row.capabilities.authRequired, "paymentRequired": row.capabilities.paymentRequired,
         "restrictedWrites": row.capabilities.restrictedWrites, "supportsNegentropy": row.capabilities.supportsNegentropy,
         "name": bridgeValue(row.capabilities.name), "software": bridgeValue(row.capabilities.software),
         "version": bridgeValue(row.capabilities.version)]]
    },
    "warnings": health.warnings.map { warning -> Document in
      ["kind": wireName(warning.kind), "severity": wireName(warning.severity), "relays": warning.relays,
       "actions": warning.actions.map { wireName($0) },
       "observedValue": bridgeValue(warning.observedValue.map { Double($0) }),
       "recommendedValue": bridgeValue(warning.recommendedValue.map { Double($0) }),
       "dismissed": warning.dismissed, "affectedRelaysFingerprint": warning.affectedRelaysFingerprint,
       "dismissedUntilUnix": bridgeValue(warning.dismissedUntilUnix.map { Double($0) })]
    },
    "highestSeverity": bridgeValue(health.highestSeverity.map { wireName($0) }),
    "fallsBackToDefaults": health.fallsBackToDefaults,
    "activeHighestSeverity": bridgeValue(health.activeHighestSeverity.map { wireName($0) })
  ]
}

private func relayRepairProposalDocument(_ proposal: RelayRepairProposalFfi) -> Document {
  func entry(_ value: RelayRepairEntryFfi) -> Document {
    ["url": value.url, "roles": value.roles.map { wireName($0) }, "reason": bridgeValue(value.reason.map { wireName($0) })]
  }
  func change(_ value: RelayRepairTagChangeFfi) -> Document {
    ["disposition": wireName(value.disposition), "url": bridgeValue(value.url), "rawFields": value.rawFields,
     "roles": value.roles.map { wireName($0) }, "reason": bridgeValue(value.reason.map { wireName($0) })]
  }
  return ["scope": wireName(proposal.scope), "mode": wireName(proposal.mode), "proposalId": proposal.proposalId,
          "baseInboxEventId": bridgeValue(proposal.baseInboxEventId), "baseNip65EventId": bridgeValue(proposal.baseNip65EventId),
          "baseInboxCreatedAt": bridgeValue(proposal.baseInboxCreatedAt.map { Double($0) }),
          "baseNip65CreatedAt": bridgeValue(proposal.baseNip65CreatedAt.map { Double($0) }),
          "inboxChanges": proposal.inboxChanges.map(change), "nip65Changes": proposal.nip65Changes.map(change),
          "adding": proposal.adding.map(entry), "removing": proposal.removing.map(entry), "retaining": proposal.retaining.map(entry)]
}

enum AccountTransitionOperation {
  case remove
  case signOut
  case wipe
  case release
  case cleanup
}

public final class BoopMarmotModule: Module {
  private let runtime = Runtime()
  private let socialLifecycleGate = SocialTransitionGate()
  private let socialBridge = SocialBridge()
  private let socialOwnerLock = NSLock()
  private var storedSocialOwner: SocialNativeOwner?
  private let uploadLock = NSLock()
  private let attachmentLock = NSLock()
  private let directoryLock = NSLock()
  private let historyLock = NSLock()
  private var accountAttachmentHistoryCursors: [String: (scope: String, cursor: AccountAttachmentCursor)] = [:]
  private enum SharedMediaCursor {
    case group(AttachmentHistoryCursor)
    case account(AccountAttachmentCursor)
  }
  private enum SharedMediaRead {
    case group(AttachmentPageReadFfi)
    case account(AccountAttachmentPageReadFfi)
  }
  private enum SharedMediaVersion {
    case group(String, AttachmentHistoryVersion)
    case account(AccountAttachmentVersion)
  }
  private var sharedMediaCursors: [String: (scope: String, cursor: SharedMediaCursor)] = [:]
  private var sharedMediaVersions: [String: (scope: String, version: SharedMediaVersion)] = [:]
  private let accountObservationLock = NSLock()
  private var accountObservations: [String: (account: String, events: EventsSubscription, task: Task<Void, Never>)] = [:]
  private struct Observation {
    let accountScoped: Bool
    var task: Task<Void, Error>?
  }
  private var observations: [String: Observation] = [:]
  private var attachmentAdmissions: [String: AttachmentCancellation] = [:]
  private var isForeground = true
  private var foregroundGeneration: UInt64 = 0

  private func timelineRowsAt(
    kit: Marmot,
    account: String,
    group: String,
    at: UInt64,
    targetIds: Set<String>,
    attachmentType: UInt32,
    search: String? = nil
  ) throws -> [String: TimelineMessageRecordFfi] {
    var found: [String: TimelineMessageRecordFfi] = [:]
    var before: UInt64?
    var beforeId: String?
    var pages = 0
    let exclusiveEnd = at < UInt64(Int64.max) ? at + 1 : nil
    while found.count < targetIds.count && pages < 4 {
      let query = TimelineMessageQueryFfi(groupIdHex: group, search: search, sender: nil,
        since: at, until: exclusiveEnd, attachmentType: attachmentType, searchWallClock: false,
        cursorGroupId: before == nil ? nil : group, before: before, beforeMessageId: beforeId,
        after: nil, afterMessageId: nil, limit: 200)
      let page = try kit.timelineMessages(accountRef: account, query: query)
      for row in page.messages where targetIds.contains(row.messageIdHex) { found[row.messageIdHex] = row }
      pages += 1
      guard page.hasMoreBefore, let oldest = page.messages.first else { break }
      before = oldest.timelineAt
      beforeId = oldest.messageIdHex
    }
    return found
  }

  private func historyTimestamp(_ value: Double?) throws -> UInt64? {
    guard let value else { return nil }
    guard value.isFinite, value >= 0, value.rounded(.towardZero) == value,
      let timestamp = UInt64(exactly: value) else { throw problem("InvalidHistoryRange") }
    return timestamp
  }

  private var uploads: [String: MediaFileTransferControlFfi] = [:]

  private func retireSocialOwner(_ account: String) async throws {
    try await existingSocialHost()?.retire(account: account)
    await socialBridge.retire(account: account)
  }

  public func definition() -> ModuleDefinition {
    Name("BoopMarmot")
    Events("onboardingProgress", "windowChanged", "windowClosed", "attachmentProgress", "directorySearchResults", "relayLiveness", "blockedUsers", "backupRestore", "accountEvent")
    AsyncFunction("socialActivate") { (account: String) async throws -> String in
      return try await socialProtocolCall {
        guard account.range(of: "^[0-9a-f]{64}$", options: .regularExpression) != nil else {
          throw problem("SocialInvalidArgument")
        }
        let session = try await self.activateSocialForNativeOwner(account: account)
        await self.socialBridge.install(session)
        return String(session.generation())
      }
    }
    AsyncFunction("socialSetAuthorization") { (generation: String, enabled: Bool, unlocked: Bool) async throws in
      try await socialProtocolCall {
        let session = try await self.socialBridge.session(generation)
        try await self.setSocialAuthorizationForNativeOwner(current: session, enabled: enabled, unlocked: unlocked)
        if !enabled || !unlocked { await self.socialBridge.revokeMedia(generation) }
      }
    }
    AsyncFunction("socialRequestNotificationPermission") { (generation: String) async throws -> Bool in
      try await socialProtocolCall {
        let session = try await self.socialBridge.session(generation)
        _ = try await session.actionJson(
          requestJson: "{\"kind\":\"notification_device_alerts\"}",
          cancellation: SocialCancellation()
        )
        return try await requestSocialNotificationAuthorization()
      }
    }
    AsyncFunction("socialConfigureRelays") { (generation: String, relays: [[String: Any]]) async throws in
      try await socialProtocolCall {
        let session = try await self.socialBridge.session(generation)
        let config = try relays.map { relay -> RelayConfig in
          guard let url = relay["url"] as? String,
            let read = relay["read"] as? Bool,
            let write = relay["write"] as? Bool,
            let discovery = relay["discovery"] as? Bool else { throw problem("SocialInvalidArgument") }
          return RelayConfig(url: url, read: read, write: write, discovery: discovery)
        }
        try await session.configureRelays(relays: config)
        try await session.configureNotificationRelays(relays: Array(config.lazy.filter(\.read).map(\.url).prefix(2)))
      }
    }
    AsyncFunction("socialRelayConnectionStatuses") { (generation: String) async throws -> [[String: Any]] in
      try await socialProtocolCall {
        let session = try await self.socialBridge.session(generation)
        return try await session.relayConnectionStatuses().map {
          ["url": $0.url, "connected": $0.connected]
        }
      }
    }
    AsyncFunction("socialReconnectRelay") { (generation: String, url: String) async throws in
      try await socialProtocolCall {
        let session = try await self.socialBridge.session(generation)
        try await session.socialReconnectRelay(url: url)
      }
    }
    AsyncFunction("relayCheckHealth") { (account: String, url: String, cancellationId: String) async throws -> [String: Any] in
      try await socialProtocolCall {
        guard account.range(of: "^[0-9a-f]{64}$", options: .regularExpression) != nil else {
          throw problem("SocialInvalidArgument")
        }
        let token = try await self.socialBridge.begin(cancellationId)
        defer { Task { await self.socialBridge.end(cancellationId) } }
        try await self.socialBridge.validateCancellation(cancellationId, token: token)
        try await self.withSigner(account) { _ in () }
        try await self.socialBridge.validateCancellation(cancellationId, token: token)
        let health = try await relayCheckHealth(url: url, cancellation: token)
        try await self.socialBridge.validateCancellation(cancellationId, token: token)
        var result: [String: Any] = [
          "connectivity": health.connectivity,
          "protocol": health.protocol,
        ]
        result["latencyMs"] = health.latencyMs.map { NSNumber(value: $0) as Any } ?? NSNull()
        return result
      }
    }
    AsyncFunction("socialRetire") { (generation: String) async throws in
      try await socialProtocolCall {
        let session = try await self.socialBridge.session(generation)
        session.invalidate()
        await self.socialBridge.retire(generation)
        try await self.existingSocialHost()?.retire(account: session.account())
      }
    }
    AsyncFunction("socialOpenFeed") { (generation: String, sourceJson: String, size: Int, cancellationId: String) async throws -> Document in
      return try await socialProtocolCall {
        guard (1...40).contains(size), sourceJson.utf8.count <= 32_768, sourceJson.first == "{" else {
          throw problem("SocialInvalidArgument")
        }
        let session = try await self.socialBridge.session(generation)
        let accessEpoch = try await self.socialBridge.mediaEpoch(for: generation)
        let token = try await self.socialBridge.begin(cancellationId)
        defer { Task { await self.socialBridge.end(cancellationId) } }
        let window = try await session.openBrowsingFeed(sourceJson: sourceJson, size: UInt32(size), cancellation: token)
        return try await self.socialBridge.opened(
          generation, window: window, epoch: accessEpoch, cancellationId: cancellationId, token: token
        )
      }
    }
    AsyncFunction("socialOpenThread") { (generation: String, targetJson: String, size: Int, cancellationId: String) async throws -> Document in
      return try await socialProtocolCall {
        guard (1...80).contains(size), targetJson.utf8.count <= 32_768, targetJson.first == "{" else {
          throw problem("SocialInvalidArgument")
        }
        let session = try await self.socialBridge.session(generation)
        let accessEpoch = try await self.socialBridge.mediaEpoch(for: generation)
        let token = try await self.socialBridge.begin(cancellationId)
        defer { Task { await self.socialBridge.end(cancellationId) } }
        let window = try await session.openBrowsingThread(targetJson: targetJson, size: UInt32(size), cancellation: token)
        return try await self.socialBridge.opened(
          generation, window: window, epoch: accessEpoch, cancellationId: cancellationId, token: token
        )
      }
    }
    AsyncFunction("socialWindowSnapshot") { (generation: String, id: String) async throws -> String in
      return try await socialProtocolCall {
        let accessEpoch = try await self.socialBridge.mediaEpoch(for: generation)
        let window = try await self.socialBridge.window(generation, id: id)
        let snapshot = try window.snapshotJson()
        _ = try await self.socialBridge.window(generation, id: id)
        try await self.socialBridge.validate(generation, epoch: accessEpoch)
        return snapshot
      }
    }
    AsyncFunction("socialWindowObserve") { (generation: String, id: String, revisionGeneration: String, sequence: String, cancellationId: String) async throws -> String in
      return try await socialProtocolCall {
        let accessEpoch = try await self.socialBridge.mediaEpoch(for: generation)
        let window = try await self.socialBridge.window(generation, id: id)
        let revision = try socialRevision(revisionGeneration, sequence)
        let token = try await self.socialBridge.begin(cancellationId)
        defer { Task { await self.socialBridge.end(cancellationId) } }
        let update = try await window.observeJson(after: revision, cancellation: token)
        _ = try await self.socialBridge.window(generation, id: id)
        try await self.socialBridge.validate(generation, epoch: accessEpoch, cancellationId: cancellationId, token: token)
        return update
      }
    }
    AsyncFunction("socialWindowCommand") { (generation: String, id: String, command: String, revisionGeneration: String, sequence: String, target: String?) async throws -> Document in
      return try await socialProtocolCall {
        let accessEpoch = try await self.socialBridge.mediaEpoch(for: generation)
        let window = try await self.socialBridge.window(generation, id: id)
        let revision = try socialRevision(revisionGeneration, sequence)
        let result: Document
        switch command {
        case "next": result = ["revision": socialRevisionDocument(try await window.loadNext(revision: revision)), "target": NSNull()]
        case "previous": result = ["revision": socialRevisionDocument(try await window.loadPrevious(revision: revision)), "target": NSNull()]
        case "refresh": result = ["revision": socialRevisionDocument(try await window.refresh(revision: revision)), "target": NSNull()]
        case "anchor":
          guard let target else { throw problem("SocialInvalidArgument") }
          result = ["revision": socialRevisionDocument(try await window.setAnchor(revision: revision, id: target)), "target": NSNull()]
        case "order_replies":
          let order: ReplyOrder
          switch target {
          case "newest": order = .newest
          case "popular": order = .popular
          case "private": order = .private
          default: throw problem("SocialInvalidArgument")
          }
          let next = try await window.orderReplies(revision: revision, order: order)
          result = ["revision": socialRevisionDocument(next), "target": NSNull()]
        case "private_older", "private_newer":
          guard let target else { throw problem("SocialInvalidArgument") }
          let next = try await window.pagePrivateReplies(revision: revision, id: target, older: command == "private_older")
          result = ["revision": socialRevisionDocument(next), "target": NSNull()]
        case "reveal":
          guard let target else { throw problem("SocialInvalidArgument") }
          let navigation = try await window.revealReply(revision: revision, eventId: target)
          result = ["revision": socialRevisionDocument(navigation.revision), "target": socialNullable(navigation.target)]
        case "jump":
          let navigation = try await window.jumpToStart(revision: revision)
          result = ["revision": socialRevisionDocument(navigation.revision), "target": socialNullable(navigation.target)]
        default: throw problem("SocialInvalidArgument")
        }
        _ = try await self.socialBridge.window(generation, id: id)
        try await self.socialBridge.validate(generation, epoch: accessEpoch)
        return result
      }
    }
    AsyncFunction("socialBrowse") { (generation: String, requestJson: String, cancellationId: String) async throws -> String in
      return try await socialProtocolCall {
        guard requestJson.utf8.count <= 65_536, requestJson.first == "{" else { throw problem("SocialInvalidArgument") }
        let session = try await self.socialBridge.session(generation)
        let accessEpoch = try await self.socialBridge.mediaEpoch(for: generation)
        let token = try await self.socialBridge.begin(cancellationId)
        defer { Task { await self.socialBridge.end(cancellationId) } }
        let result = try await session.browseJson(requestJson: requestJson, cancellation: token)
        try await self.socialBridge.validate(generation, epoch: accessEpoch, cancellationId: cancellationId, token: token)
        return result
      }
    }
    AsyncFunction("socialAction") { (generation: String, requestJson: String, cancellationId: String) async throws -> String in
      return try await socialProtocolCall {
        guard requestJson.utf8.count <= 65_536, requestJson.first == "{" else { throw problem("SocialInvalidArgument") }
        let session = try await self.socialBridge.session(generation)
        let accessEpoch = try await self.socialBridge.mediaEpoch(for: generation)
        let token = try await self.socialBridge.begin(cancellationId)
        defer { Task { await self.socialBridge.end(cancellationId) } }
        let result = try await session.actionJson(requestJson: requestJson, cancellation: token)
        try await self.socialBridge.validate(generation, epoch: accessEpoch, cancellationId: cancellationId, token: token)
        return result
      }
    }
    AsyncFunction("socialUploadAttachment") { (generation: String, uri: String, mime: String, server: String, cancellationId: String) async throws -> String in
      return try await socialProtocolCall {
        guard uri.utf8.count <= 4_096, (1...256).contains(mime.utf8.count),
          (1...2_048).contains(server.utf8.count) else { throw problem("SocialInvalidArgument") }
        let session = try await self.socialBridge.session(generation)
        let accessEpoch = try await self.socialBridge.mediaEpoch(for: generation)
        let token = try await self.socialBridge.begin(cancellationId)
        defer { Task { await self.socialBridge.end(cancellationId) } }

        let file = try socialPickerFile(uri)
        let descriptor = file.path.withCString { Darwin.open($0, O_RDONLY | O_NOFOLLOW) }
        guard descriptor >= 0 else { throw problem("SocialUnsafeMedia") }
        var metadata = stat()
        guard fstat(descriptor, &metadata) == 0,
          (metadata.st_mode & mode_t(S_IFMT)) == mode_t(S_IFREG),
          metadata.st_size > 0 else {
          close(descriptor)
          throw problem("SocialInvalidMedia")
        }
        let input = FileHandle(fileDescriptor: descriptor, closeOnDealloc: true)
        defer { try? input.close() }
        guard metadata.st_size <= 256 * 1024 * 1024 else { throw problem("SocialMediaTooLarge") }
        try await self.socialBridge.validate(generation, epoch: accessEpoch, cancellationId: cancellationId, token: token)
        let source = try await session.beginPublicMediaUpload(cancellation: token)
        defer { source.release() }

        var uploaded = 0
        var offset: UInt64 = 0
        while true {
          let chunk = try input.read(upToCount: 1024 * 1024) ?? Data()
          if chunk.isEmpty { break }
          uploaded += chunk.count
          guard uploaded <= 256 * 1024 * 1024 else { throw problem("SocialMediaTooLarge") }
          try await self.socialBridge.validate(generation, epoch: accessEpoch, cancellationId: cancellationId, token: token)
          let nextOffset = try await session.appendPublicMedia(
            source: source, offset: offset, bytes: Array(chunk), cancellation: token
          )
          guard nextOffset == UInt64(uploaded) else { throw problem("SocialNativeFailure") }
          offset = nextOffset
        }
        guard uploaded > 0 else { throw problem("SocialInvalidMedia") }
        try await self.socialBridge.validate(generation, epoch: accessEpoch, cancellationId: cancellationId, token: token)
        let result = try await session.uploadAttachmentJson(
          source: source, server: server, mime: mime, cancellation: token
        )
        try await self.socialBridge.validate(generation, epoch: accessEpoch, cancellationId: cancellationId, token: token)
        return result
      }
    }
    AsyncFunction("socialOpenMedia") { (generation: String, attachmentJson: String, cancellationId: String) async throws -> Document in
      return try await socialProtocolCall {
        guard attachmentJson.utf8.count <= 32_768, attachmentJson.first == "{" else { throw problem("SocialInvalidArgument") }
        let session = try await self.socialBridge.session(generation)
        let mediaEpoch = try await self.socialBridge.mediaEpoch(for: generation)
        let token = try await self.socialBridge.begin(cancellationId)
        defer { Task { await self.socialBridge.end(cancellationId) } }
        let download = try await session.downloadBrowsingMedia(attachmentJson: attachmentJson, cancellation: token)
        do {
          _ = try await self.socialBridge.session(generation)
          return try await self.socialBridge.registerMedia(
            generation, epoch: mediaEpoch, download: download,
            cancellationId: cancellationId, token: token
          )
        } catch {
          download.release()
          throw error
        }
      }
    }
    AsyncFunction("socialCloseMedia") { (generation: String, id: String) async throws in
      try await socialProtocolCall { try await self.socialBridge.closeMedia(generation, id: id) }
    }
    AsyncFunction("socialWindowActivity") { (generation: String, id: String, activity: String, visibleIds: [String]) async throws in
      try await socialProtocolCall {
        let window = try await self.socialBridge.window(generation, id: id)
        let mode: WindowActivity
        switch activity {
        case "suspended": mode = .suspended
        case "preparing": mode = .preparing
        case "visible": mode = .visible
        case "focused": mode = .focused
        default: throw problem("SocialInvalidArgument")
        }
        try window.setActivity(activity: mode, visiblePostIds: visibleIds)
      }
    }
    AsyncFunction("socialCloseWindow") { (generation: String, id: String) async throws in
      try await socialProtocolCall {
        try await self.socialBridge.close(generation, id: id)
      }
    }
    AsyncFunction("socialCancel") { (cancellationId: String) async throws in
      try await socialProtocolCall {
        await self.socialBridge.cancel(cancellationId)
      }
    }
    OnAppEntersBackground {
      self.directoryLock.withLock { self.observations.values.filter { !$0.accountScoped }.forEach { $0.task?.cancel() } }
      let (pending, generation) = self.attachmentLock.withLock { () -> ([AttachmentCancellation], UInt64) in
        self.isForeground = false
        self.foregroundGeneration &+= 1
        return (Array(self.attachmentAdmissions.values), self.foregroundGeneration)
      }
      Task {
        try? await self.existingSocialHost()?.setForeground(false, generation: generation)
        await self.socialBridge.revokeCurrentMedia()
      }
      Task {
        await self.runtime.discardImport()
        for attempt in pending { await attempt.cancel() }
      }
    }
    OnAppBecomesActive {
      let generation = self.attachmentLock.withLock {
        self.isForeground = true
        self.foregroundGeneration &+= 1
        return self.foregroundGeneration
      }
      Task { try? await self.existingSocialHost()?.setForeground(true, generation: generation) }
    }

    AsyncFunction("listAccounts") { (general: [String], discovery: [String], origin: String?) async throws -> [Document] in
      try await self.socialLifecycleGate.withLock {
        let accounts = try await protocolCall {
          try await self.runtime.listAccounts(general: general, discovery: discovery, origin: origin)
        }
        await self.recoverPendingSocialCleanup(existingAccounts: Set(accounts.compactMap { $0["key"] as? String }))
        return accounts
      }
    }
    AsyncFunction("startAccountEvents") { (subscriptionId: String, account: String) async throws in
      try await self.startAccountEvents(subscriptionId, account)
    }
    AsyncFunction("stopAccountEvents") { (subscriptionId: String) async in
      await self.stopAccountEvents(subscriptionId)
    }
    AsyncFunction("prepareIdentityImport") { (token: String, input: String, password: String) async throws -> String in
      try await protocolCall {
        let generation = self.attachmentLock.withLock { self.isForeground ? self.foregroundGeneration : nil }
        guard let generation else { throw problem("AccountClosed") }
        let key = try await self.runtime.prepareImport(token: token, input: input, password: password)
        guard self.attachmentLock.withLock({ self.isForeground && self.foregroundGeneration == generation }) else {
          await self.runtime.discardImport(token: token)
          throw problem("AccountClosed")
        }
        return key
      }
    }
    AsyncFunction("discardIdentityImport") { (token: String) async in
      await self.runtime.discardImport(token: token)
    }
    AsyncFunction("accountSetupDestinations") { (token: String?, declared: [String], selected: [String], selectedOnly: Bool) async throws -> [Document] in
      try await protocolCall {
        try await self.runtime.setupDestinations(token: token, declared: declared, selected: selected, selectedOnly: selectedOnly)
      }
    }
    AsyncFunction("installAccount") { (token: String?, name: String?, about: String?, general: [String], inbox: [String], discovery: [String], selectedRelaysOnly: Bool) async throws -> String in
      try await self.socialLifecycleGate.withLock {
        try await protocolCall {
          guard self.attachmentLock.withLock({ self.isForeground }) else { throw problem("AccountClosed") }
          return try await self.runtime.install(token: token, name: name, about: about, general: general, inbox: inbox, discovery: discovery, selectedRelaysOnly: selectedRelaysOnly)
        }
      }
    }
    AsyncFunction("accountOnboarding") { (key: String, action: String, step: String?, revision: String?, epoch: String?, progressId: String?) async throws -> Document? in
      try await protocolCall {
        let progress: (@Sendable (String) -> Void)?
        if let progressId {
          progress = { [weak self] step in
            self?.sendEvent("onboardingProgress", ["id": progressId, "step": step])
          }
        } else { progress = nil }
        return try await self.runtime.onboarding(key: key, action: action, step: step, revision: revision, epoch: epoch, progress: progress)
      }
    }
    AsyncFunction("selectSigner") { (key: String) async throws -> Document in
      try await protocolCall { try await self.runtime.selectSigner(key) }
    }
    AsyncFunction("readProfiles") { (owner: String, keys: [String]) async throws -> [Document] in
      try await self.withSigner(owner) { kit in
        try kit.cachedIdentityProjections(accountIdHexes: keys).compactMap(projectProfile)
      }
    }
    AsyncFunction("refreshProfiles") { (owner: String, keys: [String], hints: [String]) async throws -> [Document] in
      try await self.withSigner(owner) { kit in
        if keys.count == 1, let key = keys.first, !hints.isEmpty, try !kit.accountSelectedRelaysOnly(accountRef: owner) {
          try await kit.refreshProfile(accountIdHex: key, relays: hints)
          return try kit.cachedIdentityProjections(accountIdHexes: keys).compactMap(projectProfile)
        }
        return try await kit.refreshProfiles(accountRef: owner, accountIdHexes: keys).compactMap(projectProfile)
      }
    }
    AsyncFunction("updatePublicProfile") { (owner: String, fields: [String: String]) async throws in
      try await self.withSigner(owner) { kit in
        _ = try await kit.updateUserProfileUsingAccountRelays(accountRef: owner, edits: fields)
      }
    }
    Function("decodeIdentityReference") { (reference: String) -> Document? in
      referenceDocument(reference, .identity)
    }
    AsyncFunction("cachedDirectorySearch") { (owner: String, query: String) async throws -> [Document] in
      try await self.withSigner(owner) { try $0.searchCachedUsers(accountIdHex: owner, query: query, limit: 48).map(searchResultDocument) }
    }
    Function("prepareObservation") { (id: String, accountScoped: Bool) -> Bool in
      self.directoryLock.withLock {
        guard self.observations.count < 8, self.observations.index(forKey: id) == nil else { return false }
        self.observations[id] = Observation(accountScoped: accountScoped)
        return true
      }
    }
    AsyncFunction("searchDirectory") { (owner: String, id: String, query: String) async throws in
      try await self.withObservation(id) {
        let search = try await self.withSigner(owner) {
          try await $0.searchUsers(accountIdHex: owner, query: query, radiusStart: 0, radiusEnd: 2)
        }
        while let update = try await search.nextUpdateCancellable() {
          try Task.checkCancellation()
          if case .error = update.trigger { continue }
          let rows = (update.newResults + update.updatedResults).prefix(48).map(searchResultDocument)
          if !rows.isEmpty {
            try await self.withSigner(owner) { _ in () }
            self.sendEvent("directorySearchResults", ["id": id, "rows": rows])
          }
        }
      }
    }
    Function("cancelObservation") { (id: String) in
      self.directoryLock.withLock { self.observations.removeValue(forKey: id)?.task?.cancel() }
    }
    AsyncFunction("requestAvatarAssets") { (owner: String, targets: [String]) async throws -> [Document] in
      try await self.withAccount(owner) { try await $0.requestAvatarAssets(accountRef: $1, targets: targets).map(avatarDocument) }
    }
    AsyncFunction("readAvatarAssets") { (owner: String, references: [String]) async throws -> [Document] in
      try await self.withAccount(owner) { kit, account in
        try await kit.readAvatarAssets(accountRef: account, references: references, maxBytes: 4 * 1024 * 1024).map { asset in
          let uri = asset.mediaType.flatMap { mime -> String? in
            guard !asset.bytes.isEmpty,
              ["image/jpeg", "image/png", "image/webp", "image/gif"].contains(mime) else { return nil }
            return "data:\(mime);base64,\(asset.bytes.base64EncodedString())"
          }
          return ["reference": asset.reference, "revision": String(asset.contentRevision),
                  "availability": wireName(asset.availability), "deferred": asset.deferred, "uri": bridgeValue(uri)]
        }
      }
    }
    AsyncFunction("clearMarmotAvatarCache") { (owner: String) async throws in
      try await self.withSigner(owner) { try await $0.clearAvatarCache(accountRef: owner) }
    }
    AsyncFunction("accountNetworkReady") { (key: String) async throws -> Bool in
      try await self.withSigner(key) { try $0.accountSetupReadiness(accountRef: key) == .networkReady }
    }
    AsyncFunction("removeAccount") { (key: String) async throws in
      try await self.socialLifecycleGate.withLock {
        try await protocolCall {
          try await self.runtime.beginAccountTransition(key, operation: .remove)
          do {
            try self.markPendingSocialCleanup(key)
            try await self.retireSocialOwner(key)
            try await self.runtime.remove(key)
            try await self.cleanupSocialAccount(key)
            await self.runtime.endAccountTransition(key)
          } catch {
            await self.runtime.endAccountTransition(key)
            throw error
          }
        }
      }
    }
    AsyncFunction("retrySocialCleanup") { (key: String) async throws in
      try await self.socialLifecycleGate.withLock {
        try await protocolCall {
          try await self.runtime.beginAccountTransition(key, operation: .cleanup)
          do {
            try await self.cleanupSocialAccount(key)
            await self.runtime.endAccountTransition(key)
          } catch {
            await self.runtime.endAccountTransition(key)
            throw error
          }
        }
      }
    }
    AsyncFunction("signOutAccount") { (key: String, deleteKeyPackages: Bool) async throws -> Document in
      try await socialLifecycleGate.withLock {
        try await protocolCall {
          try await self.runtime.beginAccountTransition(key, operation: .signOut)
          do {
            try await self.retireSocialOwner(key)
            let outcome = try await self.runtime.signOut(key, deleteKeyPackages: deleteKeyPackages)
            await self.stopAccountEvents(for: key)
            await self.runtime.endAccountTransition(key)
            return signOutOutcomeWire(outcome)
          } catch {
            await self.runtime.endAccountTransition(key)
            throw error
          }
        }
      }
    }
    AsyncFunction("signOutAndWipeAccount") { (key: String) async throws -> Document in
      try await socialLifecycleGate.withLock {
        try await protocolCall {
          try await self.runtime.beginAccountTransition(key, operation: .wipe)
          do {
            try self.markPendingSocialCleanup(key)
            try await self.retireSocialOwner(key)
            let outcome = try await self.runtime.signOutAndWipe(key)
            let socialCleanup: Document
            if outcome.localCleanup.completed {
              do {
                try await self.cleanupSocialAccount(key)
                socialCleanup = ["completed": true, "reason": NSNull()]
              } catch {
                socialCleanup = ["completed": false, "reason": "SocialCleanupFailedAfterAccountRemoval"]
              }
            } else {
              socialCleanup = ["completed": false, "reason": "MarmotCleanupIncomplete"]
            }
            await self.stopAccountEvents(for: key)
            var wire = wipeOutcomeWire(outcome)
            wire["socialCleanup"] = socialCleanup
            await self.runtime.endAccountTransition(key)
            return wire
          } catch {
            await self.runtime.endAccountTransition(key)
            throw error
          }
        }
      }
    }
    AsyncFunction("resumeAccountSetup") { () async throws in
      try await protocolCall { try await self.runtime.resumeSetup() }
    }
    AsyncFunction("signInAccount") { (key: String) async throws in
      try await protocolCall { try await self.runtime.signIn(key) }
    }
    AsyncFunction("releaseSignerAccount") { (key: String) async throws in
      try await socialLifecycleGate.withLock {
        try await protocolCall {
          try await self.runtime.beginAccountTransition(key, operation: .release)
          do {
            try await self.retireSocialOwner(key)
            try await self.runtime.releaseSigner(key)
            await self.runtime.endAccountTransition(key)
          } catch {
            await self.runtime.endAccountTransition(key)
            throw error
          }
        }
      }
    }
    AsyncFunction("openAccount") { (key: String, general: [String], discovery: [String], mediaOrigin: String?, chatRead: [String]?) async throws -> String in
      try await self.socialLifecycleGate.withLock {
        try await protocolCall { try await self.runtime.open(key: key, general: general, discovery: discovery, mediaOrigin: mediaOrigin, chatRead: chatRead) }
      }
    }
    AsyncFunction("signNostrEvent") { (key: String, event: String) async throws -> String in
      try await self.withSigner(key) { try await $0.signNostrEvent(accountRef: key, unsignedJson: event) }
    }
    AsyncFunction("nostrCipher") { (key: String, peer: String, value: String, nip44: Bool, encrypt: Bool) async throws -> String in
      try await self.withSigner(key) { try await $0.nostrCipher(accountRef: key, peer: peer, content: value, nip44: nip44, encrypt: encrypt) }
    }
    AsyncFunction("exportIdentity") { (key: String, password: String?) async throws -> String in
      try await self.withSigner(key) { kit in
        if let password { return try kit.exportEncryptedSecretKey(accountRef: key, passphrase: password) }
        return try kit.revealNsec(accountRef: key)
      }
    }
    AsyncFunction("closeAccount") { (owner: String, pauseMessaging: Bool) async throws in
      try await protocolCall { try await self.closeAccount(owner: owner, pauseMessaging: pauseMessaging) }
    }
    AsyncFunction("shutdownRuntime") { () async throws in
      try await protocolCall { try await self.closeAccount(closeRuntime: true) }
    }
    AsyncFunction("catchUp") { (owner: String) async throws in
      try await self.withAccount(owner) { kit, _ in
        let events = try await kit.subscribeNotificationEvents()
        let catchUpId = try await kit.catchUpAccountsWithId()
        try await withThrowingTaskGroup(of: Void.self) { group in
          defer { group.cancelAll() }
          group.addTask {
            while let event = try await events.nextEventCancellable() {
              if case .drainedThrough(let completedId) = event, completedId == catchUpId {
                return
              }
            }
            throw problem("CatchUpCompletionUnavailable")
          }
          group.addTask {
            try await Task.sleep(nanoseconds: 30_000_000_000)
            throw problem("CatchUpCompletionUnavailable")
          }
          try await group.next()
        }
      }
    }
    AsyncFunction("nextRetentionSweepDue") { (owner: String, nowMs: Double) async throws -> Document in
      try await self.withAccount(owner) { kit, _ in
        let due = try await kit.nextRetentionSweepDue(accountRef: owner, nowMs: UInt64(max(0, nowMs)))
        return ["dueAtMs": bridgeValue(due.dueAtMs.map { Double($0) })]
      }
    }
    AsyncFunction("sweepExpiredRetention") { (owner: String, nowMs: Double) async throws in
      try await self.withAccount(owner) { kit, _ in
        let report = try await kit.sweepExpiredRetention(accountRef: owner, nowMs: UInt64(max(0, nowMs)))
        if report.groups.contains(where: { $0.status == .failed }) { throw problem("RetentionSweepFailed") }
      }
    }
    AsyncFunction("notifyConnectivityRestored") { (owner: String) async throws in
      try await self.withAccount(owner) { kit, _ in try await kit.notifyConnectivityRestored() }
    }
    AsyncFunction("accountRelayLists") { (key: String) async throws -> Document in
      try await self.withSigner(key) { kit in
        let lists = try kit.accountRelayLists(accountRef: key)
        let general = try kit.accountNip65Relays(accountRef: key)
        let inbox = lists.inbox.relays
        let allowed = kit.classifyRelayEndpoints(endpoints: general + inbox)
          .filter { $0.policy == .allowed }.map(\.endpoint)
        return ["general": general, "write": lists.nip65.relays, "inbox": inbox,
          "bootstrap": lists.bootstrapRelays, "allowed": allowed, "retiredHosts": kit.retiredRelayHosts()]
      }
    }
    AsyncFunction("accountRelayHealth") { (key: String, check: Bool) async throws -> Document in
      try await self.withAccount(key) { kit, account in
        let health = if check {
          try await kit.checkAccountRelays(accountRef: account)
        } else {
          try await kit.accountRelayHealth(accountRef: account)
        }
        return relayHealthDocument(health)
      }
    }
    AsyncFunction("accountSelectedRelaysOnly") { (key: String) async throws -> Bool in
      try await self.withSigner(key) { try $0.accountSelectedRelaysOnly(accountRef: key) }
    }
    AsyncFunction("setAccountSelectedRelaysOnly") { (key: String, selected: Bool) async throws in
      try await self.withSigner(key) { try $0.setAccountSelectedRelaysOnly(accountRef: key, selectedRelaysOnly: selected) }
    }
    AsyncFunction("dismissRelayWarning") { (key: String, kind: String, fingerprint: String) async throws -> Document in
      try await self.withSigner(key) { kit in
        let warning: RelayWarningKindFfi
        switch kind {
        case "inbox_list_empty": warning = .inboxListEmpty
        case "no_allowed_inbox_relay": warning = .noAllowedInboxRelay
        case "inbox_relays_not_allowed": warning = .inboxRelaysNotAllowed
        case "single_inbox_relay": warning = .singleInboxRelay
        case "inbox_relay_failing": warning = .inboxRelayFailing
        case "too_many_inbox_relays": warning = .tooManyInboxRelays
        case "too_many_relays": warning = .tooManyRelays
        case "inbox_relay_unreachable": warning = .inboxRelayUnreachable
        case "all_inbox_relays_unreachable": warning = .allInboxRelaysUnreachable
        case "nip65_relay_unreachable": warning = .nip65RelayUnreachable
        case "nip65_relays_not_allowed": warning = .nip65RelaysNotAllowed
        case "relay_event_limit_too_small": warning = .relayEventLimitTooSmall
        case "inbox_relay_restricts_senders": warning = .inboxRelayRestrictsSenders
        case "relay_requires_high_pow": warning = .relayRequiresHighPow
        default: throw problem("InvalidRelayWarning")
        }
        return relayHealthDocument(try await kit.dismissRelayWarning(accountRef: key, kind: warning, affectedRelaysFingerprint: fingerprint))
      }
    }
    AsyncFunction("clearDismissedRelayWarnings") { (key: String) async throws -> Document in
      relayHealthDocument(try await self.withSigner(key) { try await $0.clearDismissedRelayWarnings(accountRef: key) })
    }
    AsyncFunction("proposeRelayRepair") { (key: String) async throws -> Document in
      try await self.withAccount(key) { kit, account in
        let proposal = try await kit.proposeRelayRepair(accountRef: account, scope: .all)
        try await self.runtime.rememberRepair(account, proposal)
        return relayRepairProposalDocument(proposal)
      }
    }
    AsyncFunction("applyRelayRepair") { (key: String, id: String) async throws -> Document in
      try await self.withAccount(key) { kit, account in
        let proposal = try await self.runtime.takeRepair(account, id: id)
        let outcome = try await kit.applyRelayRepair(accountRef: account, proposal: proposal)
        return ["inboxPublished": outcome.inboxPublished, "nip65Published": outcome.nip65Published,
          "inboxError": bridgeValue(outcome.inboxError), "nip65Error": bridgeValue(outcome.nip65Error),
          "health": relayHealthDocument(outcome.health)]
      }
    }
    AsyncFunction("refreshAccountRelayLists") { (key: String, urls: [String]) async throws in
      try await self.withSigner(key) { kit in _ = try await kit.refreshUserRelayLists(accountIdHex: key, relays: urls) }
    }
    AsyncFunction("classifyRelays") { (key: String, urls: [String]) async throws -> [String] in
      try await self.withSigner(key) { kit in
        kit.classifyRelayEndpoints(endpoints: urls).map { wireName($0.policy) }
      }
    }
    AsyncFunction("setAccountRelays") { (key: String, inbox: Bool, urls: [String], bootstrap: [String]) async throws in
      try await self.withSigner(key) { kit in
        if inbox { _ = try await kit.setAccountInboxRelays(accountRef: key, relays: urls, bootstrapRelays: bootstrap) }
        else { _ = try await kit.setAccountNip65Relays(accountRef: key, relays: urls, bootstrapRelays: bootstrap) }
      }
    }
    AsyncFunction("reconnectMarmotRelay") { (owner: String, url: String) async throws in
      try await self.withAccount(owner) { kit, key in _ = try await kit.reconnectRelay(accountRef: key, url: url) }
    }
    AsyncFunction("watchRelayLiveness") { (key: String, id: String) async throws in
      try await self.withObservation(id) {
        let stream = try await self.withSigner(key) { try await $0.subscribeRelayLiveness(accountRef: key) }
        defer { stream.cancel() }
        func emit(_ rows: [RelayLivenessFfi]) async throws {
          try await self.withSigner(key) { _ in () }
          self.sendEvent("relayLiveness", ["id": id, "rows": rows.map { row -> Document in
            ["url": row.url, "status": wireName(row.status), "lastError": bridgeValue(row.lastError),
             "lastAttempt": bridgeValue(row.lastAttemptUnix.map { Double($0) })]
          }])
        }
        try Task.checkCancellation()
        try await emit(stream.snapshot())
        while let rows = try await withTaskCancellationHandler(operation: { try await stream.next() }, onCancel: { stream.cancel() }) {
          try Task.checkCancellation()
          try await emit(rows)
        }
      }
    }
    AsyncFunction("backupState") { (owner: String) async throws -> Document in
      try await self.withAccount(owner) { kit, account in
        let settings = try await kit.backupSettings(accountRef: account)
        let restore = try await kit.backupRestoreStatus(accountRef: account)
        return backupDocument(settings, restore)
      }
    }
    AsyncFunction("watchBackupRestore") { (owner: String, id: String) async throws in
      try await self.withObservation(id) {
        let stream = try await self.withSigner(owner, foreground: false) {
          try await $0.watchBackupRestore(accountRef: owner)
        }
        func emit(_ restore: BackupRestoreStatusFfi) async throws {
          try Task.checkCancellation()
          let settings = try await self.withSigner(owner, foreground: false) {
            try await $0.backupSettings(accountRef: owner)
          }
          self.sendEvent("backupRestore", ["id": id, "rows": backupDocument(settings, restore)])
        }
        try Task.checkCancellation()
        guard let initial = stream.snapshot() else { throw problem("BackupRestoreUnavailable") }
        try await emit(initial)
        while let status = try await stream.nextCancellable() {
          try Task.checkCancellation()
          try await emit(status)
        }
      }
    }
    AsyncFunction("beginBackup") { (owner: String) async throws -> Document in
      try await self.withAccount(owner) { kit, account in
        let setup = try await kit.beginRecoveryWords(accountRef: account)
        return ["words": setup.words, "positions": setup.confirmPositions.map(Int.init)]
      }
    }
    AsyncFunction("backupAction") { (owner: String, action: String, words: [String]) async throws in
      try await self.withAccount(owner) { kit, account in
        switch action {
        case "confirm": try await kit.confirmRecoveryWords(accountRef: account, answers: words)
        case "cancel": try await kit.cancelRecoveryWords(accountRef: account)
        case "disable": try await kit.turnOffBackups(accountRef: account)
        case "restore":
          guard words.count == 1 else { throw problem("InvalidBackupAction") }
          _ = try await kit.beginBackupRestore(accountRef: account, words: words[0])
        case "cancelRestore":
          guard words.count == 1 else { throw problem("InvalidBackupAction") }
          _ = try await kit.cancelBackupRestore(accountRef: account, operation: words[0])
        default: throw problem("InvalidBackupAction")
        }
      }
    }
    AsyncFunction("backupConditions") { (owner: String, wifi: Bool, charging: Bool) async throws in
      try await self.withAccount(owner) { kit, account in
        try await kit.setRuntimeBackupBackgroundConditions(wifi: wifi, charging: charging)
      }
    }
    AsyncFunction("backupNow") { (owner: String) async throws -> String in
      try await self.withAccount(owner) { kit, account in
        return try await wireName(kit.runDueBackupPass(accountRef: owner))
      }
    }
    AsyncFunction("conversationSuccessors") { (owner: String) async throws -> [String: String] in
      try await self.withAccount(owner) { try await $0.conversationSuccessors(accountRef: $1) }
    }
    AsyncFunction("openChatList") { (owner: String, id: String, view: String, invitations: Bool, search: String?) async throws -> Document in
      try await protocolCall { try await self.runtime.openChatList(owner: owner, id: id, view: view, invitations: invitations, search: search) }
    }
    AsyncFunction("openAttention") { (owner: String, id: String) async throws -> Document in
      try await protocolCall { try await self.runtime.openAttention(owner: owner, id: id) }
    }
    AsyncFunction("openGroupState") { (owner: String, id: String, group: String, roster: Bool) async throws -> Document in
      try await protocolCall { try await self.runtime.openGroupState(owner: owner, id: id, group: group, roster: roster) }
    }
    AsyncFunction("openGroupCall") { (owner: String, id: String, group: String) async throws -> Document in
      try await protocolCall { try await self.runtime.openGroupCall(owner: owner, id: id, group: group) }
    }
    AsyncFunction("openConversation") { (owner: String, id: String, group: String, target: String?, speculative: Bool) async throws -> Document in
      try await protocolCall { try await self.runtime.openConversation(owner: owner, id: id, group: group, target: target, speculative: speculative) }
    }
    AsyncFunction("observeWindow") { (id: String) async throws in
      try await self.runtime.observe(id: id) { [weak self] event, value in
        self?.sendEvent(event, value)
      }
    }
    AsyncFunction("closeWindow") { (id: String) async in
      await self.runtime.closeWindow(id)
    }
    AsyncFunction("windowSnapshot") { (id: String) async throws -> Document in
      try await protocolCall {
        try await self.runtime.windowSnapshot(id)
      }
    }
    AsyncFunction("pageWindow") { (id: String, generation: String, sequence: String, direction: String) async throws -> Document in
      try await protocolCall {
        try await self.runtime.pageWindow(id, generation: generation, sequence: sequence, direction: direction)
      }
    }
    AsyncFunction("anchorWindow") { (id: String, generation: String, sequence: String, target: String) async throws -> Document in
      try await protocolCall {
        try await self.runtime.anchorWindow(id, generation: generation, sequence: sequence, target: target)
      }
    }
    AsyncFunction("jumpToMessage") { (id: String, generation: String, sequence: String, target: String) async throws -> Document in
      try await protocolCall {
        try await self.runtime.jumpToMessage(id, generation: generation, sequence: sequence, target: target)
      }
    }

    AsyncFunction("startDirect") { (expectedAccount: String, peer: String) async throws -> String in
      try await self.withAccount(expectedAccount) { kit, account in
        return try await kit.startDirectConversation(accountRef: account, peerAccountId: peer)
      }
    }
    AsyncFunction("prewarmInvitees") { (owner: String, members: [String]) async throws in
      try await self.withAccount(owner) { _ = try await $0.prewarmGroupMemberKeyPackages(accountRef: $1, memberRefs: members) }
    }
    AsyncFunction("createGroup") { (owner: String, name: String, description: String?, members: [String], image: String?, admins: [String]) async throws -> Document in
      try await self.withAccount(owner) { kit, account in
        let initial = try image.map { path in
          InitialGroupImageFfi(plaintext: try groupImageInput(path), mediaType: "image/jpeg", sourceUrl: nil, dim: nil, thumbhash: nil)
        }
        let options = CreateGroupOptionsFfi(description: description, initialImage: initial, disappearingMessageSecs: 0, initialAdmins: admins)
        let result = try await kit.createGroupWithOptionsDetailed(accountRef: account, name: name, memberRefs: members, options: options)
        return ["groupId": bridgeValue(result.created?.groupIdHex),
                "createdAt": bridgeValue(result.created.map { Double($0.chatListRow.conversationCreatedAt) }), "members": result.memberOutcomes.map { member -> Document in
          ["account": member.accountIdHex, "status": wireName(member.status), "devices": Int(member.selectedDeviceCount)]
        }]
      }
    }
    AsyncFunction("respondToInvitation") { (owner: String, group: String, accept: Bool) async throws in
      try await self.withAccount(owner) { kit, account in
        if accept { _ = try await kit.acceptGroupInvite(accountRef: account, groupIdHex: group) }
        else { _ = try await kit.declineGroupInvite(accountRef: account, groupIdHex: group) }
      }
    }
    AsyncFunction("pendingExternalTreeInvites") { (owner: String) async throws -> [Document] in
      try await self.withAccount(owner) { kit, account in
        try await kit.pendingExternalTreeInvites(accountRef: account).map { invite in
          ["deliveryId": invite.deliveryIdHex,
           "transportSender": bridgeValue(invite.transportSenderHex),
           "unverifiedGroupId": bridgeValue(invite.unverifiedGroupIdHex),
           "unverifiedGroupName": bridgeValue(invite.unverifiedGroupName),
           "unverifiedGroupDescription": bridgeValue(invite.unverifiedGroupDescription),
           "externalHosts": invite.externalHosts.map { ["ascii": $0.ascii, "unicode": $0.unicode] },
           "blobSize": Double(invite.blobSize), "receivedAt": Double(invite.receivedAt),
           "availableUntil": Double(invite.availableUntil)]
        }
      }
    }
    AsyncFunction("acceptExternalTreeInvite") { (owner: String, deliveryId: String) async throws -> Document in
      try await self.withAccount(owner) { kit, account in
        switch try await kit.acceptExternalTreeInvite(accountRef: account, deliveryIdHex: deliveryId) {
        case .joined(let groupIdHex): return ["kind": "joined", "groupId": groupIdHex]
        case .rejoinOfferCreated(let groupIdHex): return ["kind": "rejoinOfferCreated", "groupId": groupIdHex]
        case .alreadyProcessed: return ["kind": "alreadyProcessed"]
        }
      }
    }
    AsyncFunction("declineExternalTreeInvite") { (owner: String, deliveryId: String) async throws -> Bool in
      try await self.withAccount(owner) { try await $0.declineExternalTreeInvite(accountRef: $1, deliveryIdHex: deliveryId) }
    }
    AsyncFunction("groupDiagnostics") { (owner: String, group: String) async throws -> Document in
      try await self.withAccount(owner) { try await groupDiagnostics($0, $1, group) }
    }
    AsyncFunction("dismissReinitSuccessorNotice") { (owner: String, group: String) async throws in
      try await self.withAccount(owner) { kit, account in
        let record = try await kit.groupDetails(accountRef: account, groupIdHex: group).group
        guard record.groupIdHex == group, record.successorStatus == .notReceived else { throw problem("GroupStateChanged") }
        try await kit.dismissReinitSuccessorNotice(accountRef: account, groupIdHex: group)
      }
    }
    AsyncFunction("groupAccess") { (owner: String, group: String, includeMembers: Bool) async throws -> Document in
      try await self.withAccount(owner) { kit, account in
        let details = try await kit.groupDetails(accountRef: account, groupIdHex: group)
        let row = includeMembers ? try kit.chatListRow(accountRef: account, groupIdHex: group) : nil
        return ["id": details.group.groupIdHex, "membership": wireName(details.group.selfMembership),
                "pendingInvitation": details.group.pendingConfirmation,
                "pendingLeave": details.group.leaveRequestPending,
                "unrecoverable": details.mlsState.unrecoverable, "disbanding": details.mlsState.disbanding,
                "lifecycle": wireName(details.mlsState.lifecycleState),
                "encryptionStatus": wireName(details.mlsState.encryptionStatus),
                "reinitialized": details.group.reinitialized,
                "successorStatus": bridgeValue(details.group.successorStatus.map { wireName($0) }),
                "kind": bridgeValue(row.map { wireName($0.conversationKind) }),
                "members": includeMembers ? details.members.map(\.memberIdHex) : []]
      }
    }
    AsyncFunction("groupInvitation") { (owner: String, group: String, preview: Bool) async throws -> Document in
      try await self.withAccount(owner) { kit, account in
        let details = try await kit.groupDetails(accountRef: account, groupIdHex: group)
        let members: [Document] = preview ? details.members.lazy.filter { !$0.isSelf }.prefix(16).map {
          ["id": $0.memberIdHex, "npub": $0.npub, "name": bridgeValue($0.displayName)]
        } : []
        return ["inviter": bridgeValue(details.group.pendingConfirmation ? details.group.welcomerAccountIdHex : nil),
                "name": details.group.name, "memberCount": details.members.count, "members": members]
      }
    }
    AsyncFunction("groupMemberIds") { (owner: String, groups: [String]) async throws -> [String: [String]] in
      try await self.withAccount(owner) { kit, account in
        let rows = try await kit.groupMemberIdsPage(accountRef: account, groupIdsHex: groups)
        return Dictionary(rows.map { ($0.groupIdHex, $0.memberIdsHex) }, uniquingKeysWith: { first, _ in first })
      }
    }
    AsyncFunction("updateGroup") { (owner: String, group: String, name: String?, description: String?) async throws -> String in
      try await self.withAccount(owner) { wireName(try await $0.updateGroupProfile(accountRef: $1, groupIdHex: group, name: name, description: description).acceptDisposition) }
    }
    AsyncFunction("updateGroupImage") { (owner: String, group: String, path: String?) async throws -> String in
      try await self.withAccount(owner) { kit, account in
        if let path {
          return wireName(try await kit.updateGroupImage(accountRef: account, groupIdHex: group, plaintext: groupImageInput(path), mediaType: "image/jpeg").acceptDisposition)
        } else {
          return wireName(try await kit.clearGroupImage(accountRef: account, groupIdHex: group).acceptDisposition)
        }
      }
    }
    AsyncFunction("updateGroupMedia") { (owner: String, group: String, origins: [String]) async throws -> String in
      try await self.withAccount(owner) { kit, account in
        let result = try await kit.replaceEncryptedMediaBlobEndpoints(accountRef: account, groupIdHex: group, endpoints: origins.map {
          AppBlobEndpointFfi(locatorKind: "blossom", baseUrl: $0)
        })
        return wireName(result.acceptDisposition)
      }
    }
    AsyncFunction("viewGroupImage") { (owner: String, group: String, hash: String) async throws -> String in
      try await self.withAccount(owner) { kit, account in
        let details = try await kit.groupDetails(accountRef: account, groupIdHex: group).group
        guard !details.pendingConfirmation, details.selfMembership == .member,
          details.imageHashHex == hash else { throw problem("MediaUnavailable") }
        let bytes = try await kit.downloadGroupBlossomImage(accountRef: account, groupIdHex: group)
        let current = try await kit.groupDetails(accountRef: account, groupIdHex: group).group
        guard !bytes.isEmpty, bytes.count <= maxGroupImage, !current.pendingConfirmation,
          current.selfMembership == .member, current.imageHashHex == hash else { throw problem("MediaUnavailable") }
        guard let source = CGImageSourceCreateWithData(bytes as CFData, nil),
          let type = CGImageSourceGetType(source),
          let mime = ["public.jpeg": "image/jpeg", "public.png": "image/png",
                      "org.webmproject.webp": "image/webp", "com.compuserve.gif": "image/gif"][type as String],
          let dimensions = CGImageSourceCopyPropertiesAtIndex(source, 0, nil) as? [CFString: Any],
          let width = dimensions[kCGImagePropertyPixelWidth] as? Int, (1...4096).contains(width),
          let height = dimensions[kCGImagePropertyPixelHeight] as? Int, (1...4096).contains(height)
        else { throw problem("InvalidMedia") }
        return "data:\(mime);base64,\(bytes.base64EncodedString())"
      }
    }
    AsyncFunction("searchConversation") { (owner: String, group: String, text: String, before: Double?, id: String?) async throws -> Document in
      try await self.withAccount(owner) { kit, account in
        let query = TimelineMessageQueryFfi(groupIdHex: group, search: text, sender: nil, since: nil, until: nil, attachmentType: 0, cursorGroupId: nil, before: before.flatMap(UInt64.init(exactly:)), beforeMessageId: id, after: nil, afterMessageId: nil, limit: 40)
        let page = try kit.timelineMessages(accountRef: account, query: query)
        let now = UInt64(Date().timeIntervalSince1970)
        let rows: [Document] = page.messages.reversed().compactMap { row in
          guard !row.deleted, row.invalidationStatus == nil,
                row.retentionExpiresAt.map({ $0 > now }) ?? true,
                let body = (row.kind == 9 || row.kind == 1111) ? row.plaintext : row.poll?.question
          else { return nil }
          return ["id": row.messageIdHex, "sender": row.sender, "text": body, "sentAt": Double(row.timelineAt),
                  "expiresAt": bridgeValue(row.retentionExpiresAt.map(Double.init))]
        }
        let next: Document? = page.hasMoreBefore ? page.messages.first.map {
          ["at": Double($0.timelineAt), "id": $0.messageIdHex]
        } : nil
        return ["rows": rows, "next": bridgeValue(next)]
      }
    }
    AsyncFunction("releaseAttachmentHistoryCursor") { (token: String) in
      self.historyLock.withLock {
        _ = self.accountAttachmentHistoryCursors.removeValue(forKey: token)
      }
    }
    AsyncFunction("editHistory") { (owner: String, group: String, message: String, before: Double?, id: String?) async throws -> Document in
      try await self.withAccount(owner) { kit, account in
        let page = try kit.messageEditHistory(accountRef: account, groupIdHex: group, targetMessageIdHex: message, beforeEditedAt: before.flatMap { UInt64(exactly: $0) }, beforeMessageIdHex: id, limit: 25)
        let versions: [Document] = page.versions.map { ["id": $0.messageIdHex, "text": $0.plaintext, "at": Double($0.editedAt)] }
        return ["more": page.hasMoreBefore, "versions": versions]
      }
    }
    AsyncFunction("invitationReport") { (key: String, group: String) async throws -> Document in
      try await self.withAccount(key) { kit, account in
        return try await invitationReport(kit, key, group)
      }
    }
    AsyncFunction("dismissExpiredInvitation") { (key: String, id: String) async throws in
      try await self.withAccount(key) { kit, account in
        try await kit.dismissExpiredInvitation(accountRef: key, custodyId: id)
      }
    }
    AsyncFunction("inviteMembers") { (key: String, group: String, members: [String], admins: [String]) async throws -> Document in
      try await self.withAccount(key) { kit, account in
        let result = try await kit.inviteMembersWithPlan(accountRef: key, groupIdHex: group, memberRefs: members, initialAdminRefs: admins)
        return ["planned": result.plan != nil, "disposition": bridgeValue(result.invite.summary.map { wireName($0.acceptDisposition) }),
                "members": result.invite.memberOutcomes.map { ["account": $0.accountIdHex, "status": wireName($0.status), "devices": Int($0.selectedDeviceCount)] as Document }]
      }
    }
    AsyncFunction("changeMember") { (owner: String, group: String, member: String, action: String) async throws -> String in
      try await self.withAccount(owner) { kit, account in
        switch action {
        case "remove": return wireName(try await kit.removeMembers(accountRef: account, groupIdHex: group, memberRefs: [member]).acceptDisposition)
        case "promote": return wireName(try await kit.promoteAdmin(accountRef: account, groupIdHex: group, memberRef: member).acceptDisposition)
        case "demote": return wireName(try await kit.demoteAdmin(accountRef: account, groupIdHex: group, memberRef: member).acceptDisposition)
        case "stepDown": return wireName(try await kit.selfDemoteAdmin(accountRef: account, groupIdHex: group).acceptDisposition)
        default: throw problem("InvalidGroupAction")
        }
      }
    }
    AsyncFunction("changeMembership") { (owner: String, group: String, action: String) async throws -> String? in
      try await self.withAccount(owner) { kit, account in
        switch action {
        case "leave": return wireName(try await kit.leaveGroup(accountRef: account, groupIdHex: group).acceptDisposition)
        case "cancelLeave": try await kit.cancelLeave(accountRef: account, groupIdHex: group)
        case "deleteLocal": _ = try await kit.deleteGroupLocal(accountRef: account, groupIdHex: group)
        case "disband": _ = try await kit.disbandGroup(accountRef: account, groupIdHex: group)
        case "enableDisbanding": return wireName(try await kit.enableGroupDisbanding(accountRef: account, groupIdHex: group).summary.acceptDisposition)
        default: throw problem("InvalidGroupAction")
        }
        return nil
      }
    }
    AsyncFunction("respondToRejoin") { (owner: String, welcome: String, token: String?) async throws in
      try await self.withAccount(owner) { kit, account in
        if let token {
          _ = try await kit.confirmGroupRejoin(accountRef: account, welcomeIdHex: welcome, localStateToken: token)
        } else {
          try await kit.declineGroupRejoin(accountRef: account, welcomeIdHex: welcome)
        }
      }
    }
    AsyncFunction("queuedSendStatus") { (expectedAccount: String, group: String, token: String) async throws -> Document in
      try await self.withAccount(expectedAccount) { kit, account in
        switch try kit.localSendStatus(accountRef: account, groupIdHex: group, clientToken: token) {
        case nil: return ["state": "absent"]
        case .queued(let id): return ["state": "admitted", "id": id]
        case .engineOwned(let id): return ["state": "owned", "id": id]
        case .completed: return ["state": "completed"]
        case .rejected: return ["state": "rejected"]
        case .refusedNewMembers: return ["state": "refused"]
        }
      }
    }
    AsyncFunction("sendQueuedText") { (expectedAccount: String, group: String, text: String, token: String, reply: String?, tags: [[String]]) async throws -> String in
      try await self.withAccount(expectedAccount) { kit, account in
        if let reply {
          return try await kit.submitTaggedReply(accountRef: account, groupIdHex: group,
            targetMessageId: reply, text: text, tags: tags, clientToken: token).messageIdHex
        }
        return try await kit.submitTaggedText(accountRef: account, groupIdHex: group,
          text: text, tags: tags, clientToken: token).messageIdHex
      }
    }
    AsyncFunction("sendQueuedSpecial") { (expectedAccount: String, group: String, kind: UInt64, body: String, tags: [[String]], recipients: [String], token: String) async throws -> String in
      try await self.withAccount(expectedAccount) { kit, account in
        guard kind == 24881 || kind == 24883 else { throw problem("InvalidApplicationEvent") }
        guard recipients.contains(account) else { throw problem("InvalidApplicationEvent") }
        return try await kit.sendCustomEventToMembersWithClientToken(
          accountRef: account, groupIdHex: group, kind: kind, tags: tags, content: body,
          members: recipients, clientToken: token).messageIdHex
      }
    }
    AsyncFunction("stageOutgoingFile") { (expectedAccount: String, source: String, destination: String, keyHex: String, transfer: String) async throws -> Double in
      try await self.withAccount(expectedAccount) { kit, account in
        let home = URL(fileURLWithPath: NSHomeDirectory()).resolvingSymlinksInPath().path + "/"
        let sourceURL = URL(fileURLWithPath: source).standardizedFileURL
        let destinationURL = URL(fileURLWithPath: destination)
        let parentURL = destinationURL.deletingLastPathComponent().resolvingSymlinksInPath()
        guard parentURL.path.hasPrefix(home) else {
          throw problem("InvalidMediaPath")
        }
        let target = parentURL.appendingPathComponent(destinationURL.lastPathComponent)
        try self.requireOutgoingStagePath(account, target)
        let exists = FileManager.default.fileExists(atPath: target.path)
        if exists {
          let existing = try target.resourceValues(forKeys: [.isSymbolicLinkKey, .isRegularFileKey])
          guard existing.isSymbolicLink != true, existing.isRegularFile == true else {
            throw problem("InvalidMediaPath")
          }
        } else {
          let resolvedSource = sourceURL.resolvingSymlinksInPath()
          let sourceValues = try sourceURL.resourceValues(forKeys: [.isSymbolicLinkKey, .isRegularFileKey])
          guard resolvedSource.path.hasPrefix(home), sourceValues.isSymbolicLink != true,
                sourceValues.isRegularFile == true else { throw problem("InvalidMediaPath") }
        }
        let control = try self.registerUpload(transfer)
        defer { _ = self.uploadLock.withLock { self.uploads.removeValue(forKey: transfer) } }
        self.sendEvent("attachmentProgress", ["transfer": transfer, "received": 0.0, "state": "preparing"])
        return Double(try await kit.stageOutgoingFile(accountRef: account, sourcePath: sourceURL.path,
          destination: target.path, keyHex: keyHex, control: control))
      }
    }
    AsyncFunction("sendQueuedMedia") { (expectedAccount: String, group: String, files: [[String: String]], caption: String?, token: String, servers: [String], mirror: Bool, tags: [[String]]) async throws -> String in
      try await self.withAccount(expectedAccount) { kit, account in
        let state = try await kit.groupDetails(accountRef: account, groupIdHex: group)
        guard state.group.encryptedMedia.version == .v2 else { throw problem("MediaNotConfigured") }
        let inputs = try self.sealedUploadInputs(account, files)
        let metadata = try inputs.enumerated().map { index, input in
          let file = files[index]
          guard let size = input.expectedSize else { throw problem("InvalidMediaPath") }
          return mediaMetadata(index, size, mediaDuration(file["duration"]),
            mediaWaveform(file["waveform"]), mediaPresentation(file["presentation"], input.mediaType))
        }
        var keys = [String: String]()
        for (input, file) in zip(inputs, files) {
          keys[input.sourcePath] = file["keyHex"]
        }
        guard keys.count == inputs.count, !servers.isEmpty else { throw problem("InvalidMediaPath") }
        let control = try self.registerUpload(token, control: .sealedUpload(keys: keys, servers: servers, mirror: mirror))
        let total = inputs.reduce(0.0) { $0 + Double($1.expectedSize ?? 0) } * 3
        let progress = Task { [weak self] in
          while !Task.isCancelled {
            self?.sendEvent("attachmentProgress", ["transfer": token, "received": Double(control.processedBytes()),
              "total": total, "state": "uploading"])
            try await Task.sleep(for: .milliseconds(250))
          }
        }
        defer {
          progress.cancel()
          _ = self.uploadLock.withLock { self.uploads.removeValue(forKey: token) }
        }
        do {
          let request = MediaFileUploadRequestFfi(attachments: inputs, caption: caption, send: true,
            blossomServer: nil, messageTags: metadata + tags)
          let result = try await kit.uploadMediaFilesWithClientToken(accountRef: account, groupIdHex: group,
            request: request, control: control, clientToken: token)
          guard let acceptance = result.acceptance else { throw problem("MediaSendNotAccepted") }
          return acceptance.messageIdHex
        } catch {
          if control.isCancelled() { throw problem("MediaCancelled") }
          if case MarmotKitError.Refused(code: "upload_endpoint_failed") = error {
            throw problem("UploadEndpointFailed")
          }
          throw error
        }
      }
    }
    AsyncFunction("saveDraft") { (expectedAccount: String, group: String, text: String, reply: String?) async throws in
      try await self.withAccount(expectedAccount) { kit, account in
        try retryDraftEdit {
          let selected = try kit.selectedMessageDraft(accountRef: account, groupIdHex: group)
          if text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty,
             selected.draft?.mediaAttachments.isEmpty != false {
            _ = try kit.clearMessageDraftIfRevision(accountRef: account, revision: selected.revision)
          } else {
            _ = try kit.saveMessageDraftInputsIfRevision(accountRef: account, revision: selected.revision,
              content: text, replyToMessageIdHex: reply, mediaAttachments: [])
          }
        }
      }
    }
    AsyncFunction("announceGroupCall") { (owner: String, group: String, body: String) async throws in
      try await self.withAccount(owner) { kit, account in
        _ = try await kit.sendCustomEvent(accountRef: account, groupIdHex: group, kind: 24884, tags: [], content: body)
      }
    }
    AsyncFunction("cancelUpload") { (token: String) -> Bool in
      self.uploadLock.withLock {
        guard let control = self.uploads[token] else { return false }
        control.cancel()
        return true
      }
    }
    AsyncFunction("audioMetadata") { (path: String) async throws -> Document in
      try await protocolCall {
        let home = URL(fileURLWithPath: NSHomeDirectory()).resolvingSymlinksInPath().path + "/"
        let file = URL(fileURLWithPath: path).resolvingSymlinksInPath()
        guard file.path.hasPrefix(home), try file.resourceValues(forKeys: [.isRegularFileKey]).isRegularFile == true else {
          throw problem("InvalidMediaPath")
        }
        let asset = AVURLAsset(url: file)
        var result: Document = [:]
        if let duration = try? await asset.load(.duration).seconds, duration.isFinite, duration > 0 {
          result["duration"] = duration
        }
        let metadata = (try? await asset.load(.commonMetadata)) ?? []
        let fields: [(String, AVMetadataIdentifier)] = [
          ("title", .commonIdentifierTitle), ("artist", .commonIdentifierArtist), ("album", .commonIdentifierAlbumName)
        ]
        for (key, identifier) in fields {
          if let item = AVMetadataItem.metadataItems(from: metadata, filteredByIdentifier: identifier).first,
            let value = try? await item.load(.stringValue), !value.isEmpty {
            result[key] = String(value.prefix(500))
          }
        }
        if let item = AVMetadataItem.metadataItems(from: metadata, filteredByIdentifier: .commonIdentifierArtwork).first,
          let data = try? await item.load(.dataValue), data.count <= 512 * 1024,
          let image = CGImageSourceCreateWithData(data as CFData, nil),
          let properties = CGImageSourceCopyPropertiesAtIndex(image, 0, nil) as? [CFString: Any],
          let width = properties[kCGImagePropertyPixelWidth] as? Int, (1...2048).contains(width),
          let height = properties[kCGImagePropertyPixelHeight] as? Int, (1...2048).contains(height),
          let type = CGImageSourceGetType(image) {
          let mime = type as String == "public.jpeg" ? "image/jpeg" : type as String == "public.png" ? "image/png" : nil
          if let mime { result["artworkUrl"] = "data:\(mime);base64,\(data.base64EncodedString())" }
        }
        return result
      }
    }
    AsyncFunction("inspectMediaFile") { (path: String, image: Bool, poster: Bool) async throws -> Document in
      try await protocolCall {
        let home = URL(fileURLWithPath: NSHomeDirectory()).resolvingSymlinksInPath().path + "/"
        let file = URL(fileURLWithPath: path).resolvingSymlinksInPath()
        guard file.path.hasPrefix(home), try file.resourceValues(forKeys: [.isRegularFileKey]).isRegularFile == true else {
          throw problem("InvalidMediaPath")
        }
        if image {
          let source = CGImageSourceCreateWithURL(file as CFURL, nil)
          let properties = source.flatMap { CGImageSourceCopyPropertiesAtIndex($0, 0, nil) } as? [CFString: Any]
          guard let width = properties?[kCGImagePropertyPixelWidth] as? Int,
            let height = properties?[kCGImagePropertyPixelHeight] as? Int, width > 0, height > 0 else { return [:] }
          let orientation = properties?[kCGImagePropertyOrientation] as? Int ?? 1
          return ["dimensions": (5...8).contains(orientation) ? "\(height)x\(width)" : "\(width)x\(height)"]
        }
        let asset = AVURLAsset(url: file)
        var result: Document = [:]
        if let duration = try? await asset.load(.duration).seconds, duration.isFinite, duration > 0 {
          result["duration"] = duration
        }
        if let track = try? await asset.loadTracks(withMediaType: .video).first,
          let size = try? await track.load(.naturalSize),
          let transform = try? await track.load(.preferredTransform) {
          let oriented = size.applying(transform)
          let width = abs(oriented.width), height = abs(oriented.height)
          if width.isFinite, height.isFinite, width >= 1, height >= 1, width < 65_536, height < 65_536 {
            result["dimensions"] = "\(Int(width.rounded()))x\(Int(height.rounded()))"
          }
        }
        guard poster else { return result }
        let generator = AVAssetImageGenerator(asset: asset)
        generator.maximumSize = CGSize(width: 144, height: 144)
        generator.appliesPreferredTrackTransform = true
        guard let thumbnail = try? await generator.image(at: .zero).image,
          let jpeg = UIImage(cgImage: thumbnail).jpegData(compressionQuality: 0.75) else { return result }
        let cache = try FileManager.default.url(for: .cachesDirectory, in: .userDomainMask, appropriateFor: nil, create: true)
        let output = cache.appendingPathComponent("marmot-poster-" + UUID().uuidString + ".jpg")
        try jpeg.write(to: output, options: [.atomic, .completeFileProtection])
        result["path"] = output.path
        return result
      }
    }
    AsyncFunction("retainedAttachment") { (owner: String, group: String, id: String, source: String, index: UInt32) async throws -> Document? in
      try await self.withAccount(owner) { kit, account in
        let target = AttachmentLocalTargetFfi(messageIdHex: id, sourceMessageIdHex: source, attachmentIndex: index)
        let asset = try await kit.attachmentLocalAssets(accountRef: account, groupIdHex: group, targets: [target]).first
        return asset.flatMap(retainedDocument)
      }
    }
    AsyncFunction("attachmentTransferState") { (owner: String, group: String, id: String, source: String, index: UInt32) async throws -> String? in
      try await self.withAccount(owner) { kit, account in
        let target = AttachmentLocalTargetFfi(messageIdHex: id, sourceMessageIdHex: source, attachmentIndex: index)
        return try await kit.attachmentTransferSnapshot(accountRef: account, groupIdHex: group, targets: [target]).items.first.map { wireName($0.state) }
      }
    }
    AsyncFunction("controlAttachment") { (owner: String, group: String, id: String, source: String, index: UInt32, action: String) async throws -> Bool in
      try await self.withAccount(owner) { kit, account in
        let target = AttachmentLocalTargetFfi(messageIdHex: id, sourceMessageIdHex: source, attachmentIndex: index)
        guard let reference = try await kit.attachmentTransferSnapshot(accountRef: account, groupIdHex: group, targets: [target]).items.first?.reference else { return false }
        return try await kit.controlAttachment(accountRef: account, reference: reference, control: action == "remove" ? .remove : .cancel)
      }
    }
    Function("registerAttachmentTransfer") { (transfer: String) in
      self.attachmentLock.withLock {
        self.attachmentAdmissions[transfer] = AttachmentCancellation(
          admitted: self.isForeground,
          generation: self.foregroundGeneration
        )
      }
    }
    AsyncFunction("interruptAttachmentTransfer") { (transfer: String) async throws in
      guard let attempt = self.attachmentLock.withLock({ self.attachmentAdmissions[transfer] }) else { return }
      await attempt.cancel()
    }
    AsyncFunction("downloadAttachment") { (owner: String, group: String, id: String, source: String, index: UInt32, transfer: String) async throws -> String in
      let attempt = self.attachmentLock.withLock { self.attachmentAdmissions[transfer] }
      defer { _ = self.attachmentLock.withLock { self.attachmentAdmissions.removeValue(forKey: transfer) } }
      guard let attempt else { return "cancelled" }
      let foreground = self.attachmentLock.withLock { (self.isForeground, self.foregroundGeneration) }
      guard await attempt.start(isForeground: foreground.0, generation: foreground.1) else { return "cancelled" }
      return try await withAttachmentAttempt(attempt) {
        try await self.withAccount(owner) { kit, account in
        let target = AttachmentLocalTargetFfi(messageIdHex: id, sourceMessageIdHex: source, attachmentIndex: index)
        let before = try await kit.attachmentTransferSnapshot(accountRef: account, groupIdHex: group, targets: [target]).items.first
        let currentForeground = self.attachmentLock.withLock { (self.isForeground, self.foregroundGeneration) }
        guard await attempt.isAdmitted(isForeground: currentForeground.0, generation: currentForeground.1) else { return "cancelled" }
        let reference: String?
        switch before?.state {
        case .ready: return "ready"
        case .removed, .cleanedBySetting, .previouslyAcquiredUnavailable, .completedUnretained:
          reference = try await kit.downloadAttachmentAgain(accountRef: account, groupIdHex: group, target: target)
        case .failed, .retryExhausted, .cancelled, .storageBlocked, .paused:
          if let existing = before?.reference, try await kit.controlAttachment(accountRef: account, reference: existing, control: .retry) {
            reference = existing
          } else {
            reference = nil
          }
        case .queued, .downloading, .verifyingCiphertext, .decrypting, .verifyingPlaintext, .retryScheduled:
          reference = before?.reference
        default:
          reference = try await kit.requestExplicitAttachment(accountRef: account, groupIdHex: group, target: target)
        }
        guard let reference else { return before.map { wireName($0.state) } ?? "unavailable" }
        await attempt.installControl { _ = try? await kit.controlAttachment(accountRef: account, reference: reference, control: .cancel) }
        let foregroundAfterSnapshot = self.attachmentLock.withLock { (self.isForeground, self.foregroundGeneration) }
        guard await attempt.isAdmitted(isForeground: foregroundAfterSnapshot.0, generation: foregroundAfterSnapshot.1) else { return "cancelled" }
        var updates = try await kit.subscribeAttachmentTransfers(accountRef: account, groupIdHex: group, targets: [target])
        var lastProgress = before.map { "\(wireName($0.state)):\($0.received)" }
        while true {
          let snapshot: AttachmentTransferSnapshotFfi?
          do {
            snapshot = try await updates.next()
          } catch {
            if await attempt.isCancelled() { return "cancelled" }
            await attempt.cancel()
            return "interrupted"
          }
          guard let item = snapshot?.items.first else {
            return await attempt.isCancelled() ? "cancelled" : "interrupted"
          }
          guard item.reference == reference else { return "unavailable" }
          let state = wireName(item.state)
          let progress = "\(state):\(item.received)"
          if progress != lastProgress {
            lastProgress = progress
            self.sendEvent("attachmentProgress", ["transfer": transfer, "received": Double(item.received), "total": bridgeValue(item.total.map { Double($0) }), "state": state])
          }
          switch item.state {
          case .ready, .failed, .unavailable, .policyBlocked, .removed, .previouslyAcquiredUnavailable,
               .retryExhausted, .cancelled, .paused, .storageBlocked, .cleanedBySetting, .completedUnretained:
            return state
          default: break
          }
        }
        }
      }
    }
    AsyncFunction("openAttachment") { (owner: String, group: String, id: String, source: String, index: UInt32) async throws -> Document? in
      try await self.withAccount(owner) { kit, account in
        let target = AttachmentLocalTargetFfi(messageIdHex: id, sourceMessageIdHex: source, attachmentIndex: index)
        let handoff = try await kit.openAttachmentHandoff(accountRef: account, groupIdHex: group, target: target, control: MediaFileTransferControlFfi())
        return handoff.map { file in
          ["lease": file.lease, "path": file.path, "verification": verificationDocument(file.verification)]
        }
      }
    }
    AsyncFunction("releaseAttachment") { (owner: String, lease: String) async throws in
      try await self.withAccount(owner) { kit, _ in try await kit.releaseAttachmentHandoff(lease: lease) }
    }
    AsyncFunction("storageUsage") { (owner: String) async throws -> Double in
      try await self.withAccount(owner) { kit, account in
        let usage = try await kit.attachmentStorageUsage(accountRef: account)
        return Double(usage.mediaBytes) + Double(usage.legacyBytes)
      }
    }
    AsyncFunction("clearDownloads") { (owner: String) async throws in
      try await self.withAccount(owner) { kit, account in
        _ = try await kit.removeAttachmentsOlderThan(accountRef: account, receivedBefore: UInt64(Date().timeIntervalSince1970) + 1, groupIdHex: nil)
      }
    }
    AsyncFunction("editMessage") { (owner: String, group: String, id: String, content: String) async throws in
      try await self.withAccount(owner) { _ = try await $0.editMessage(accountRef: $1, groupIdHex: group, targetMessageId: id, content: content) }
    }
    AsyncFunction("editLocalMessageWithClientToken") { (owner: String, group: String, originalToken: String, content: String, editToken: String) async throws -> String in
      try await self.withAccount(owner) { kit, account in
        try await kit.editLocalMessageWithClientToken(accountRef: account, groupIdHex: group,
          originalClientToken: originalToken, content: content, editClientToken: editToken).messageIdHex
      }
    }
    AsyncFunction("existingDirectConversation") { (owner: String, peer: String) async throws -> String? in
      try await self.withAccount(owner) { kit, account in
        try await kit.existingDirectConversation(accountRef: account, peerAccountId: peer).flatMap { $0.reusable ? $0.groupIdHex : nil }
      }
    }
    AsyncFunction("sharedMediaPage") { (owner: String, group: String?, sender: String?, after: Double?, before: Double?, caption: String?, token: String?, baseline: String?) async throws -> Document in
      try await self.withAccount(owner) { kit, account in
        let groupOnly = group != nil && sender == nil && after == nil && before == nil
        let versionScope = groupOnly ? "group:\(group ?? "")" : "account"
        let queryScope = "\(versionScope):\(group ?? ""):\(sender ?? ""):\(String(describing: after)):\(String(describing: before)):\(caption ?? "")"
        let cursorScope = queryScope + ":" + (baseline ?? "initial")
        let restart: Document = ["rows": [], "next": NSNull(), "baseline": NSNull(), "restart": true]
        if let baseline {
          guard self.historyLock.withLock({ self.sharedMediaVersions[baseline]?.scope }) == queryScope else { return restart }
        } else if token != nil {
          return restart
        }
        let savedCursor: SharedMediaCursor? = self.historyLock.withLock {
          guard let token else { return nil }
          guard self.sharedMediaCursors[token]?.scope == cursorScope else { return nil }
          return self.sharedMediaCursors.removeValue(forKey: token)?.cursor
        }
        if token != nil && savedCursor == nil { return restart }
        let groupCursor: AttachmentHistoryCursor?
        let accountCursor: AccountAttachmentCursor?
        switch savedCursor {
        case .group(let value): groupCursor = value; accountCursor = nil
        case .account(let value): accountCursor = value; groupCursor = nil
        case nil: groupCursor = nil; accountCursor = nil
        }
        let read: SharedMediaRead
        if groupOnly, let group {
          read = .group(try await kit.attachmentHistoryPage(accountRef: account, groupIdHex: group, limit: 40, cursor: groupCursor))
        } else {
          let minimum = try self.historyTimestamp(after)
          let maximum = try self.historyTimestamp(before)
          if let minimum, let maximum, minimum > maximum { throw problem("InvalidHistoryRange") }
          let query = AccountAttachmentQueryFfi(groups: group.map { [$0] } ?? [], senders: sender.map { [$0] } ?? [],
            minTimelineAt: minimum, maxTimelineAt: maximum)
          read = .account(try await kit.accountAttachmentHistoryPage(accountRef: account, query: query, limit: 40, cursor: accountCursor))
        }
        var groupPage: AttachmentPageFfi?
        var accountPage: AccountAttachmentPageFfi?
        switch read {
        case .group(.restartRequired), .account(.restartRequired):
          if let baseline {
            self.historyLock.withLock {
              self.sharedMediaVersions.removeValue(forKey: baseline)
              self.sharedMediaCursors = self.sharedMediaCursors.filter { !$0.value.scope.hasSuffix(":" + baseline) }
            }
          }
          return restart
        case .group(.page(let page)):
          groupPage = page
          accountPage = nil
        case .account(.page(let page)):
          groupPage = nil
          accountPage = page
        }
        let baselineId: String
        var pendingVersion: SharedMediaVersion?
        if let baseline { baselineId = baseline }
        else {
          baselineId = UUID().uuidString
          if let page = groupPage, let group { pendingVersion = .group(group, page.version) }
          else if let page = accountPage { pendingVersion = .account(page.version) }
          else { throw problem("AttachmentHistoryVersionUnavailable") }
        }
        let entries: [(String, AttachmentEntryFfi)]
        if let page = groupPage, let group { entries = page.entries.map { (group, $0) } }
        else if let page = accountPage { entries = page.entries.map { ($0.groupIdHex, $0.entry) } }
        else { throw problem("AttachmentHistoryUnavailable") }
        let shared = entries.filter { item in
          if case .accepted(_, let reference) = item.1.attachment {
            return item.1.role == .shared && item.1.category != .rejected && reference.version == .v2
          }
          return false
        }
        var eligibleGroups: [String: ChatListRowFfi] = [:]
        for conversation in Set(shared.map { $0.0 }) {
          if let row = try kit.chatListRow(accountRef: account, groupIdHex: conversation),
            row.selfMembership == .member, !row.pendingConfirmation, !row.leaveRequestPending, !row.disbanding,
            row.lifecycleState != .unrecoverable {
            eligibleGroups[conversation] = row
          }
        }
        let directGroups = eligibleGroups.keys.filter { eligibleGroups[$0]?.conversationKind == .direct }
        let peers = try await kit.groupMemberIdsPage(accountRef: account, groupIdsHex: Array(directGroups)).reduce(into: [String: String]()) { result, row in
          let others = row.memberIdsHex.filter { $0 != account }
          if others.count == 1 { result[row.groupIdHex] = others[0] }
        }
        let candidates = shared.filter { eligibleGroups[$0.0] != nil && (!directGroups.contains($0.0) || peers[$0.0] != nil) }
        var metadata: [String: [String: TimelineMessageRecordFfi]] = [:]
        for (_, entries) in Dictionary(grouping: candidates, by: { "\($0.0):\($0.1.timelineAt)" }) {
          guard let first = entries.first else { continue }
          let found = try self.timelineRowsAt(kit: kit, account: account, group: first.0,
            at: first.1.timelineAt, targetIds: Set(entries.map { $0.1.messageIdHex }), attachmentType: 5, search: caption)
          metadata[first.0, default: [:]].merge(found) { current, _ in current }
        }
        var localAssets: [String: Document] = [:]
        for (conversation, items) in Dictionary(grouping: candidates, by: { $0.0 }) {
          let targets = items.compactMap { item -> (String, AttachmentLocalTargetFfi)? in
            guard case .accepted(let index, _) = item.1.attachment else { return nil }
            let key = "\(item.1.messageIdHex):\(item.1.sourceMessageIdHex):\(index)"
            return (key, AttachmentLocalTargetFfi(messageIdHex: item.1.messageIdHex,
              sourceMessageIdHex: item.1.sourceMessageIdHex, attachmentIndex: index))
          }
          let assets = try await kit.attachmentLocalAssets(accountRef: account, groupIdHex: conversation, targets: targets.map { $0.1 })
          for (target, asset) in zip(targets, assets) { localAssets["\(conversation):\(target.0)"] = retainedDocument(asset) }
        }
        var rows: [Document] = []
        for (conversation, entry) in candidates {
          guard let row = metadata[conversation]?[entry.messageIdHex], !row.deleted,
            row.invalidationStatus == nil, row.sourceMessageIdHex == entry.sourceMessageIdHex, row.sender == entry.sender,
            case .accepted(let index, let reference) = entry.attachment, reference.version == .v2 else { continue }
          let tag = row.tags.singleOrNil { $0.values.count == 6 && $0.values[0] == "boop-media" && $0.values[1] == String(index) }?.values
          let metadataValues = tag.map { Array($0.dropFirst(2)) }.flatMap { values in
            values.allSatisfy { $0.count <= 192 } ? values : nil
          }
          let asset: Document = ["outcome": "accepted", "index": Double(index), "name": reference.displayName,
            "type": reference.mediaType, "thumbhash": bridgeValue(reference.thumbhash), "dimensions": bridgeValue(reference.dim),
            "plaintextHash": reference.plaintextSha256, "metadata": bridgeValue(metadataValues)]
          rows.append(["group": conversation, "groupLabel": bridgeValue(eligibleGroups[conversation]?.title),
            "peer": bridgeValue(peers[conversation]),
            "message": entry.messageIdHex, "source": entry.sourceMessageIdHex, "sender": row.sender,
            "at": Double(row.timelineAt), "expiresAt": bridgeValue(row.retentionExpiresAt.map(Double.init)),
            "caption": row.plaintext, "item": asset, "category": wireName(entry.category),
            "local": bridgeValue(localAssets["\(conversation):\(entry.messageIdHex):\(entry.sourceMessageIdHex):\(index)"])])
        }
        let cursorScope = queryScope + ":" + baselineId
        if let pendingVersion {
          self.historyLock.withLock { self.sharedMediaVersions[baselineId] = (queryScope, pendingVersion) }
        }
        let continuation: SharedMediaCursor? = groupPage?.nextCursor.map(SharedMediaCursor.group) ??
          accountPage?.nextCursor.map(SharedMediaCursor.account)
        let next = continuation.map { value -> String in
          let id = UUID().uuidString
          self.historyLock.withLock { self.sharedMediaCursors[id] = (cursorScope, value) }
          return id
        }
        groupPage?.nextCursor = nil
        accountPage?.nextCursor = nil
        return ["rows": rows, "next": bridgeValue(next), "baseline": baselineId, "restart": false]
      }
    }
    AsyncFunction("sharedMediaChanges") { (owner: String, baseline: String) async throws -> String in
      try await self.withAccount(owner) { kit, account in
        guard let saved = self.historyLock.withLock({ self.sharedMediaVersions[baseline]?.version }) else {
          return "restart"
        }
        let change: AttachmentHistoryChangeFfi
        switch saved {
        case .account(let version):
          let current = try await kit.accountAttachmentHistoryVersion(accountRef: account)
          change = current.changeSince(previous: version)
        case .group(let group, let version):
          let current = try await kit.attachmentHistoryVersion(accountRef: account, groupIdHex: group)
          change = current.changeSince(previous: version)
        }
        switch change {
        case .unchanged: return "unchanged"
        case .additions: return "additions"
        case .restartRequired:
          self.historyLock.withLock {
            self.sharedMediaVersions.removeValue(forKey: baseline)
            self.sharedMediaCursors = self.sharedMediaCursors.filter { !$0.value.scope.hasSuffix(":" + baseline) }
          }
          return "restart"
        }
      }
    }
    AsyncFunction("sharedMediaRelease") { (handle: String) in
      self.historyLock.withLock {
        _ = self.sharedMediaCursors.removeValue(forKey: handle)
        if self.sharedMediaVersions.removeValue(forKey: handle) != nil {
          self.sharedMediaCursors = self.sharedMediaCursors.filter { !$0.value.scope.hasSuffix(":" + handle) }
        }
      }
    }
    AsyncFunction("recentVoiceNotes") { (sender: String, since: UInt64, onlyOutgoing: Bool, token: String?) async throws -> Document in
      try await self.withAccount(sender) { kit, account in
        let scope = "voice:\(sender):\(since):\(onlyOutgoing)"
        let cursor: AccountAttachmentCursor? = try self.historyLock.withLock {
          guard let token else { return nil }
          guard let saved = self.accountAttachmentHistoryCursors.removeValue(forKey: token), saved.scope == scope else {
            throw problem("AttachmentHistoryCursorMismatch")
          }
          return saved.cursor
        }
        if token == nil {
          self.historyLock.withLock {
            self.accountAttachmentHistoryCursors = self.accountAttachmentHistoryCursors.filter { !$0.value.scope.hasPrefix("voice:\(sender):") }
          }
        }
        let query = AccountAttachmentQueryFfi(groups: [], senders: onlyOutgoing ? [sender] : [], minTimelineAt: since, maxTimelineAt: nil)
        var read = try await kit.accountAttachmentHistoryPage(accountRef: account, query: query, limit: 24, cursor: cursor)
        if case .restartRequired = read {
          read = try await kit.accountAttachmentHistoryPage(accountRef: account, query: query, limit: 24, cursor: nil)
        }
        guard case .page(let pageValue) = read else { throw problem("AttachmentHistoryUnavailable") }
        var page = pageValue
        var metadataByGroup: [String: [String: TimelineMessageRecordFfi]] = [:]
        for (_, items) in Dictionary(grouping: page.entries, by: { "\($0.groupIdHex):\($0.entry.timelineAt)" }) {
          guard let first = items.first else { continue }
          let metadata = try self.timelineRowsAt(kit: kit, account: account, group: first.groupIdHex,
            at: first.entry.timelineAt, targetIds: Set(items.map { $0.entry.messageIdHex }), attachmentType: 3)
          metadataByGroup[first.groupIdHex, default: [:]].merge(metadata) { current, _ in current }
        }
        var notes: [Document] = []
        for item in page.entries {
            let entry = item.entry
            guard entry.category == .audio,
              case .accepted(let index, let reference) = entry.attachment,
              reference.version == .v2, reference.mediaType.hasPrefix("audio/") else { continue }
            guard let row = metadataByGroup[item.groupIdHex]?[entry.messageIdHex], !row.deleted, row.invalidationStatus == nil,
              row.sourceMessageIdHex == entry.sourceMessageIdHex else { continue }
            let source = entry.sourceMessageIdHex
            let matches = row.tags.filter { $0.values.count == 6 && $0.values[0] == "boop-media" &&
              $0.values[1] == String(index) && $0.values[5] == "voice" }
            guard matches.count == 1, let tag = matches.first?.values else { continue }
            let target: [Any] = [item.groupIdHex, row.messageIdHex, source, Int(index)]
            notes.append(["target": target, "hash": reference.plaintextSha256,
              "sender": row.sender, "incoming": row.sender != sender,
              "duration": bridgeValue(mediaDuration(tag[3])),
              "expiresAt": bridgeValue(row.retentionExpiresAt.map { Double($0) * 1000 }),
              "sentAt": Double(row.timelineAt)])
        }
        let continuation = page.nextCursor
        page.nextCursor = nil
        let next = continuation.map { value -> String in
          let id = UUID().uuidString
          self.historyLock.withLock { self.accountAttachmentHistoryCursors[id] = (scope, value) }
          return id
        }
        return ["rows": notes, "next": bridgeValue(next)]
      }
    }
    AsyncFunction("discardFailedSend") { (owner: String, group: String, id: String) async throws -> String in
      try await self.withAccount(owner) {
        try await wireName($0.discardFailedSend(accountRef: $1, groupIdHex: group, messageIdHex: id).outcome)
      }
    }
    AsyncFunction("deleteMessage") { (owner: String, group: String, id: String) async throws in
      try await self.withAccount(owner) { _ = try await $0.deleteMessage(accountRef: $1, groupIdHex: group, targetMessageId: id) }
    }
    AsyncFunction("reportMessage") { (owner: String, group: String, id: String, spam: Bool) async throws in
      try await self.withAccount(owner) {
        _ = try await $0.reportMessage(accountRef: $1, groupIdHex: group, messageId: id, reason: spam ? .spam : .other, explanation: "")
      }
    }
    AsyncFunction("reactToMessage") { (owner: String, group: String, id: String, emoji: String, remove: Bool) async throws in
      try await self.withAccount(owner) { kit, account in
        if remove { _ = try await kit.unreactFromMessageMatching(accountRef: account, groupIdHex: group, targetMessageId: id, emoji: emoji) }
        else { _ = try await kit.reactToMessage(accountRef: account, groupIdHex: group, targetMessageId: id, emoji: emoji) }
      }
    }
    AsyncFunction("markRead") { (owner: String, group: String, id: String) async throws in
      try await self.withAccount(owner) { _ = try $0.markTimelineMessageRead(accountRef: $1, groupIdHex: group, messageIdHex: id) }
    }
    AsyncFunction("setArchived") { (owner: String, group: String, archived: Bool) async throws in
      try await self.withAccount(owner) { _ = try await $0.setGroupArchived(accountRef: $1, groupIdHex: group, archived: archived) }
    }
    AsyncFunction("setPinned") { (owner: String, groups: [String], pinned: Bool) async throws in
      try await protocolCall { try await self.runtime.setPinned(owner: owner, groups, pinned) }
    }
    AsyncFunction("reorderPinnedChats") { (owner: String, visibleOrder: [String]) async throws in
      try await protocolCall { try await self.runtime.reorderPinnedChats(owner: owner, visibleOrder) }
    }
    AsyncFunction("setChatMuted") { (owner: String, group: String, until: Int64?) async throws in
      try await self.withAccount(owner) { _ = try $0.setChatMuted(accountRef: $1, groupIdHex: group, mutedUntilMs: until) }
    }
    AsyncFunction("setChatNotificationMode") { (owner: String, group: String, mode: String) async throws in
      let nativeMode: ChatNotificationModeFfi
      switch mode {
      case "all": nativeMode = .all
      case "mentions": nativeMode = .directMentionsOnly
      default: throw problem("InvalidNotificationMode")
      }
      try await self.withAccount(owner) { _ = try $0.setChatNotificationMode(accountRef: $1, groupIdHex: group, mode: nativeMode) }
    }
    AsyncFunction("clearChatMuted") { (owner: String, group: String) async throws in
      try await self.withAccount(owner) { _ = try $0.clearChatMuted(accountRef: $1, groupIdHex: group) }
    }
    AsyncFunction("watchBlockedUsers") { (owner: String, id: String) async throws in
      try await self.withObservation(id) {
        let stream = try await self.withSigner(owner, foreground: false) { try $0.subscribeBlockedUsers(accountRef: owner) }
        func emit(_ snapshot: BlockListSnapshotFfi) {
          self.sendEvent("blockedUsers", ["id": id, "rows": self.blockListDocument(snapshot)])
        }
        try Task.checkCancellation()
        guard let initial = stream.snapshot() else { throw problem("BlockListUnavailable") }
        emit(initial)
        while let snapshot = try await stream.nextCancellable() {
          try Task.checkCancellation()
          emit(snapshot)
        }
      }
    }
    AsyncFunction("setBlocked") { (owner: String, key: String, blocked: Bool) async throws -> Document in
      try await self.withSigner(owner) { kit in
        if blocked { try await kit.blockUser(accountRef: owner, userAccountIdHex: key) }
        else { try await kit.unblockUser(accountRef: owner, userAccountIdHex: key) }
        let stream = try kit.subscribeBlockedUsers(accountRef: owner)
        guard let snapshot = stream.snapshot() else { throw problem("BlockListUnavailable") }
        return self.blockListDocument(snapshot)
      }
    }
    AsyncFunction("retryConversation") { (owner: String, group: String) async throws in
      try await self.withAccount(owner) { _ = try await $0.retryGroupConvergence(accountRef: $1, groupIdHex: group) }
    }
    AsyncFunction("sendQueuedPoll") { (expectedAccount: String, group: String, question: String, options: [String], multiple: Bool, expiresAt: UInt64?, token: String, tags: [[String]]) async throws -> String in
      try await self.withAccount(expectedAccount) { kit, account in
        return try await kit.submitTaggedPoll(accountRef: account, groupIdHex: group,
          question: question, options: options, pollType: multiple ? .multipleChoice : .singleChoice,
          endsAt: expiresAt, tags: tags, clientToken: token).messageIdHex
      }
    }
    AsyncFunction("vote") { (owner: String, group: String, message: String, selected: [String]) async throws in
      try await self.withAccount(owner) { kit, _ in
        if selected.isEmpty {
          _ = try await kit.withdrawPollVote(accountRef: owner, groupIdHex: group, pollEventId: message)
        } else {
          _ = try await kit.castPollVote(accountRef: owner, groupIdHex: group, pollEventId: message, optionIds: selected)
        }
      }
    }
    AsyncFunction("accountIsUnlinked") { (account: String) async throws -> Bool in
      try await protocolCall { try await self.runtime.accountIsUnlinked(account) }
    }
    AsyncFunction("dismissHistoryNotice") { (account: String, id: String) async throws -> Bool in
      try await self.withSecurityAccount(account) { try await $0.dismissHistoryNotice(accountRef: account, noticeId: id) }
    }
    AsyncFunction("accountRecoveryStatus") { (account: String) async throws -> Document in
      try await self.withSecurityAccount(account) { kit in
        accountRecoveryStatusWire(try await kit.accountRecoveryStatus(accountRef: account))
      }
    }
    AsyncFunction("linkedDevices") { (account: String) async throws -> [Document] in
      try await self.withSecurityAccount(account) { kit in
        try await kit.linkedDevices(accountRef: account).map(linkedDeviceWire)
      }
    }
    AsyncFunction("deviceLinkSnapshot") { (account: String) async throws -> Document in
      try await self.withSecurityAccount(account) { kit in
        deviceLinkSnapshotWire(try await kit.deviceLinkSnapshot(accountRef: account))
      }
    }
    AsyncFunction("deviceLinkActivity") { (account: String) async throws -> [Document]? in
      try await self.withSecurityAccount(account) { kit in
        try await kit.deviceLinkActivity(accountRef: account)?.map(deviceLinkActivityWire)
      }
    }
    AsyncFunction("deviceSecurityStatus") { (account: String) async throws -> Document in
      try await self.withSecurityAccount(account) { kit in
        deviceSecurityStatusWire(try await kit.deviceSecurityStatus(accountRef: account))
      }
    }
    AsyncFunction("peerPqKeyAlerts") { (account: String) async throws -> [Document] in
      try await self.withSecurityAccount(account) { kit in
        try await kit.peerPqKeyAlerts(accountRef: account).map(peerPqKeyAlertWire)
      }
    }
    AsyncFunction("confirmPeerPqKey") { (account: String, peer: String, observedHash: String) async throws in
      try await self.withSecurityAccount(account) { kit in
        try await kit.confirmPeerPqKey(accountRef: account, peerAccountIdHex: peer, observedPqKeyHashHex: observedHash)
      }
    }
    AsyncFunction("dismissPeerPqKeyAlert") { (account: String, peer: String, observedHash: String?) async throws in
      try await self.withSecurityAccount(account) { kit in
        try await kit.dismissPeerPqKeyAlert(accountRef: account, peerAccountIdHex: peer, observedPqKeyHashHex: observedHash)
      }
    }
    AsyncFunction("startDeviceLink") { (account: String) async throws -> Document in
      try await self.withSecurityAccount(account) { kit in
        deviceLinkSnapshotWire(try await kit.startDeviceLink(accountRef: account))
      }
    }
    AsyncFunction("cancelDeviceLink") { (account: String) async throws -> Document in
      try await self.withSecurityAccount(account) { kit in
        deviceLinkSnapshotWire(try await kit.cancelDeviceLink(accountRef: account))
      }
    }
    AsyncFunction("confirmDeviceLinkMatch") { (account: String, code: [String]) async throws -> Document in
      try await self.withSecurityAccount(account) { kit in
        guard case .some(.comparing(let current)) = (try await kit.deviceLinkSnapshot(accountRef: account)).newDevice,
              current.map(\.emoji) == code else { throw problem("PairingChanged") }
        return deviceLinkSnapshotWire(try await kit.confirmDeviceLinkMatch(accountRef: account))
      }
    }
    AsyncFunction("reportDeviceLinkMismatch") { (account: String, code: [String]) async throws -> Document in
      try await self.withSecurityAccount(account) { kit in
        guard case .some(.comparing(let current)) = (try await kit.deviceLinkSnapshot(accountRef: account)).newDevice,
              current.map(\.emoji) == code else { throw problem("PairingChanged") }
        return deviceLinkSnapshotWire(try await kit.reportDeviceLinkMismatch(accountRef: account))
      }
    }
    AsyncFunction("linkDevice") { (account: String, prompt: String, code: [String], label: String, allChats: Bool, history: Bool) async throws -> Document in
      try await self.withSecurityAccount(account) { kit in
        let state = try await kit.deviceLinkSnapshot(accountRef: account).prompts.first { $0.promptId == prompt }?.state
        guard case .some(.comparing(let current)) = state,
              current.map(\.emoji) == code else { throw problem("PairingChanged") }
        return deviceLinkSnapshotWire(try await kit.linkDevice(accountRef: account, promptId: prompt, label: label, addToAllChats: allChats, bringHistory: history))
      }
    }
    AsyncFunction("reportDeviceLinkPromptMismatch") { (account: String, prompt: String, code: [String]) async throws -> Document in
      try await self.withSecurityAccount(account) { kit in
        let state = try await kit.deviceLinkSnapshot(accountRef: account).prompts.first { $0.promptId == prompt }?.state
        guard case .some(.comparing(let current)) = state,
              current.map(\.emoji) == code else { throw problem("PairingChanged") }
        return deviceLinkSnapshotWire(try await kit.reportDeviceLinkPromptMismatch(accountRef: account, promptId: prompt))
      }
    }
    AsyncFunction("declineDeviceLink") { (account: String, prompt: String) async throws -> Document in
      try await self.withSecurityAccount(account) { kit in
        deviceLinkSnapshotWire(try await kit.declineDeviceLink(accountRef: account, promptId: prompt))
      }
    }
    AsyncFunction("renameLinkedDevice") { (account: String, slot: String, label: String) async throws in
      try await self.withSecurityAccount(account) { kit in
        try await kit.renameLinkedDevice(accountRef: account, slotIdHex: slot, label: label)
      }
    }
    AsyncFunction("updateLinkedDeviceSettings") { (account: String, slot: String, allChats: Bool?, history: Bool?, keep: Bool?) async throws in
      try await self.withSecurityAccount(account) { kit in
        try await kit.updateLinkedDeviceSettings(accountRef: account, slotIdHex: slot, addToAllChats: allChats, bringHistory: history, keepWhileInactive: keep)
      }
    }
    AsyncFunction("removeLinkedDevice") { (account: String, slot: String) async throws in
      try await self.withSecurityAccount(account) { kit in
        try await kit.removeLinkedDevice(accountRef: account, slotIdHex: slot)
      }
    }
    AsyncFunction("unrecognizedSignIns") { (account: String) async throws -> [Document] in
      try await self.withSecurityAccount(account) { kit in
        try await kit.unrecognizedSignIns(accountRef: account).map(unrecognizedSignInWire)
      }
    }
    AsyncFunction("checkSignIns") { (account: String) async throws -> [Document] in
      try await self.withSecurityAccount(account) { kit in
        try await kit.checkSignIns(accountRef: account).map(unrecognizedSignInWire)
      }
    }
    AsyncFunction("answerSignIn") { (account: String, slot: String, response: String) async throws in
      try await self.withSecurityAccount(account) { kit in
        let answer: SignInResponseFfi
        switch response {
        case "notNow": answer = .notNow
        case "reject": answer = .reject
        case "dismiss": answer = .dismiss
        default: throw problem("InvalidSignInResponse")
        }
        try await kit.answerSignIn(accountRef: account, slotIdHex: slot, response: answer)
      }
    }
    AsyncFunction("compromiseWarning") { (account: String) async throws -> [Document] in
      try await self.withSecurityAccount(account) { kit in
        try await kit.compromiseWarning(accountRef: account).map(compromiseWarningWire)
      }
    }
    AsyncFunction("dismissCompromiseWarning") { (account: String) async throws in
      try await self.withSecurityAccount(account) { kit in
        try await kit.dismissCompromiseWarning(accountRef: account)
      }
    }
    AsyncFunction("startFresh") { (account: String) async throws in
      try await self.withSecurityAccount(account) { kit in
        try await kit.startFresh(accountRef: account)
      }
    }
    AsyncFunction("startedFresh") { (account: String) async throws -> Bool in
      try await self.withSecurityAccount(account) { kit in
        try await kit.startedFresh(accountRef: account)
      }
    }
    AsyncFunction("chatHistoryImports") { (account: String) async throws -> [Document] in
      try await self.withSecurityAccount(account) { kit in
        try await kit.chatHistoryImports(accountRef: account).map(chatHistoryImportWire)
      }
    }
    AsyncFunction("keyPackageRefreshOverdue") { (account: String) async throws -> Bool in
      try await self.withSecurityAccount(account) { kit in
        try await kit.keyPackageRefreshOverdue(accountRef: account)
      }
    }
    AsyncFunction("removedDeviceLeftoverChats") { (account: String) async throws -> Int in
      try await self.withSecurityAccount(account) { kit in
        Int(try await kit.removedDeviceLeftoverChats(accountRef: account))
      }
    }
    AsyncFunction("chatsClosedToLinkedDevices") { (account: String) async throws -> [Document] in
      try await self.withSecurityAccount(account) { kit in
        try await kit.chatsClosedToLinkedDevices(accountRef: account).map(closedChatWire)
      }
    }
    AsyncFunction("resetDeviceGroupForRepair") { (account: String) async throws -> Document in
      try await self.withSecurityAccount(account) { kit in
        deviceLinkSnapshotWire(try await kit.resetDeviceGroupForRepair(accountRef: account))
      }
    }
    AsyncFunction("rotateKeyPackage") { (account: String) async throws in
      try await self.withSecurityAccount(account) { kit in
        _ = try await kit.rotateKeyPackage(accountRef: account)
      }
    }
    AsyncFunction("dismissDeviceGroupMoveSibling") { (account: String, move: String, slot: String) async throws -> Document in
      try await self.withSecurityAccount(account) { kit in
        deviceLinkSnapshotWire(try await kit.dismissDeviceGroupMoveSibling(accountRef: account, moveId: move, slotIdHex: slot))
      }
    }
    AsyncFunction("accountDevicesActivation") { (account: String, group: String) async throws -> Document in
      try await self.withSecurityAccount(account) { kit in
        accountDevicesReadinessWire(try await kit.accountDevicesActivation(accountRef: account, groupIdHex: group))
      }
    }
    AsyncFunction("enableAccountDevices") { (account: String, group: String) async throws in
      try await self.withSecurityAccount(account) { kit in
        _ = try await kit.enableAccountDevices(accountRef: account, groupIdHex: group)
      }
    }
    OnDestroy { Task { try? await self.closeAccount(closeRuntime: true) } }
  }

  private func closeAccount(owner: String? = nil, closeRuntime: Bool = false, pauseMessaging: Bool = false) async throws {
    try await Task {
      try await socialLifecycleGate.withLock {
        if let owner, !(await self.runtime.ownsSession(owner)) { return }
        try await self.closeAccountBody(closeRuntime: closeRuntime, pauseMessaging: pauseMessaging)
      }
    }.value
  }

  private func closeAccountBody(closeRuntime: Bool, pauseMessaging: Bool) async throws {
    if closeRuntime, let owner = existingSocialHost() {
      do {
        try await owner.shutdown()
        socialOwnerLock.withLock {
          if storedSocialOwner === owner { storedSocialOwner = nil }
        }
      } catch { NSLog("[BoopMarmot] Social shutdown failed: %@", String(describing: error)) }
    }
    if closeRuntime {
      let ids = accountObservationLock.withLock { Array(accountObservations.keys) }
      for id in ids { await stopAccountEvents(id) }
    }
    defer {
      historyLock.withLock {
        sharedMediaCursors.removeAll()
        sharedMediaVersions.removeAll()
        accountAttachmentHistoryCursors.removeAll()
      }
    }
    let work = directoryLock.withLock { () -> [Task<Void, Error>] in
      let work = observations.values.compactMap(\.task)
      observations.removeAll()
      return work
    }
    for task in work { task.cancel() }
    for task in work { _ = await task.result }
    uploadLock.withLock { uploads.values.forEach { $0.cancel() } }
    try await runtime.close(closeRuntime: closeRuntime, pauseMessaging: pauseMessaging) { [weak self] id in
      self?.sendEvent("windowClosed", ["id": id, "code": "AccountClosed"])
    }
  }

  private func registerUpload(_ token: String, control: MediaFileTransferControlFfi = MediaFileTransferControlFfi()) throws -> MediaFileTransferControlFfi {
    try uploadLock.withLock {
      guard uploads[token] == nil else { throw problem("TransferInProgress") }
      uploads[token] = control
      return control
    }
  }

  private func sealedUploadInputs(_ account: String, _ files: [[String: String]]) throws -> [MediaFileUploadAttachmentRequestFfi] {
    let base = URL(fileURLWithPath: NSHomeDirectory()).resolvingSymlinksInPath().path + "/"
    guard !files.isEmpty, files.count <= 64 else { throw problem("InvalidMedia") }
    return try files.map { file in
      guard let raw = file["path"], let name = file["name"], let type = file["type"],
            let rawSize = file["size"], let size = UInt64(rawSize),
            let keyHex = file["keyHex"], keyHex.range(of: "^[0-9a-fA-F]{64}$", options: .regularExpression) != nil else {
        throw problem("InvalidMedia")
      }
      let inputURL = URL(fileURLWithPath: raw)
      let path = inputURL.resolvingSymlinksInPath().path
      let resource = try inputURL.resourceValues(forKeys: [.isSymbolicLinkKey, .isRegularFileKey])
      guard path.hasPrefix(base), resource.isSymbolicLink != true, resource.isRegularFile == true else {
        throw problem("InvalidMediaPath")
      }
      guard size > 0, size <= maxFileMediaCiphertextBytes() - 16 else { throw problem("InvalidMediaPath") }
      try requireOutgoingStagePath(account, URL(fileURLWithPath: path))
      return MediaFileUploadAttachmentRequestFfi(sourcePath: path,
        expectedSize: size, fileName: name, mediaType: type,
        dim: file["dimensions"], thumbhash: file["thumbhash"])
    }
  }

  private func requireOutgoingStagePath(_ account: String, _ file: URL) throws {
    guard let documents = FileManager.default.urls(for: .documentDirectory, in: .userDomainMask).first else {
      throw problem("InvalidMediaPath")
    }
    let accountHash = SHA256.hash(data: Data(account.utf8)).map { String(format: "%02x", $0) }.joined()
    let rootPath = documents.appendingPathComponent("outgoing-media", isDirectory: true)
    let rootValues = try rootPath.resourceValues(forKeys: [.isSymbolicLinkKey, .isDirectoryKey])
    let root = rootPath.resolvingSymlinksInPath()
    guard rootValues.isSymbolicLink != true, rootValues.isDirectory == true,
          root.deletingLastPathComponent().path == documents.path else { throw problem("InvalidMediaPath") }
    let accountPath = root.appendingPathComponent(accountHash, isDirectory: true)
    let accountValues = try accountPath.resourceValues(forKeys: [.isSymbolicLinkKey, .isDirectoryKey])
    let accountDirectory = accountPath.resolvingSymlinksInPath()
    guard accountValues.isSymbolicLink != true, accountValues.isDirectory == true,
          accountDirectory.deletingLastPathComponent().path == root.path else { throw problem("InvalidMediaPath") }
    let parent = file.deletingLastPathComponent().resolvingSymlinksInPath()
    let operationValues = try parent.resourceValues(forKeys: [.isSymbolicLinkKey, .isDirectoryKey])
    let operation = parent.lastPathComponent
    let parentAccount = parent.deletingLastPathComponent().standardizedFileURL
    let validOperation = UUID(uuidString: operation).map { $0.uuidString.lowercased() == operation.lowercased() } == true
    guard operationValues.isSymbolicLink != true, operationValues.isDirectory == true,
          parentAccount.path == accountDirectory.path, validOperation,
          file.lastPathComponent.range(of: "^[0-9]+\\.stage$", options: .regularExpression) != nil else {
      throw problem("InvalidMediaPath")
    }
  }

  private func withObservation(_ id: String, work: @escaping () async throws -> Void) async throws {
    let task = directoryLock.withLock { () -> Task<Void, Error>? in
      guard var observation = observations[id], observation.task == nil else { return nil }
      let task = Task { try await work() }
      observation.task = task
      observations[id] = observation
      return task
    }
    guard let task else { throw problem("AccountClosed") }
    defer { _ = directoryLock.withLock { observations.removeValue(forKey: id) } }
    try await task.value
  }

  private func blockListDocument(_ snapshot: BlockListSnapshotFfi) -> Document {
    ["revision": String(snapshot.revision), "keys": snapshot.users.map { $0.publicKey }]
  }

  private func withSigner<T>(_ key: String, foreground: Bool = true, _ call: (Marmot) async throws -> T) async throws -> T {
    try await protocolCall {
      guard !foreground || attachmentLock.withLock({ isForeground }) else { throw problem("AccountClosed") }
      let lease = try await runtime.beginSignerCall(key)
      do {
        let result = try await call(lease.kit)
        await runtime.endCall(signerGeneration: lease.generation)
        return result
      } catch {
        await runtime.endCall(signerGeneration: lease.generation)
        throw error
      }
    }
  }

  private func socialHost() -> SocialNativeOwner {
    socialOwnerLock.withLock {
      if let current = storedSocialOwner { return current }
      let created = SocialNativeOwner(runtime: runtime, foregroundState: { [weak self] in
        guard let self else { return (false, 0) }
        return self.attachmentLock.withLock { (self.isForeground, self.foregroundGeneration) }
      })
      storedSocialOwner = created
      return created
    }
  }

  private func existingSocialHost() -> SocialNativeOwner? {
    socialOwnerLock.withLock { storedSocialOwner }
  }

  private func socialStorageRoot(create: Bool) throws -> URL {
    let base = try FileManager.default.url(
      for: .applicationSupportDirectory, in: .userDomainMask, appropriateFor: nil, create: true
    )
    let root = base.appendingPathComponent("boop-social", isDirectory: true)
    if create {
      try FileManager.default.createDirectory(at: root, withIntermediateDirectories: true)
      var values = URLResourceValues()
      values.isExcludedFromBackup = true
      var mutableRoot = root
      try mutableRoot.setResourceValues(values)
    }
    return root
  }

  private func cleanupSocialAccount(_ account: String) async throws {
    guard account.range(of: "^[0-9a-f]{64}$", options: .regularExpression) != nil else {
      throw problem("SocialCleanupFailedAfterAccountRemoval")
    }
    do {
      let root = try socialStorageRoot(create: false)
      let accountDirectory = root.appendingPathComponent(account, isDirectory: true)
      if let owner = existingSocialHost() {
        try await owner.removeAccount(account, storageRoot: root.path)
      } else if FileManager.default.fileExists(atPath: accountDirectory.path) {
        let cleanupOwner = SocialNativeOwner(runtime: runtime, foregroundState: { (false, 0) })
        try await cleanupOwner.removeAccount(account, storageRoot: root.path)
        try await cleanupOwner.shutdown()
      }
      try SocialStorageKey.remove(account: account)
      try clearPendingSocialCleanup(account)
    } catch {
      throw problem("SocialCleanupFailedAfterAccountRemoval")
    }
  }

  private func pendingSocialCleanupDirectory(create: Bool) throws -> URL {
    let directory = try socialStorageRoot(create: create).appendingPathComponent("pending-cleanup", isDirectory: true)
    if create { try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true) }
    return directory
  }

  private func markPendingSocialCleanup(_ account: String) throws {
    guard account.range(of: "^[0-9a-f]{64}$", options: .regularExpression) != nil else {
      throw problem("SocialCleanupFailedAfterAccountRemoval")
    }
    let record = try pendingSocialCleanupDirectory(create: true).appendingPathComponent(account)
    try Data(account.utf8).write(to: record, options: .atomic)
    guard try Data(contentsOf: record) == Data(account.utf8) else {
      throw problem("SocialCleanupFailedAfterAccountRemoval")
    }
  }

  private func clearPendingSocialCleanup(_ account: String) throws {
    let record = try pendingSocialCleanupDirectory(create: false).appendingPathComponent(account)
    if FileManager.default.fileExists(atPath: record.path) { try FileManager.default.removeItem(at: record) }
  }

  private func recoverPendingSocialCleanup(existingAccounts: Set<String>) async {
    guard let directory = try? pendingSocialCleanupDirectory(create: false),
      let records = try? FileManager.default.contentsOfDirectory(at: directory, includingPropertiesForKeys: nil) else { return }
    for record in records {
      let account = record.lastPathComponent
      guard account.range(of: "^[0-9a-f]{64}$", options: .regularExpression) != nil else {
        try? FileManager.default.removeItem(at: record)
        continue
      }
      if existingAccounts.contains(account) {
        try? clearPendingSocialCleanup(account)
      } else {
        try? await cleanupSocialAccount(account)
      }
    }
  }

  /// Bootstrap and policy updates are native-owner APIs; no JavaScript route is registered.
  func activateSocialForNativeOwner(account: String) async throws -> SocialSession {
    try await socialLifecycleGate.withLock {
      try await withSigner(account) { _ in () }
      let owner = socialHost()
      let root = try socialStorageRoot(create: true)
      let (foreground, generation) = attachmentLock.withLock { (isForeground, foregroundGeneration) }
      return try await owner.activate(
        account: account, storageRoot: root.path,
        foreground: foreground, foregroundGeneration: generation
      )
    }
  }

  func setSocialAuthorizationForNativeOwner(current: SocialSession, enabled: Bool, unlocked: Bool) async throws {
    try await existingSocialHost()?.setPolicy(current: current, enabled: enabled, unlocked: unlocked)
  }

  private func withSecurityAccount<T>(_ key: String, _ call: (Marmot) async throws -> T) async throws -> T {
    try await protocolCall {
      guard self.attachmentLock.withLock({ self.isForeground }) else { throw problem("AccountClosed") }
      let lease = try await self.runtime.beginSignerCall(key)
      do {
        let result = try await call(lease.kit)
        await self.runtime.endCall(signerGeneration: lease.generation)
        return result
      } catch {
        await self.runtime.endCall(signerGeneration: lease.generation)
        throw error
      }
    }
  }

  private func startAccountEvents(_ id: String, _ account: String) async throws {
    let (events, unlinked) = try await runtime.beginAccountEvents(account)
    await stopAccountEvents(id)
    accountObservationLock.withLock {
      let task = Task { [weak self] in
        do {
          while !Task.isCancelled, let event = try await events.nextCancellable() {
            guard !Task.isCancelled, let module = self else { break }
            guard let (eventAccount, kind) = module.accountEvent(event), eventAccount == account else { continue }
            if kind == "deviceUnlinked" {
              try? await module.retireSocialOwner(account)
            }
            var payload: Document = ["account": account, "subscriptionId": id, "kind": kind]
            if case .inviteDeliveryChanged(_, _, let delivery) = event {
              payload["group"] = delivery.groupIdHex
            }
            module.sendEvent("accountEvent", payload)
          }
        } catch {
          // Closing the runtime or canceling the task ends the receive.
        }
        guard let self else { return }
        let removed = self.accountObservationLock.withLock {
          guard let current = self.accountObservations[id], current.events === events else { return false }
          self.accountObservations.removeValue(forKey: id)
          return true
        }
        if removed { self.sendEvent("accountEvent", ["account": account, "subscriptionId": id, "kind": "ended"]) }
      }
      accountObservations[id] = (account, events, task)
    }
    // Subscription is established before the persisted-state read in Runtime;
    // queued events cover an unlink racing this initial snapshot.
    if unlinked {
      try? await retireSocialOwner(account)
      sendEvent("accountEvent", ["account": account, "subscriptionId": id, "kind": "deviceUnlinked"])
    }
  }

  private func stopAccountEvents(_ id: String) async {
    let observation = accountObservationLock.withLock { accountObservations.removeValue(forKey: id) }
    guard let observation else { return }
    observation.task.cancel()
    await observation.task.value
    sendEvent("accountEvent", ["account": observation.account, "subscriptionId": id, "kind": "ended"])
  }

  private func stopAccountEvents(for account: String) async {
    let ids = accountObservationLock.withLock {
      accountObservations.filter { $0.value.account == account }.map(\.key)
    }
    for id in ids { await stopAccountEvents(id) }
  }

  private func accountEvent(_ event: MarmotEventFfi) -> (String, String)? {
    switch event {
    case .linkedDevicesChanged(let accountIdHex, _): return (accountIdHex, "linkedDevicesChanged")
    case .keyPackageRefreshOverdueChanged(let accountIdHex, _): return (accountIdHex, "keyPackageRefreshOverdueChanged")
    case .unrecognizedSignInsChanged(let accountIdHex, _): return (accountIdHex, "unrecognizedSignInsChanged")
    case .compromiseWarningChanged(let accountIdHex, _): return (accountIdHex, "compromiseWarningChanged")
    case .deviceLinkChanged(let accountIdHex, _): return (accountIdHex, "deviceLinkChanged")
    case .deviceLinkActivityChanged(let accountIdHex, _): return (accountIdHex, "deviceLinkActivityChanged")
    case .peerPqKeyAlertsChanged(let accountIdHex, _): return (accountIdHex, "peerPqKeyAlertsChanged")
    case .chatHistoryImportsChanged(let accountIdHex, _): return (accountIdHex, "chatHistoryImportsChanged")
    case .historyNoticesChanged(let accountIdHex, _), .recoveryStatusChanged(let accountIdHex, _): return (accountIdHex, "recoveryStatusChanged")
    case .deviceUnlinked(let accountIdHex, _): return (accountIdHex, "deviceUnlinked")
    case .messageReceived(let received): return (received.accountIdHex, "retentionChanged")
    case .groupJoined(let accountIdHex, _, _), .groupStateUpdated(let accountIdHex, _, _):
      return (accountIdHex, "conversationGroupsChanged")
    case .relayHealthChanged(let accountIdHex, _): return (accountIdHex, "relayHealthChanged")
    case .inviteDeliveryChanged(let accountIdHex, _, _): return (accountIdHex, "inviteDeliveryChanged")
    case .pendingExternalTreeInvitesChanged(let accountIdHex, _): return (accountIdHex, "pendingExternalTreeInvitesChanged")
    default: return nil
    }
  }

  private func signOutOutcomeWire(_ outcome: SignOutOutcomeFfi) -> Document {
    ["keyPackagesDeleted": Int(outcome.keyPackagesDeleted),
      "keyPackageFailures": outcome.keyPackageFailures.map { ["eventId": $0.eventIdHex, "reason": $0.reason] },
      "localCleanup": ["completed": outcome.localCleanup.completed, "reason": bridgeValue(outcome.localCleanup.reason)]]
  }

  private func wipeOutcomeWire(_ outcome: WipeOutcomeFfi) -> Document {
    ["groupsLeft": Int(outcome.groupsLeft),
      "groupLeaveFailures": outcome.groupLeaveFailures.map { ["groupId": $0.groupIdHex, "reason": $0.reason] },
      "keyPackagesDeleted": Int(outcome.keyPackagesDeleted),
      "keyPackageFailures": outcome.keyPackageFailures.map { ["eventId": $0.eventIdHex, "reason": $0.reason] },
      "localCleanup": ["completed": outcome.localCleanup.completed, "reason": bridgeValue(outcome.localCleanup.reason)],
      "localAccountRemoved": outcome.localCleanup.completed,
      "groupsLeftToSiblings": Int(outcome.groupsLeftToSiblings),
      "siblingsNotReached": outcome.siblingsNotReached]
  }

  private func withAccount<T>(_ expected: String, _ call: (Marmot, String) async throws -> T) async throws -> T {
    try await protocolCall {
      let account = try await runtime.beginAccountCall(expected)
      do {
        let result = try await call(account.kit, account.key)
        await runtime.endCall()
        return result
      } catch {
        await runtime.endCall()
        throw error
      }
    }
  }
}

private func backupDocument(_ settings: BackupSettingsFfi, _ restore: BackupRestoreStatusFfi) -> Document {
  ["enabled": settings.enabled, "thisDeviceWrites": settings.thisDeviceWrites,
   "phase": wireName(restore.phase), "operation": bridgeValue(restore.operation),
   "imported": Double(restore.importedEvents),
   "failed": Double(restore.failedArchives) + Double(restore.failedBundles),
   "skipped": Double(restore.skippedBundles)]
}

private func withAttachmentAttempt<T>(
  _ attempt: AttachmentCancellation,
  operation: () async throws -> T
) async rethrows -> T {
  do {
    let result = try await operation()
    await attempt.finish()
    return result
  } catch {
    await attempt.finish()
    throw error
  }
}

private func projectProfile(_ item: CachedIdentityProjectionFfi) -> Document? {
  guard let key = item.accountIdHex, let profile = item.profile else { return nil }
  return profileDocument(key, profile, item.website, item.bot)
}

private func retainedDocument(_ asset: AttachmentLocalAssetFfi) -> Document? {
  guard asset.reference != nil, let verification = asset.verification else { return nil }
  return ["bytes": Double(asset.byteCount), "verification": verificationDocument(verification)]
}

private func verificationDocument(_ value: AttachmentVerificationFfi) -> Document {
  ["kind": wireName(value.kind), "declaredMediaType": value.declaredMediaType,
   "declaredMatch": wireName(value.declaredMatch), "openClass": wireName(value.openClass),
   "fileName": value.fileName]
}

private struct AttachmentCancelControl: @unchecked Sendable {
  let run: () async -> Void
}

private func retryDraftEdit<T>(_ edit: () throws -> T) throws -> T {
  for attempt in 0..<3 {
    do {
      return try edit()
    } catch MarmotKitError.MessageDraftRevisionConflict where attempt < 2 {
      continue
    }
  }
  throw problem("MessageDraftRevisionConflict")
}

private actor AttachmentCancellation {
  private let admittedAtRegistration: Bool
  private let generationAtRegistration: UInt64
  private var started = false
  private var cancelled = false
  private var finished = false
  private var control: AttachmentCancelControl?
  private var controlWaiter: CheckedContinuation<AttachmentCancelControl?, Never>?
  private var cancellationTask: Task<Void, Never>?

  init(admitted: Bool, generation: UInt64) {
    admittedAtRegistration = admitted
    generationAtRegistration = generation
  }

  func start(isForeground: Bool, generation: UInt64) -> Bool {
    guard admittedAtRegistration, isForeground, generation == generationAtRegistration,
          !cancelled, !finished else { return false }
    started = true
    return true
  }

  func isAdmitted(isForeground: Bool, generation: UInt64) -> Bool {
    admittedAtRegistration && isForeground && generation == generationAtRegistration && !cancelled && !finished
  }

  func isCancelled() -> Bool { cancelled }

  func installControl(_ operation: @escaping () async -> Void) async {
    let installed = AttachmentCancelControl(run: operation)
    control = installed
    controlWaiter?.resume(returning: installed)
    controlWaiter = nil
    if let cancellationTask { await cancellationTask.value }
  }

  func cancel() async {
    guard !finished else { return }
    cancelled = true
    guard started else {
      finished = true
      return
    }
    if cancellationTask == nil {
      cancellationTask = Task { [weak self] in
        guard let operation = await self?.waitForControl() else { return }
        await operation.run()
      }
    }
    if let cancellationTask { await cancellationTask.value }
  }

  func finish() async {
    finished = true
    controlWaiter?.resume(returning: nil)
    controlWaiter = nil
    if let cancellationTask { await cancellationTask.value }
  }

  private func waitForControl() async -> AttachmentCancelControl? {
    if let control { return control }
    if finished { return nil }
    return await withCheckedContinuation { controlWaiter = $0 }
  }
}

private let maxGroupImage = 4 * 1024 * 1024

private func socialPickerFile(_ value: String) throws -> URL {
  guard value.utf8.count <= 4_096, let input = URL(string: value), input.isFileURL,
    input.host == nil || input.host?.isEmpty == true,
    input.query == nil, input.fragment == nil else { throw problem("SocialUnsafeMedia") }
  let file = input.resolvingSymlinksInPath().standardizedFileURL
  guard file.isFileURL else { throw problem("SocialUnsafeMedia") }
  let manager = FileManager.default
  guard let caches = manager.urls(for: .cachesDirectory, in: .userDomainMask).first else {
    throw problem("SocialUnsafeMedia")
  }
  let cacheRoot = caches.resolvingSymlinksInPath().standardizedFileURL
  let roots = ["ImagePicker", "DocumentPicker"].compactMap { name -> URL? in
    let expected = cacheRoot.appendingPathComponent(name, isDirectory: true)
    guard let values = try? expected.resourceValues(forKeys: [.isDirectoryKey]), values.isDirectory == true else { return nil }
    let resolved = expected.resolvingSymlinksInPath().standardizedFileURL
    guard resolved.path == expected.path else { return nil }
    return resolved
  }
  guard roots.contains(where: { file.deletingLastPathComponent().path == $0.path }) else { throw problem("SocialUnsafeMedia") }
  return file
}

private func searchResultDocument(_ row: UserDirectorySearchResultFfi) -> Document {
  ["key": row.accountIdHex, "profile": bridgeValue(row.profile.map { profileDocument(row.accountIdHex, $0, nil, false) })]
}

private func profileDocument(_ key: String, _ profile: UserProfileMetadataFfi, _ website: String?, _ bot: Bool) -> Document {
  var result: Document = ["key": key, "bot": bot]
  result["name"] = profile.name
  result["displayName"] = profile.displayName
  result["about"] = profile.about
  result["picture"] = profile.picture
  result["banner"] = profile.banner
  result["nip05"] = profile.nip05
  result["lud16"] = profile.lud16
  result["website"] = website
  return result
}

private func groupImageInput(_ path: String) throws -> Data {
  let home = URL(fileURLWithPath: NSHomeDirectory()).resolvingSymlinksInPath().path + "/"
  let file = URL(fileURLWithPath: path).resolvingSymlinksInPath()
  let values = try file.resourceValues(forKeys: [.isRegularFileKey, .fileSizeKey])
  guard file.path.hasPrefix(home), values.isRegularFile == true, let size = values.fileSize, (1...maxGroupImage).contains(size) else {
    throw problem("InvalidMediaPath")
  }
  let input = try FileHandle(forReadingFrom: file)
  defer { try? input.close() }
  let bytes = try input.read(upToCount: maxGroupImage + 1) ?? Data()
  guard (1...maxGroupImage).contains(bytes.count) else { throw problem("InvalidMedia") }
  return bytes
}

actor Runtime {
  struct SignerLease {
    let kit: Marmot
    let generation: UUID
  }

  struct Account {
    var repair: RelayRepairProposalFfi?
    let generation = UUID()
    let key: String
    let kit: Marmot
  }

  private struct Configuration: Equatable {
    let general: [String]
    let discovery: [String]
    let origin: String?
    let chatRead: [String]?
    let chatAccount: String?
  }

  private var kit: Marmot?
  private var identityImport: (token: String, prepared: PreparedIdentityImport)?
  private var cancelledImport: String?
  private var configuration: Configuration?
  private var started = false
  private var accountCalls = 0
  private var accountDrained: [CheckedContinuation<Void, Never>] = []
  private var drained: [CheckedContinuation<Void, Never>] = []
  private var signerGeneration = UUID()
  private var signerCalls: [UUID: Int] = [:]
  private var signerDrained: [UUID: [CheckedContinuation<Void, Never>]] = [:]
  private var active: Account?
  private var signerAccount: String?
  private var transitioningAccounts = Set<String>()
  private var changingAccount = false
  private var transitionWaiters: [CheckedContinuation<Void, Never>] = []
  private var windows: [String: NativeWindow] = [:]
  private var windowGenerations: [String: UUID] = [:]
  private var latestWindows: [String: Document] = [:]
  private var observers: [String: Task<Void, Never>] = [:]

  func ownsSession(_ owner: String) -> Bool { (active?.key ?? signerAccount) == owner }

  func account(_ expected: String? = nil) throws -> Account {
    guard let active, !changingAccount, expected == nil || expected == active.key else { throw problem("AccountClosed") }
    guard try availableSigner(active.kit, active.key) else { throw problem("AccountSignedOut") }
    return active
  }

  func rememberRepair(_ owner: String, _ proposal: RelayRepairProposalFfi) throws {
    _ = try account(owner)
    active?.repair = proposal
  }

  func takeRepair(_ owner: String, id: String) throws -> RelayRepairProposalFfi {
    guard let proposal = try account(owner).repair, proposal.proposalId == id,
          proposal.mode == .applicable else { throw problem("StaleRelayRepairProposal") }
    active?.repair = nil
    return proposal
  }

  func beginAccountCall(_ expected: String? = nil) throws -> Account {
    let current = try account(expected)
    accountCalls += 1
    return current
  }

  func setPinned(owner: String, _ groups: [String], _ pinned: Bool) throws {
    let account = try account(owner)
    for group in groups.reversed() {
      _ = try account.kit.setChatPinned(accountRef: account.key, groupIdHex: group, pinned: pinned)
    }
  }

  func reorderPinnedChats(owner: String, _ visibleOrder: [String]) throws {
    let account = try account(owner)
    let current = try account.kit.chatList(accountRef: account.key, includeArchived: true)
      .filter { $0.pinned }.map { $0.groupIdHex }
    let requested = Set(visibleOrder)
    guard requested.count == visibleOrder.count else { throw problem("InvalidPinOrder") }
    let currentSet = Set(current)
    let reordered = visibleOrder.filter { currentSet.contains($0) }
    // Replace only the slots from this drop. Hidden pins and concurrent new pins keep their places.
    var merged = current
    let slots = current.indices.filter { requested.contains(current[$0]) }
    for (slot, group) in zip(slots, reordered) { merged[slot] = group }
    if merged != current {
      _ = try account.kit.setPinnedChatOrder(accountRef: account.key, orderedGroupIds: merged)
    }
  }

  func selectSigner(_ key: String) throws -> Document {
    guard transitioningAccounts.isEmpty else { throw problem("AccountBusy") }
    guard signerAccount == nil || signerAccount == key else { throw problem("AccountBusy") }
    let kit = try existingRuntime()
    guard try availableSigner(kit, key) else { throw problem("AccountSignedOut") }
    _ = try kit.localAccountKeyPackages(accountRef: key)
    let profile = try kit.userProfile(accountIdHex: key)
    if signerAccount != key {
      signerAccount = key
      signerGeneration = UUID()
    }
    return ["name": bridgeValue(profile?.displayName ?? profile?.name), "about": bridgeValue(profile?.about)]
  }

  private func availableSigner(_ kit: Marmot, _ key: String) throws -> Bool {
    try kit.listAccounts().contains { $0.accountIdHex == key && $0.localSigning && !$0.signedOut && !$0.unlinked }
  }

  func beginSignerCall(_ key: String) throws -> SignerLease {
    guard !transitioningAccounts.contains(key) else { throw problem("AccountClosed") }
    guard signerAccount == key else { throw problem("AccountClosed") }
    let kit = try existingRuntime()
    guard try availableSigner(kit, key) else { throw problem("AccountSignedOut") }
    signerCalls[signerGeneration, default: 0] += 1
    return SignerLease(kit: kit, generation: signerGeneration)
  }

  func socialEligible(_ key: String) throws -> Bool {
    guard signerAccount == key, !transitioningAccounts.contains(key) else { return false }
    return try availableSigner(existingRuntime(), key)
  }

  func socialSignEvent(
    account: String, unsignedJson: String, foreground: @Sendable () -> Bool
  ) async throws -> String {
    try await withSocialMdk(account, foreground: foreground) { kit in
      try await kit.signNostrEvent(accountRef: account, unsignedJson: unsignedJson)
    }
  }

  func socialCipher(
    _ request: CipherRequest, foreground: @Sendable () -> Bool
  ) async throws -> String {
    try await withSocialMdk(request.account, foreground: foreground) { kit in
      do {
        return try await kit.nostrCipher(
          accountRef: request.account, peer: request.peer, content: request.payload, nip44: request.nip44, encrypt: request.encrypt
        )
      } catch MarmotKitError.InvalidIdentity {
        throw HostError.SigningFailed
      }
    }
  }

  func socialBlockList(
    account: String, foreground: @Sendable () -> Bool
  ) async throws -> HostModerationSnapshot {
    try await socialWaitForBlockListChange(account: account, previous: nil, foreground: foreground)
  }

  func socialIdentityHead(
    account: String, kind: IdentityKind, foreground: @Sendable () -> Bool
  ) async throws -> String? {
    let eventKind: UInt64
    switch kind {
    case .profile: eventKind = 0
    case .follows: eventKind = 3
    case .relayDeclaration: eventKind = 10_002
    case .mutes: throw HostError.IdentityUnavailable
    }
    return try await withSocialMdk(account, foreground: foreground) { kit in
      try await kit.socialIdentityHead(accountRef: account, kind: eventKind)
    }
  }

  func socialWaitForBlockListChange(
    account: String, previous: UInt64?, foreground: @Sendable () -> Bool
  ) async throws -> HostModerationSnapshot {
    guard foreground(), try socialEligible(account) else { throw HostError.Unauthorized }
    let kit = try existingRuntime()
    let stream = try kit.subscribeBlockedUsers(accountRef: account)
    guard var snapshot = stream.snapshot() else { throw HostError.IdentityUnavailable }
    while snapshot.revision == previous {
      guard let next = try await stream.nextCancellable() else { throw HostError.IdentityUnavailable }
      snapshot = next
    }
    try Task.checkCancellation()
    guard foreground(), try socialEligible(account), try existingRuntime() === kit else {
      throw HostError.Unauthorized
    }
    return HostModerationSnapshot(
      revision: snapshot.revision, blocked: snapshot.users.map(\.publicKey),
      muteList: HostMuteList(eventId: snapshot.muteListEventId, createdAt: snapshot.muteListCreatedAt,
                             publicTags: snapshot.publicMutes,
                             privateTags: snapshot.privateMutes)
    )
  }

  func socialAuthoritativeMutes(
    account: String, foreground: @Sendable () -> Bool, check: SocialDispatchCheck
  ) async throws -> HostMuteList {
    try await withSocialMdk(account, foreground: foreground) { kit in
      try check()
      let snapshot = try await kit.refreshSocialMuteList(accountRef: account)
      return HostMuteList(eventId: snapshot.muteListEventId, createdAt: snapshot.muteListCreatedAt,
                          publicTags: snapshot.publicMutes, privateTags: snapshot.privateMutes)
    }
  }

  func socialMutateIdentity(
    _ request: HostIdentityRequest, foreground: @Sendable () -> Bool, check: SocialDispatchCheck
  ) async throws {
    let expected: String?
    switch request.base {
    case .current(let eventId): expected = eventId
    case .initialize: expected = nil
    }
    try await withSocialMdk(request.account, foreground: foreground, verifyAfter: false) { kit in
      try check()
      func publish(_ kind: UInt64) async throws -> Bool? {
        try check()
        return try await kit.publishSocialIdentityEdit(
          accountRef: request.account, kind: kind, expectedId: expected, tags: request.tags, content: request.content)
      }
      let result: Bool?
      switch request.change {
      case .setProfileField: result = try await publish(0)
      case .setFollow: result = try await publish(3)
      case .setRelay: result = try await publish(10002)
      case .setMuteListEntry(let entry, let privacy, let present):
        switch entry {
        case .author, .address: throw HostError.Unauthorized
        case .event, .hashtag, .word:
          try check()
          result = try await kit.editSocialMutes(accountRef: request.account, tags: request.tags,
            isPrivate: privacy == .private, present: present, expectedId: expected)
        }
      }
      guard let result else { throw HostError.IdentityUnavailable }
      guard result else { throw HostError.IdentityConflict }
    }
  }

  private func withSocialMdk<T: Sendable>(
    _ account: String, foreground: @Sendable () -> Bool, verifyAfter: Bool = true,
    action: @Sendable (Marmot) async throws -> T
  ) async throws -> T {
    let lease: SignerLease
    do {
      try Task.checkCancellation()
      guard foreground() else { throw HostError.Unauthorized }
      lease = try beginSignerCall(account)
    } catch {
      if verifyAfter { throw error }
      throw HostError.IdentityUnavailable
    }
    defer { endCall(signerGeneration: lease.generation) }
    let result = try await action(lease.kit)
    if verifyAfter {
      guard foreground(), try socialEligible(account) else { throw problem("AccountClosed") }
    }
    return result
  }

  func beginAccountEvents(_ key: String) throws -> (EventsSubscription, Bool) {
    guard signerAccount == key else { throw problem("AccountClosed") }
    let kit = try existingRuntime()
    let events = kit.subscribeEvents()
    return (events, try accountIsUnlinked(key))
  }

  func accountIsUnlinked(_ key: String) throws -> Bool {
    guard signerAccount == key else { throw problem("AccountClosed") }
    let kit = try existingRuntime()
    guard let summary = try kit.listAccounts().first(where: { $0.accountIdHex == key && $0.localSigning }) else {
      throw problem("IdentityMismatch")
    }
    return summary.unlinked
  }

  func endCall(signerGeneration generation: UUID? = nil) {
    if let generation {
      let count = signerCalls[generation, default: 0]
      if count <= 1 {
        signerCalls.removeValue(forKey: generation)
        let waiters = signerDrained.removeValue(forKey: generation) ?? []
        waiters.forEach { $0.resume() }
      } else {
        signerCalls[generation] = count - 1
      }
    } else {
      accountCalls -= 1
      if accountCalls == 0 {
        let waiters = accountDrained
        accountDrained.removeAll()
        waiters.forEach { $0.resume() }
      }
    }
    if accountCalls == 0 && signerCalls.isEmpty {
      let waiters = drained
      drained.removeAll()
      waiters.forEach { $0.resume() }
    }
  }

  private func awaitSignerCalls(_ generation: UUID) async {
    guard signerCalls[generation, default: 0] > 0 else { return }
    await withCheckedContinuation { signerDrained[generation, default: []].append($0) }
  }

  private func existingRuntime() throws -> Marmot {
    guard !changingAccount, let kit else { throw problem("AccountClosed") }
    return kit
  }

  private func stopRuntime() async throws {
    discardImport()
    let current = kit
    kit = nil
    configuration = nil
    started = false
    try await current?.shutdownAndClose()
  }

  // The caller owns changingAccount across construction and use.
  private func prepare(_ next: Configuration, start: Bool = true) async throws -> Marmot {
    if let kit, configuration == next {
      if start && !started {
        guard transitioningAccounts.isEmpty else { throw problem("AccountBusy") }
        try await startRuntime(kit)
      }
      return kit
    }
    guard transitioningAccounts.isEmpty else { throw problem("AccountBusy") }
    guard active == nil else { throw problem("AccountBusy") }
    if accountCalls > 0 || !signerCalls.isEmpty { await withCheckedContinuation { drained.append($0) } }
    try await stopRuntime()
    let base = try FileManager.default.url(for: .applicationSupportDirectory, in: .userDomainMask, appropriateFor: nil, create: true)
    var root = base.appendingPathComponent("marmot-accounts", isDirectory: true)
    try FileManager.default.createDirectory(at: root, withIntermediateDirectories: true)
    var resources = URLResourceValues()
    resources.isExcludedFromBackup = true
    try root.setResourceValues(resources)
    var deployment = marmotDeploymentNeutral()
    deployment.keychainService = "app.boop.accounts"
    deployment.discoveryIndexerRelays = next.discovery
    deployment.groupImageEndpoint = next.origin
    deployment.newGroupMediaEndpoints = next.origin.map { [$0] } ?? []
    var seen = Set<String>()
    let relays = next.general.filter { seen.insert($0).inserted }
    let opened = try Marmot.newWithConfiguration(rootPath: root.resolvingSymlinksInPath().path, relayUrls: relays, options: MarmotOptions(
      clientName: "Boop", devicePlatform: "iOS", attachmentAcquisitionMode: .hostManaged, parallelExplicitDownloads: true,
      disablePublicAvatarAcquisition: true, chatAccount: next.chatAccount, chatReadRelays: next.chatRead ?? [], deployment: deployment
    ))
    kit = opened
    configuration = next
    if start { try await startRuntime(opened) }
    return opened
  }

  private func startRuntime(_ kit: Marmot) async throws {
    if started { return }
    do {
      let selected = configuration?.chatAccount
      for account in try kit.listAccounts() where account.localSigning && !account.unlinked && !account.signedOut && (selected == nil || selected == account.accountIdHex) {
        try await disableAutomaticAttachmentAcquisition(kit, account: account.accountIdHex)
      }
      try await kit.setRuntimeBackupBackgroundConditions(wifi: false, charging: false)
      try await kit.start()
      started = true
    } catch {
      let previous = configuration
      try? await stopRuntime()
      if signerAccount != nil, let previous { _ = try? await prepare(previous, start: false) }
      throw error
    }
  }

  private func disableAutomaticAttachmentAcquisition(_ kit: Marmot, account: String) async throws {
    let current = try await kit.automaticFetchPolicy(accountRef: account)
    guard current.images != .never || current.videos != .never || current.audio != .never || current.files != .never else {
      return
    }
    let policy = AutomaticFetchPolicyFfi(
      images: .never,
      videos: .never,
      audio: .never,
      files: .never,
      remoteAvatars: current.remoteAvatars,
      senderAudience: current.senderAudience,
      hostPolicy: current.hostPolicy
    )
    try await kit.setAutomaticFetchPolicy(accountRef: account, policy: policy)
  }

  func listAccounts(general: [String], discovery: [String], origin: String?) async throws -> [Document] {
    guard !changingAccount else { throw problem("AccountBusy") }
    changingAccount = true
    defer { endTransition() }
    let current: Marmot
    if let kit { current = kit }
    else { current = try await prepare(Configuration(general: general, discovery: discovery, origin: origin, chatRead: nil, chatAccount: nil), start: false) }
    return try current.listAccounts().filter { $0.localSigning }.map {
      let key = $0.accountIdHex
      let readiness = try current.onboardingRecoveryRequired(accountRef: key)
        ? "recovery_required" : wireName(current.accountSetupReadiness(accountRef: key))
      return ["key": key, "signedOut": $0.signedOut, "unlinked": $0.unlinked, "readiness": readiness]
    }
  }

  func prepareImport(token: String, input: String, password: String) async throws -> String {
    guard transitioningAccounts.isEmpty else { throw problem("AccountBusy") }
    let kit = try existingRuntime()
    changingAccount = true
    defer { endTransition() }
    identityImport = nil
    cancelledImport = nil
    let prepared = try await kit.prepareIdentityImport(input: input, password: password)
    guard cancelledImport != token else { throw problem("IdentityImportExpired") }
    identityImport = (token, prepared)
    return prepared.publicKey()
  }

  func discardImport(token: String? = nil) {
    if let token {
      cancelledImport = token
      if identityImport?.token != token { return }
    }
    identityImport = nil
  }

  func setupDestinations(token: String?, declared: [String], selected: [String], selectedOnly: Bool) throws -> [Document] {
    let kit = try existingRuntime()
    var account: String?
    if let token {
      guard let candidate = identityImport, candidate.token == token else { throw problem("IdentityImportExpired") }
      let key = candidate.prepared.publicKey()
      if try kit.listAccounts().contains(where: { $0.accountIdHex == key }) { account = key }
    }
    return try kit.accountSetupDestinations(accountRef: account, declaredRelays: declared, selectedRelays: selected, selectedRelaysOnly: selectedOnly).map {
      ["endpoint": $0.endpoint, "declared": $0.declared, "selected": $0.selected, "publicIndexer": $0.publicIndexer]
    }
  }

  func install(token: String?, name: String?, about: String?, general: [String], inbox: [String], discovery: [String], selectedRelaysOnly: Bool) async throws -> String {
    guard !changingAccount, transitioningAccounts.isEmpty else { throw problem("AccountBusy") }
    changingAccount = true
    defer { endTransition() }
    let current: Marmot
    if let configuration { current = try await prepare(configuration) }
    else { current = try await prepare(Configuration(general: general, discovery: discovery, origin: nil, chatRead: nil, chatAccount: nil)) }
    if let token {
      guard let candidate = identityImport, candidate.token == token else { throw problem("IdentityImportExpired") }
      identityImport = nil
      let account = try await current.beginPreparedOnboarding(identity: candidate.prepared, options: OnboardingOptionsFfi(defaultRelays: general, discoveryRelays: discovery, inboxRelays: inbox, selectedRelaysOnly: selectedRelaysOnly)).accountIdHex
      try await disableAutomaticAttachmentAcquisition(current, account: account)
      return account
    }
    let profile = UserProfileMetadataFfi(name: name, displayName: name, about: about, picture: nil, banner: nil, nip05: nil, lud16: nil)
    let account = try await current.createIdentityWithInitialProfile(profile: profile, defaultRelays: general, bootstrapRelays: general, inboxRelays: inbox, selectedRelaysOnly: selectedRelaysOnly).account.accountIdHex
    try await disableAutomaticAttachmentAcquisition(current, account: account)
    return account
  }

  func onboarding(key: String, action: String, step: String?, revision: String?, epoch: String?, progress: (@Sendable (String) -> Void)?) async throws -> Document? {
    guard transitioningAccounts.isEmpty else { throw problem("AccountBusy") }
    let kit = try existingRuntime()
    changingAccount = true
    defer { endTransition() }
    if action != "read" { try await startRuntime(kit) }
    func selectedStep() throws -> OnboardingStepFfi {
      switch step {
      case "profile": return .profile
      case "follows": return .follows
      case "relays": return .relays
      case "inbox_relays": return .inboxRelays
      case "single_device": return .singleDevice
      case "key_package": return .keyPackage
      default: throw problem("InvalidOnboardingStep")
      }
    }
    var watcher: Task<Void, Never>?
    if let progress {
      let subscription = try kit.subscribeOnboarding(accountRef: key)
      watcher = Task {
        var last: OnboardingStepFfi?
        var state = subscription.snapshot()
        while !Task.isCancelled && state.accountIdHex == key {
          if let current = state.steps.first(where: { $0.status != .passed && $0.status != .skipped })?.step, last != current {
            last = current
            progress(wireName(current))
          }
          guard let next = try? await subscription.nextCancellable() else { break }
          state = next
        }
      }
    }
    defer { watcher?.cancel() }
    let snapshot: OnboardingSnapshotFfi?
    switch action {
    case "read": snapshot = try kit.onboardingSnapshot(accountRef: key)
    case "run": snapshot = try await kit.runOnboarding(accountRef: key)
    case "retry": snapshot = try await kit.retryOnboardingStep(accountRef: key, step: selectedStep())
    case "skip": snapshot = try await kit.continueOnboardingWithout(accountRef: key, step: selectedStep())
    case "propose": snapshot = try await kit.proposeOnboardingRecommendedRelays(accountRef: key, step: selectedStep())
    case "approve", "acknowledge":
      guard let revision, let displayed = UInt64(revision) else { throw problem("InvalidOnboardingRevision") }
      if action == "approve" {
        if let epoch { snapshot = try await kit.approveOnboardingRepairInEpoch(accountRef: key, revision: displayed, recoveryEpoch: epoch) }
        else { snapshot = try await kit.approveOnboardingRepair(accountRef: key, revision: displayed) }
      } else {
        if let epoch { snapshot = try await kit.acknowledgeOnboardingSingleDeviceInEpoch(accountRef: key, revision: displayed, recoveryEpoch: epoch) }
        else { snapshot = try await kit.acknowledgeOnboardingSingleDevice(accountRef: key, revision: displayed) }
      }
    case "cancelRepair": snapshot = try await kit.cancelOnboardingRepair(accountRef: key)
    case "recover":
      _ = try await kit.recoverOnboarding(accountRef: key, acknowledgeLatestOnlyEvidence: true)
      return nil
    case "cancel":
      try await kit.cancelOnboarding(accountRef: key)
      return nil
    default: throw problem("InvalidOnboardingAction")
    }
    guard let snapshot else { return nil }
    let proposal: Document? = snapshot.proposal.map {
      ["read": $0.readRelays, "write": $0.writeRelays, "inconclusive": $0.inconclusive]
    }
    let notice: Document? = snapshot.singleDeviceNotice.map {
      ["discovery": wireName($0.discovery), "complete": $0.discoveryComplete]
    }
    return ["ready": snapshot.ready, "revision": String(snapshot.revision), "epoch": bridgeValue(snapshot.recoveryEpoch),
      "proposal": bridgeValue(proposal), "deviceNotice": bridgeValue(notice),
      "steps": snapshot.steps.map { row -> Document in
        ["step": wireName(row.step), "status": wireName(row.status),
         "issues": Array(Set(row.findings.map { wireName($0.issue) })), "actions": row.actions.map { wireName($0) }]
      }]
  }

  func beginAccountTransition(_ key: String, operation: AccountTransitionOperation) throws {
    guard !changingAccount, transitioningAccounts.isEmpty else { throw problem("AccountBusy") }
    switch operation {
    case .remove:
      guard active?.key != key && signerAccount != key else { throw problem("AccountBusy") }
      _ = try existingRuntime()
    case .signOut, .wipe:
      guard active?.key != key else { throw problem("AccountBusy") }
      _ = try existingRuntime()
    case .release:
      guard active?.key != key else { throw problem("AccountBusy") }
    case .cleanup:
      guard active?.key != key && signerAccount != key else { throw problem("AccountBusy") }
      let exists = try existingRuntime().listAccounts().contains { $0.accountIdHex == key && $0.localSigning }
      guard !exists else { throw problem("AccountBusy") }
    }
    transitioningAccounts.insert(key)
  }

  func endAccountTransition(_ key: String) {
    transitioningAccounts.remove(key)
  }

  func remove(_ key: String) async throws {
    let kit = try existingRuntime()
    guard active?.key != key && signerAccount != key else { throw problem("AccountBusy") }
    guard try kit.listAccounts().contains(where: { $0.accountIdHex == key && $0.localSigning }) else {
      return
    }
    changingAccount = true
    defer { endTransition() }
    try await kit.removeAccount(accountRef: key)
  }

  func resumeSetup() async throws {
    guard transitioningAccounts.isEmpty else { throw problem("AccountBusy") }
    let kit = try existingRuntime()
    changingAccount = true
    defer { endTransition() }
    try await startRuntime(kit)
  }

  func signOut(_ key: String, deleteKeyPackages: Bool) async throws -> SignOutOutcomeFfi {
    let kit = try existingRuntime()
    guard active?.key != key else { throw problem("AccountBusy") }
    changingAccount = true
    defer { endTransition() }
    if signerAccount == key { await awaitSignerCalls(signerGeneration) }
    let outcome = try await kit.signOut(accountRef: key, deleteKeyPackages: deleteKeyPackages)
    if signerAccount == key { signerAccount = nil }
    return outcome
  }

  func signOutAndWipe(_ key: String) async throws -> WipeOutcomeFfi {
    let kit = try existingRuntime()
    guard active?.key != key else { throw problem("AccountBusy") }
    changingAccount = true
    defer { endTransition() }
    if signerAccount == key { await awaitSignerCalls(signerGeneration) }
    let outcome = try await kit.signOutAndWipe(accountRef: key)
    if signerAccount == key { signerAccount = nil }
    return outcome
  }

  func releaseSigner(_ key: String) async throws {
    guard active?.key != key else { throw problem("AccountBusy") }
    guard signerAccount == key else { return }
    let generation = signerGeneration
    signerAccount = nil
    await awaitSignerCalls(generation)
  }

  func signIn(_ key: String) async throws {
    guard transitioningAccounts.isEmpty else { throw problem("AccountBusy") }
    let kit = try existingRuntime()
    changingAccount = true
    defer { endTransition() }
    _ = try await kit.signInAccount(accountRef: key)
  }

  func open(key: String, general: [String], discovery: [String], mediaOrigin: String?, chatRead: [String]?) async throws -> String {
    guard !changingAccount, transitioningAccounts.isEmpty else { throw problem("AccountBusy") }
    changingAccount = true
    defer { endTransition() }
    guard signerAccount == key else { throw problem("IdentityMismatch") }
    let kit = try await prepare(Configuration(general: general, discovery: discovery, origin: mediaOrigin, chatRead: chatRead, chatAccount: key))
    guard let known = try kit.listAccounts().first(where: { $0.accountIdHex == key && $0.localSigning }) else { throw problem("IdentityMismatch") }
    guard !known.unlinked && !known.signedOut else { throw problem("AccountSignedOut") }
    guard active == nil || active?.key == key else { throw problem("IdentityMismatch") }
    let readiness = try wireName(kit.accountSetupReadiness(accountRef: key))
    active = Account(key: key, kit: kit)
    return readiness
  }

  private func endTransition() {
    changingAccount = false
    let waiters = transitionWaiters
    transitionWaiters.removeAll()
    waiters.forEach { $0.resume() }
  }

  func close(closeRuntime: Bool, pauseMessaging: Bool, notify: (String) -> Void) async throws {
    while changingAccount { await withCheckedContinuation { transitionWaiters.append($0) } }
    changingAccount = true
    defer { endTransition() }
    let closing = active
    active = nil
    for id in Array(windows.keys) {
      await closeWindow(id)
      notify(id)
    }
    if closeRuntime || (pauseMessaging && started) {
      if accountCalls > 0 || !signerCalls.isEmpty { await withCheckedContinuation { drained.append($0) } }
    } else if accountCalls > 0 {
      await withCheckedContinuation { accountDrained.append($0) }
    }
    if closeRuntime {
      signerAccount = nil
      try await stopRuntime()
    } else if pauseMessaging, started, let configuration {
      try await stopRuntime()
      _ = try await prepare(configuration, start: false)
    } else if let closing {
      try await closing.kit.setRuntimeBackupBackgroundConditions(wifi: false, charging: false)
    }
  }

  func window(_ id: String) throws -> NativeWindow {
    guard let window = windows[id] else { throw problem("WindowClosed") }
    guard let active, !changingAccount, windowGenerations[id] == active.generation,
      try availableSigner(active.kit, active.key) else { throw problem("AccountSignedOut") }
    return window
  }

  func pageWindow(_ id: String, generation: String, sequence: String, direction: String) async throws -> Document {
    _ = try beginAccountCall()
    do {
      let selected = try window(id)
      let result = try await selected.page(revision: revision(generation, sequence), direction: direction)
      endCall()
      return result
    } catch {
      endCall()
      throw error
    }
  }

  func anchorWindow(_ id: String, generation: String, sequence: String, target: String) async throws -> Document {
    _ = try beginAccountCall()
    do {
      let selected = try window(id)
      let result = try await selected.anchor(revision: revision(generation, sequence), target: target)
      endCall()
      return result
    } catch {
      endCall()
      throw error
    }
  }

  func jumpToMessage(_ id: String, generation: String, sequence: String, target: String) async throws -> Document {
    _ = try beginAccountCall()
    do {
      let selected = try window(id)
      let result = try await selected.jump(revision: revision(generation, sequence), target: target)
      endCall()
      return result
    } catch {
      endCall()
      throw error
    }
  }

  func openChatList(owner: String, id: String, view: String, invitations: Bool, search: String?) async throws -> Document {
    let account = try beginAccountCall(owner)
    defer { endCall() }
    let views: [String: ChatListViewFfi] = ["chats": .chats, "archived": .archived, "left": .left, "unread": .unread]
    guard let selected = views[view] else { throw problem("InvalidView") }
    let pending = ChatListFilterNodeFfi.condition(condition: .pendingInvite)
    let filter: [ChatListFilterNodeFfi]
    if invitations { filter = [pending] }
    else if let search { filter = [.all(children: [1, 2]), .not(child: 3), .text(text: search), pending] }
    else { filter = [.not(child: 1), pending] }
    let handle = try await account.kit.openChatListQueryWindow(accountRef: account.key, query: ChatListViewQueryFfi(view: selected, filter: filter), initialRows: 40)
    return try await install(.chatList(handle), id: id, account: account)
  }

  func openAttention(owner: String, id: String) async throws -> Document {
    let account = try beginAccountCall(owner)
    defer { endCall() }
    let handle = try await account.kit.subscribeAccountAttention()
    return try await install(.attention(handle, account.key), id: id, account: account)
  }
  func openGroupState(owner: String, id: String, group: String, roster: Bool) async throws -> Document {
    let account = try beginAccountCall(owner)
    defer { endCall() }
    let handle = try await account.kit.subscribeGroupState(accountRef: account.key, groupIdHex: group)
    let read: @Sendable () async throws -> Document = {
      if roster { return try await rosterDocument(account.kit, account.key, group) }
      return try await groupDocument(account.kit, account.key, group)
    }
    let details = try await read()
    return try await install(.groupState(GroupStateWindow(generation: id, handle: handle, details: details, kind: roster ? "groupRoster" : "groupState", read: read)), id: id, account: account)
  }

  func openGroupCall(owner: String, id: String, group: String) async throws -> Document {
    let account = try beginAccountCall(owner)
    defer { endCall() }
    let kinds: [UInt64] = [24884]
    let handle = try await account.kit.subscribeMessages(accountRef: account.key, groupIdHex: group, limit: 64, kinds: kinds)
    let window = GroupCallWindow(generation: id, handle: handle) {
      try account.kit.messages(accountRef: account.key, groupIdHex: group, limit: 64, kinds: kinds)
    }
    return try await install(.groupCall(window), id: id, account: account)
  }

  func openConversation(owner: String, id: String, group: String, target: String?, speculative: Bool) async throws -> Document {
    let account = try beginAccountCall(owner)
    let started = ProcessInfo.processInfo.systemUptime
    let rows: UInt32 = speculative ? 56 : target == nil ? 100 : 40
    do {
      let handle = try await account.kit.openConversationWindow(
        accountRef: account.key,
        groupIdHex: group,
        mode: target != nil ? .message : speculative ? .latest : .automatic,
        messageIdHex: target,
        initialRows: rows,
        timeoutMs: speculative ? 1_500 : 0
      )
      let snapshot = try await install(.conversation(handle), id: id, account: account)
      #if DEBUG
      NSLog("[BoopMarmot] conversation_open elapsedMs=%d speculative=%@ rows=%u ok=true",
            Int((ProcessInfo.processInfo.systemUptime - started) * 1_000), String(speculative), rows)
      #endif
      endCall()
      return snapshot
    } catch {
      #if DEBUG
      NSLog("[BoopMarmot] conversation_open elapsedMs=%d speculative=%@ rows=%u ok=false",
            Int((ProcessInfo.processInfo.systemUptime - started) * 1_000), String(speculative), rows)
      #endif
      endCall()
      throw error
    }
  }

  private func install(_ window: NativeWindow, id: String, account: Account) async throws -> Document {
    guard active?.generation == account.generation,
      try availableSigner(account.kit, account.key) else {
      await window.cancel()
      throw problem("AccountSignedOut")
    }
    guard windows[id] == nil, windows.count < 16 else {
      await window.cancel()
      throw problem("WindowLimit")
    }
    guard let initial = window.initial() else {
      await window.cancel()
      throw problem("WindowClosed")
    }
    latestWindows[id] = initial
    windows[id] = window
    windowGenerations[id] = account.generation
    return initial
  }

  func windowSnapshot(_ id: String) throws -> Document {
    _ = try window(id)
    guard let latest = latestWindows[id] else { throw problem("WindowClosed") }
    return latest
  }

  func observe(id: String, notify: @escaping (String, Document) -> Void) throws {
    let window = try window(id)
    guard observers[id] == nil else { return }
    observers[id] = Task {
      do {
        while !Task.isCancelled, let snapshot = try await window.next() {
          guard !Task.isCancelled else { return }
          _ = try self.window(id)
          let previous = latestWindows.updateValue(snapshot, forKey: id)
          if let previous, let delta = windowDelta(previous, snapshot) {
            notify("windowChanged", ["id": id, "delta": delta])
          } else {
            notify("windowChanged", ["id": id, "snapshot": snapshot])
          }
        }
        if !Task.isCancelled { notify("windowClosed", ["id": id, "code": "WindowClosed"]) }
      } catch {
        if !Task.isCancelled { notify("windowClosed", ["id": id, "code": errorCode(error)]) }
      }
    }
  }

  func closeWindow(_ id: String) async {
    latestWindows.removeValue(forKey: id)
    windowGenerations.removeValue(forKey: id)
    let handle = windows.removeValue(forKey: id)
    let observer = observers.removeValue(forKey: id)
    observer?.cancel()
    await handle?.cancel()
    await observer?.value
  }
}

func problem(_ code: String) -> Exception {
  Exception(name: code, description: code, code: code)
}

private func errorCode(_ error: Error) -> String {
  if let error = error as? Exception { return error.code }
  if let error = error as? MarmotKitError {
    if case .MissingKeyPackage(_, .obsoleteOnly) = error { return "ObsoleteKeyPackage" }
    if case .InvalidIdentity(let details) = error, details == "identity backup exceeds the supported scrypt cost" {
      return "BackupCost"
    }
    if case .PeerPqKeyUnconfirmed = error { return "PeerPqKeyUnconfirmed" }
    if case .RelayWarningNotDismissible = error { return "RelayWarningNotDismissible" }
    if case .StaleRelayRepairProposal = error { return "StaleRelayRepairProposal" }
    if case .Refused(let code) = error {
      switch code {
      case "recovery_words_mismatch": return "RecoveryMismatch"
      case "recovery_words_not_started": return "RecoverySetupExpired"
      case "backup_recovery_words": return "InvalidRecoveryPhrase"
      case "device_group_busy": return "DeviceGroupBusy"
      case "device_link_pending": return "DeviceLinkPending"
      case "roster_unavailable": return "DeviceRosterUnavailable"
      case "key_packages_unreachable": return "DeviceDiscoveryUnavailable"
      case "unknown_prompt": return "PairingChanged"
      case "sign_in_unknown", "sign_in_answered",
           "sign_in_answered_elsewhere", "sign_in_unanswered": return "SignInChanged"
      default: return code
      }
    }
    if let label = Mirror(reflecting: error).children.first?.label { return label }
    let name = String(describing: error).prefix { $0.isLetter || $0.isNumber || $0 == "_" }
    return name.isEmpty ? "MarmotFailure" : String(name)
  }
  return "NativeFailure"
}

private func wireCase<T>(_ value: T) -> String {
  let name = Mirror(reflecting: value).children.first?.label ?? String(describing: value)
  return name.prefix(1).uppercased() + name.dropFirst()
}

private func protocolCall<T>(_ work: () async throws -> T) async throws -> T {
  do { return try await work() }
  catch is CancellationError { throw CancellationError() }
  catch { throw problem(errorCode(error)) }
}
