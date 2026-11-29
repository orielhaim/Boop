import Foundation
import BoopSocial

/// Native bridge from the independent Social FFI to the account's MDK signer.
actor SocialHostSigner: HostSigner {
  private let account: String
  private let currentPolicy: @Sendable () async -> SocialPolicy
  private let eligible: @Sendable (String) async throws -> Bool
  private let signWithMdk: @Sendable (String, String) async throws -> String
  private let writeIdentity: @Sendable (HostIdentityRequest) async throws -> Void
  private let cipherWithMdk: @Sendable (String, String, Bool) async throws -> String
  private let readBlockList: @Sendable (String) async throws -> HostModerationSnapshot
  private let waitForBlockListChange: @Sendable (String, UInt64) async throws -> HostModerationSnapshot
  private let readAuthoritativeIdentity: @Sendable (String, IdentityKind) async throws -> String?
  private let postNotification: @Sendable (HostNotification) async throws -> Void
  private var sessionGeneration: UInt64?

  init(
    account: String,
    currentPolicy: @escaping @Sendable () async -> SocialPolicy,
    eligible: @escaping @Sendable (String) async throws -> Bool,
    signWithMdk: @escaping @Sendable (String, String) async throws -> String,
    writeIdentity: @escaping @Sendable (HostIdentityRequest) async throws -> Void,
    cipherWithMdk: @escaping @Sendable (String, String, Bool) async throws -> String,
    readBlockList: @escaping @Sendable (String) async throws -> HostModerationSnapshot,
    waitForBlockListChange: @escaping @Sendable (String, UInt64) async throws -> HostModerationSnapshot,
    readAuthoritativeIdentity: @escaping @Sendable (String, IdentityKind) async throws -> String?,
    postNotification: @escaping @Sendable (HostNotification) async throws -> Void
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
    self.postNotification = postNotification
  }

  func bindGeneration(_ generation: UInt64) {
    sessionGeneration = generation
  }

  func publicKey() async throws -> String {
    account
  }

  func authorize(account: String, generation: UInt64) async throws {
    guard account == self.account, generation == sessionGeneration,
      await currentPolicy().permits else {
      throw HostError.Unauthorized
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
  }

  func signEvent(request: SignEventRequest) async throws -> String {
    try await authorize(account: request.account, generation: request.generation)
    guard request.version == 1, let data = request.unsignedJson.data(using: .utf8),
      let event = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
      event["pubkey"] as? String == account,
      let kind = event["kind"] as? Int,
      let tags = event["tags"] as? [Any],
      event["id"] as? String != nil,
      event["created_at"] as? Int != nil,
      event["content"] as? String != nil else {
      throw HostError.Unauthorized
    }
    switch request.purpose {
    case .publicTextNote where kind == 1 && tags.isEmpty: break
    case .publicEvent where [1, 6, 7, 16, 20, 21, 22, 1018, 1068, 1111, 30023, 34235, 34236].contains(kind): break
    case .publicMediaUpload where kind == 24242 && permitsPublicMediaUpload(event): break
    case .publicList where [10001, 10003, 10015, 30000, 30003, 30004, 30005, 30006, 30007, 30015, 39089, 39092].contains(kind): break
    case .publicReport where kind == 1984: break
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
    return signature
  }

  func transformPrivateList(request: PrivateListCipher) async throws -> String {
    try await authorize(account: request.account, generation: request.generation)
    let transformed: String
    do {
      transformed = try await cipherWithMdk(account, request.payload, request.encrypt)
    } catch is CancellationError {
      throw HostError.Cancelled
    } catch let error as HostError {
      throw error
    } catch {
      throw HostError.IdentityUnavailable
    }
    try await authorize(account: request.account, generation: request.generation)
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
    try await authorize(account: account, generation: generation)
    let snapshot: HostModerationSnapshot
    do {
      snapshot = try await read()
    } catch is CancellationError {
      throw HostError.Cancelled
    } catch {
      throw HostError.IdentityUnavailable
    }
    try await authorize(account: account, generation: generation)
    return snapshot
  }

  func deliverNotification(request: HostNotification) async throws {
    try await authorize(account: request.account, generation: request.generation)
    do {
      try await postNotification(request)
    } catch is CancellationError {
      throw HostError.Cancelled
    } catch let error as HostError {
      throw error
    } catch {
      throw HostError.NotificationDeliveryFailed
    }
    try await authorize(account: request.account, generation: request.generation)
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
    try await authorize(account: account, generation: generation)
    let state: HostIdentityState
    do {
      if kind == .mutes {
        let list = try await readBlockList(account).muteList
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
    return state
  }

  func mutateIdentity(request: HostIdentityRequest) async throws {
    try await authorize(account: request.account, generation: request.generation)
    guard request.version == 1 else { throw HostError.Unauthorized }
    do {
      try await writeIdentity(request)
    } catch is CancellationError {
      throw HostError.Cancelled
    } catch let error as HostError {
      throw error
    } catch {
      throw HostError.SigningFailed
    }
  }
}

struct SocialPolicy: Sendable {
  var enabled = false
  var foreground = false
  var unlocked = false

  var permits: Bool { enabled && foreground && unlocked }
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
  private let foreground: @Sendable () -> Bool
  private var policy = SocialPolicy()
  private var engine: SocialEngine?
  private var session: SocialSession?
  private var retiringGeneration: UInt64?
  private var foregroundGeneration: UInt64 = 0

  init(runtime: Runtime, foreground: @escaping @Sendable () -> Bool) {
    self.runtime = runtime
    self.foreground = foreground
  }

  /// A new session starts denied; the native feature owner must opt it in explicitly.
  func activate(
    account: String, storageRoot: String,
    foreground: Bool, foregroundGeneration: UInt64
  ) async throws -> SocialSession {
    await transitionGate.acquire()
    do {
      try Task.checkCancellation()
      try await retireCurrent()
      if foregroundGeneration >= self.foregroundGeneration {
        self.foregroundGeneration = foregroundGeneration
        policy = SocialPolicy(foreground: foreground)
      } else {
        policy = SocialPolicy(foreground: policy.foreground)
      }
      let engine: SocialEngine
      if let current = self.engine {
        engine = current
      } else {
        engine = try SocialEngine(options: SocialOptions(
          storageRoot: storageRoot, cacheMib: 64, operationTimeoutMs: 5_000,
          allowLoopbackRelay: false
        ))
        self.engine = engine
      }
      let runtime = self.runtime
      let foreground = self.foreground
      let hostSigner = SocialHostSigner(
        account: account,
        currentPolicy: { [weak self] in await self?.currentPolicy() ?? SocialPolicy() },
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
        writeIdentity: { request in
          try await runtime.socialMutateIdentity(request, foreground: foreground)
        },
        cipherWithMdk: { account, payload, encrypt in
          try await runtime.socialCipher(account: account, payload: payload, encrypt: encrypt, foreground: foreground)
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
        postNotification: { request in
          try await postSocialNotification(request)
        }
      )
      var storageKey = try SocialStorageKey.load(account: account)
      defer { storageKey.resetBytes(in: 0..<storageKey.count) }
      let opened = try await engine.activate(account: account, signer: hostSigner, storageKey: storageKey)
      await hostSigner.bindGeneration(opened.generation())
      try opened.setPolicy(policy: SessionPolicy(
        enabled: policy.enabled, foreground: policy.foreground, unlocked: policy.unlocked
      ))
      self.session = opened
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
    policy = SocialPolicy(enabled: enabled, foreground: policy.foreground, unlocked: unlocked)
    try current.setPolicy(policy: SessionPolicy(
      enabled: enabled, foreground: policy.foreground, unlocked: unlocked
    ))
  }

  func setForeground(_ foreground: Bool, generation: UInt64) throws {
    guard generation >= foregroundGeneration else { return }
    foregroundGeneration = generation
    policy.foreground = foreground
    try session?.setPolicy(policy: SessionPolicy(
      enabled: policy.enabled, foreground: foreground, unlocked: policy.unlocked
    ))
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
      if session?.account() == account { try await retireCurrent() }
      if engine == nil {
        engine = try SocialEngine(options: SocialOptions(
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
      await transitionGate.release()
    } catch {
      await transitionGate.release()
      throw error
    }
  }

  private func currentPolicy() -> SocialPolicy { policy }

  private func retireCurrent() async throws {
    policy = SocialPolicy(foreground: policy.foreground)
    let current = session
    guard let current else { return }
    retiringGeneration = current.generation()
    current.invalidate()
    try await engine?.retire(generation: current.generation())
    if session === current { session = nil }
    retiringGeneration = nil
  }
}
