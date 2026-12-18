import Foundation
import BoopSocial

/// Native bridge from the independent Social FFI to the account's MDK signer.
actor SocialHostSigner: HostSigner {
  private let account: String
  private let currentPolicy: @Sendable () -> SocialPolicy
  private let eligible: @Sendable (String) async throws -> Bool
  private let signWithMdk: @Sendable (String, String) async throws -> String
  private let writeIdentity: @Sendable (HostIdentityRequest, SocialDispatchCheck) async throws -> Void
  private let cipherWithMdk: @Sendable (CipherRequest) async throws -> String
  private let readBlockList: @Sendable (String) async throws -> HostModerationSnapshot
  private let waitForBlockListChange: @Sendable (String, UInt64) async throws -> HostModerationSnapshot
  private let readAuthoritativeIdentity: @Sendable (String, IdentityKind) async throws -> String?
  private let readAuthoritativeMutes: @Sendable (String, SocialDispatchCheck) async throws -> HostMuteList
  private let postNotification: @Sendable (HostNotification, SocialDispatchCheck) async throws -> Void
  private var sessionGeneration: UInt64?

  init(
    account: String,
    currentPolicy: @escaping @Sendable () -> SocialPolicy,
    eligible: @escaping @Sendable (String) async throws -> Bool,
    signWithMdk: @escaping @Sendable (String, String) async throws -> String,
    writeIdentity: @escaping @Sendable (HostIdentityRequest, SocialDispatchCheck) async throws -> Void,
    cipherWithMdk: @escaping @Sendable (CipherRequest) async throws -> String,
    readBlockList: @escaping @Sendable (String) async throws -> HostModerationSnapshot,
    waitForBlockListChange: @escaping @Sendable (String, UInt64) async throws -> HostModerationSnapshot,
    readAuthoritativeIdentity: @escaping @Sendable (String, IdentityKind) async throws -> String?,
    readAuthoritativeMutes: @escaping @Sendable (String, SocialDispatchCheck) async throws -> HostMuteList,
    postNotification: @escaping @Sendable (HostNotification, SocialDispatchCheck) async throws -> Void
  ) {
    self.account = account
    self.currentPolicy = currentPolicy
    self.eligible = eligible
    self.signWithMdk = signWithMdk
    self.writeIdentity = writeIdentity
    self.cipherWithMdk = cipherWithMdk
    self.readBlockList = readBlockList
    self.waitForBlockListChange = waitForBlockListChange
    self.readAuthoritativeIdentity = readAuthoritativeIdentity
    self.readAuthoritativeMutes = readAuthoritativeMutes
    self.postNotification = postNotification
  }

  func bindGeneration(_ generation: UInt64) {
    sessionGeneration = generation
  }

  func publicKey() async throws -> String {
    account
  }

  func authorize(account: String, generation: UInt64) async throws {
    _ = try await authorization(account: account, generation: generation)
  }

  private func authorization(account: String, generation: UInt64) async throws -> SocialDispatchCheck {
    let snapshot = currentPolicy()
    guard account == self.account, generation == sessionGeneration,
      generation == snapshot.generation, snapshot.permits else {
      throw HostError.Unauthorized
    }
    let current = currentPolicy
    let check: SocialDispatchCheck = {
      try Task.checkCancellation()
      guard current() == snapshot else { throw HostError.Unauthorized }
    }
    let isEligible: Bool
    do {
      isEligible = try await eligible(account)
    } catch is CancellationError {
      throw HostError.Cancelled
    } catch {
      throw HostError.Unauthorized
    }
    guard isEligible else { throw HostError.Unauthorized }
    try check()
    return check
  }

  func signEvent(request: SignEventRequest) async throws -> String {
    let check = try await authorization(account: request.account, generation: request.generation)
    guard request.version == 1, let data = request.unsignedJson.data(using: .utf8),
      let event = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
      event["pubkey"] as? String == account,
      let kind = event["kind"] as? Int,
      event["tags"] is [Any],
      event["id"] as? String != nil,
      event["created_at"] as? Int != nil,
      event["content"] as? String != nil else {
      throw HostError.Unauthorized
    }
    switch request.purpose {
    case .privateInboxAuth where kind == 22242:
      guard event["content"] as? String == "", let stamp = event["created_at"] as? Int,
        abs(Double(stamp) - Date().timeIntervalSince1970) <= 60,
        let tags = event["tags"] as? [[String]], tags.count == 2,
        tags[0].count == 2, tags[0][0] == "challenge", (1...1024).contains(tags[0][1].utf8.count),
        tags[1].count == 2, tags[1][0] == "relay", tags[1][1].hasPrefix("wss://")
      else { throw HostError.Unauthorized }
    case .privateSeal where kind == 13 && (event["tags"] as? [Any])?.isEmpty == true &&
      (event["content"] as? String).map({ (132...32768).contains($0.utf8.count) && $0.hasPrefix("A") }) == true: break
    case .publicEvent where [1, 6, 7, 16, 20, 21, 22, 1018, 1068, 1111, 30023, 34235, 34236].contains(kind): break
    case .publicMediaUpload where kind == 24242 && permitsPublicMediaUpload(event): break
    case .publicList where [10001, 10003, 10015, 30000, 30003, 30004, 30005, 30006, 30007, 30015, 39089, 39092].contains(kind): break
    case .publicReport where kind == 1984: break
    case .publicLikeWithdrawal where kind == 5 && permitsLikeWithdrawal(event): break
    default: throw HostError.Unauthorized
    }
    let signature: String
    do {
      signature = try await signWithMdk(account, request.unsignedJson)
    } catch is CancellationError {
      throw HostError.Cancelled
    } catch {
      do {
        try await authorize(account: request.account, generation: request.generation)
      } catch is CancellationError {
        throw HostError.Cancelled
      } catch {
        throw HostError.Unauthorized
      }
      throw HostError.SigningFailed
    }
    try await authorize(account: request.account, generation: request.generation)
    try check()
    return signature
  }

  func transformCipher(request: CipherRequest) async throws -> String {
    let check = try await authorization(account: request.account, generation: request.generation)
    guard request.nip44 || (!request.encrypt && request.peer == account) else { throw HostError.Unauthorized }
    let transformed: String
    do {
      transformed = try await cipherWithMdk(request)
    } catch is CancellationError {
      throw HostError.Cancelled
    } catch let error as HostError {
      throw error
    } catch {
      throw HostError.IdentityUnavailable
    }
    try await authorize(account: request.account, generation: request.generation)
    try check()
    return transformed
  }

  func blockList(account: String, generation: UInt64) async throws -> HostModerationSnapshot {
    try await readModeration(account: account, generation: generation) { try await readBlockList(account) }
  }

  func observeBlockList(account: String, generation: UInt64, revision: UInt64) async throws -> HostModerationSnapshot {
    try await readModeration(account: account, generation: generation) {
      try await waitForBlockListChange(account, revision)
    }
  }

  private func readModeration(
    account: String, generation: UInt64, read: () async throws -> HostModerationSnapshot
  ) async throws -> HostModerationSnapshot {
    let check = try await authorization(account: account, generation: generation)
    let snapshot: HostModerationSnapshot
    do {
      snapshot = try await read()
    } catch is CancellationError {
      throw HostError.Cancelled
    } catch {
      throw HostError.IdentityUnavailable
    }
    try await authorize(account: account, generation: generation)
    try check()
    return snapshot
  }

  func deliverNotification(request: HostNotification) async throws {
    let check = try await authorization(account: request.account, generation: request.generation)
    do {
      try await postNotification(request, check)
    } catch is CancellationError {
      throw HostError.Cancelled
    } catch let error as HostError {
      throw error
    } catch {
      throw HostError.NotificationDeliveryFailed
    }
    try await authorize(account: request.account, generation: request.generation)
    try check()
  }

  private func permitsLikeWithdrawal(_ event: [String: Any]) -> Bool {
    guard let content = event["content"] as? String, content.isEmpty,
      let tags = event["tags"] as? [[String]], (2...66).contains(tags.count),
      tags.last == ["k", "7"] else { return false }
    return tags.dropLast().allSatisfy { tag in
      tag.count == 2 && tag[0] == "e" &&
        tag[1].range(of: #"\A[0-9a-f]{64}\z"#, options: .regularExpression) != nil
    }
  }

  private func permitsPublicMediaUpload(_ event: [String: Any]) -> Bool {
    guard let content = event["content"] as? String, content.utf8.count <= 256,
      !content.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty,
      let tags = event["tags"] as? [[String]], tags.count == 4,
      let created = event["created_at"] as? Int else { return false }
    var fields: [String: String] = [:]
    for tag in tags {
      guard tag.count == 2, fields.updateValue(tag[1], forKey: tag[0]) == nil else {
        return false
      }
    }
    let now = Int(Date().timeIntervalSince1970)
    guard fields["t"] == "upload",
      let hash = fields["x"], hash.range(of: #"\A[0-9a-f]{64}\z"#, options: .regularExpression) != nil,
      let server = fields["server"], server.utf8.count <= 253,
      server.range(of: #"\A[a-z0-9-]+(\.[a-z0-9-]+)+\z"#, options: .regularExpression) != nil,
      let expiration = fields["expiration"].flatMap(Int.init) else { return false }
    return ((now - 60)...now).contains(created) && ((now + 1)...(now + 300)).contains(expiration)
  }

  func identityState(account: String, generation: UInt64, kind: IdentityKind) async throws -> HostIdentityState {
    let check = try await authorization(account: account, generation: generation)
    let state: HostIdentityState
    do {
      if kind == .mutes {
        let list = try await readAuthoritativeMutes(account, check)
        state = HostIdentityState(owned: true, eventJson: nil, muteList: list)
      } else {
        let event = try await readAuthoritativeIdentity(account, kind)
        state = HostIdentityState(owned: true, eventJson: event, muteList: nil)
      }
    } catch is CancellationError {
      throw HostError.Cancelled
    } catch let error as HostError {
      throw error
    } catch {
      throw HostError.IdentityUnavailable
    }
    try await authorize(account: account, generation: generation)
    try check()
    return state
  }

  func mutateIdentity(request: HostIdentityRequest) async throws {
    let check: SocialDispatchCheck
    do {
      check = try await authorization(account: request.account, generation: request.generation)
    } catch {
      throw HostError.IdentityUnavailable
    }
    guard request.version == 1 else { throw HostError.IdentityUnavailable }
    do {
      try await writeIdentity(request) {
        do { try check() } catch { throw HostError.IdentityUnavailable }
      }
    } catch is CancellationError {
      throw HostError.Cancelled
    } catch let error as HostError {
      throw error
    } catch {
      throw HostError.SigningFailed
    }
  }
}

typealias SocialDispatchCheck = @Sendable () throws -> Void

struct SocialPolicy: Sendable, Equatable {
  var enabled = false
  var foreground = false
  var unlocked = false
  var generation: UInt64?
  var foregroundGeneration: UInt64 = 0
  var revision: UInt64 = 0

  var permits: Bool { enabled && foreground && unlocked }

  var ffi: SessionPolicy { SessionPolicy(enabled: enabled, foreground: foreground, unlocked: unlocked) }
}

private final class SocialAuthorization: @unchecked Sendable {
  private let lock = NSLock()
  private var value = SocialPolicy()

  func current() -> SocialPolicy { lock.withLock { value } }

  func update(_ change: (inout SocialPolicy) -> Void) -> SocialPolicy {
    lock.withLock {
      var next = value
      change(&next)
      next.revision = value.revision
      if next != value { next.revision &+= 1 }
      value = next
      return next
    }
  }
}

actor SocialTransitionGate {
  private var held = false
  private var waiters: [CheckedContinuation<Void, Never>] = []

  func acquire() async {
    if !held {
      held = true
      return
    }
    await withCheckedContinuation { waiters.append($0) }
  }

  func release() {
    if waiters.isEmpty {
      held = false
    } else {
      waiters.removeFirst().resume()
    }
  }

  func withLock<T: Sendable>(_ operation: @Sendable () async throws -> T) async throws -> T {
    await acquire()
    do {
      try Task.checkCancellation()
      let result = try await operation()
      release()
      return result
    } catch {
      release()
      throw error
    }
  }
}

/// Native-only owner for Social and its MDK-backed host capability.
actor SocialNativeOwner {
  private let transitionGate = SocialTransitionGate()
  private let runtime: Runtime
  private let foregroundState: @Sendable () -> (Bool, UInt64)
  private let authorization = SocialAuthorization()
  private var closed = false
  private var engine: SocialEngine?
  private var session: SocialSession?
  private var retiringGeneration: UInt64?
  private var foregroundGeneration: UInt64 = 0

  init(runtime: Runtime, foregroundState: @escaping @Sendable () -> (Bool, UInt64)) {
    self.runtime = runtime
    self.foregroundState = foregroundState
  }

  /// A new session starts denied; the native feature owner must opt it in explicitly.
  func activate(
    account: String, storageRoot: String,
    foreground: Bool, foregroundGeneration: UInt64
  ) async throws -> SocialSession {
    await transitionGate.acquire()
    do {
      try Task.checkCancellation()
      guard !closed else { throw HostError.Unauthorized }
      try await retireCurrent()
      if foregroundGeneration >= self.foregroundGeneration {
        self.foregroundGeneration = foregroundGeneration
        _ = authorization.update { $0.foreground = foreground }
      }
      let engine: SocialEngine
      if let current = self.engine {
        engine = current
      } else {
        engine = try SocialEngine.newRestricted(options: SocialOptions(
          storageRoot: storageRoot, cacheMib: 64, operationTimeoutMs: 5_000,
          allowLoopbackRelay: false
        ))
        self.engine = engine
      }
      let runtime = self.runtime
      let foregroundState = self.foregroundState
      let foreground: @Sendable () -> Bool = { foregroundState().0 }
      let authorization = self.authorization
      let hostSigner = SocialHostSigner(
        account: account,
        currentPolicy: {
          var policy = authorization.current()
          let (foreground, generation) = foregroundState()
          policy.foreground = policy.foreground && foreground
          policy.foregroundGeneration = generation
          return policy
        },
        eligible: { account in
          guard foreground() else { return false }
          let eligible = try await runtime.socialEligible(account)
          return foreground() && eligible
        },
        signWithMdk: { account, event in
          guard foreground() else { throw HostError.Unauthorized }
          return try await runtime.socialSignEvent(
            account: account, unsignedJson: event, foreground: foreground
          )
        },
        writeIdentity: { request, check in
          try await runtime.socialMutateIdentity(request, foreground: foreground, check: check)
        },
        cipherWithMdk: { request in
          try await runtime.socialCipher(request, foreground: foreground)
        },
        readBlockList: { account in
          try await runtime.socialBlockList(account: account, foreground: foreground)
        },
        readAuthoritativeIdentity: { account, kind in
          try await runtime.socialIdentityHead(account: account, kind: kind, foreground: foreground)
        },
        waitForBlockListChange: { account, previous in
          try await runtime.socialWaitForBlockListChange(account: account, previous: previous, foreground: foreground)
        },
        readAuthoritativeMutes: { account, check in
          try await runtime.socialAuthoritativeMutes(account: account, foreground: foreground, check: check)
        },
        postNotification: { request, check in
          try await postSocialNotification(request) {
            guard foreground() else { throw HostError.Unauthorized }
            try check()
          }
        }
      )
      var storageKey = try SocialStorageKey.load(account: account)
      defer { storageKey.resetBytes(in: 0..<storageKey.count) }
      let opened = try await Task { [storageKey] in
        try await engine.activate(account: account, signer: hostSigner, storageKey: storageKey)
      }.value
      await hostSigner.bindGeneration(opened.generation())
      self.session = opened
      _ = authorization.update { $0.generation = opened.generation() }
      do {
        try Task.checkCancellation()
        try opened.setPolicy(policy: authorization.current().ffi)
      } catch {
        try? await retireCurrent()
        throw error
      }
      await transitionGate.release()
      return opened
    } catch {
      await transitionGate.release()
      throw error
    }
  }

  /// `unlocked` is supplied by the native owner of application security state.
  func setPolicy(current: SocialSession, enabled: Bool, unlocked: Bool) throws {
    guard session === current, retiringGeneration != current.generation() else { return }
    let policy = authorization.update {
      $0.enabled = enabled
      $0.unlocked = unlocked
    }
    try current.setPolicy(policy: policy.ffi)
  }

  func setForeground(_ foreground: Bool, generation: UInt64) throws {
    guard generation >= foregroundGeneration else { return }
    foregroundGeneration = generation
    let policy = authorization.update { $0.foreground = foreground }
    try session?.setPolicy(policy: policy.ffi)
  }

  func retire(account: String? = nil) async throws {
    await transitionGate.acquire()
    do {
      guard account == nil || session?.account() == account else {
        await transitionGate.release()
        return
      }
      try await retireCurrent()
      await transitionGate.release()
    } catch {
      await transitionGate.release()
      throw error
    }
  }

  func removeAccount(_ account: String, storageRoot: String) async throws {
    await transitionGate.acquire()
    do {
      guard !closed else { throw HostError.Unauthorized }
      if session?.account() == account { try await retireCurrent() }
      if engine == nil {
        engine = try SocialEngine.newRestricted(options: SocialOptions(
          storageRoot: storageRoot, cacheMib: 64, operationTimeoutMs: 5_000,
          allowLoopbackRelay: false
        ))
      }
      try await engine?.removeAccount(account: account)
      await transitionGate.release()
    } catch {
      await transitionGate.release()
      throw error
    }
  }

  func shutdown() async throws {
    await transitionGate.acquire()
    do {
      try await retireCurrent()
      try await engine?.shutdown()
      engine = nil
      closed = true
      await transitionGate.release()
    } catch {
      await transitionGate.release()
      throw error
    }
  }

  private func retireCurrent() async throws {
    _ = authorization.update { $0 = SocialPolicy(foreground: $0.foreground) }
    let current = session
    guard let current else { return }
    retiringGeneration = current.generation()
    current.invalidate()
    try await engine?.retire(generation: current.generation())
    if session === current { session = nil }
    retiringGeneration = nil
  }
}
