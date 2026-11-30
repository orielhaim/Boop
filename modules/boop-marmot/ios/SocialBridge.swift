import BoopSocial
import ExpoModulesCore
import Foundation

func socialProtocolCall<T>(_ work: () async throws -> T) async throws -> T {
  do {
    return try await work()
  } catch is CancellationError {
    throw problem("SocialCancelled")
  } catch let error as SocialError {
    let name = String(describing: error)
    throw problem("Social" + name.prefix(1).uppercased() + String(name.dropFirst()))
  } catch let error as Exception {
    throw error
  } catch {
    throw problem("SocialNativeFailure")
  }
}

actor SocialBridge {
  private var active: SocialSession?
  private var windows: [String: (UInt64, SocialWindow)] = [:]
  private var cancellations: [String: SocialCancellation] = [:]

  func install(_ session: SocialSession) {
    for (_, window) in windows.values { window.closeWindow() }
    windows.removeAll()
    for token in cancellations.values { token.cancel() }
    cancellations.removeAll()
    active = session
  }

  func session(_ generation: String) throws -> SocialSession {
    guard let active, String(active.generation()) == generation else {
      throw problem("SocialSessionClosed")
    }
    return active
  }

  func retire(_ generation: String) {
    guard let active, String(active.generation()) == generation else { return }
    active.invalidate()
    for (_, window) in windows.values { window.closeWindow() }
    windows.removeAll()
    for token in cancellations.values { token.cancel() }
    cancellations.removeAll()
    self.active = nil
  }

  func begin(_ id: String) throws -> SocialCancellation {
    guard !id.isEmpty, id.count <= 100, cancellations[id] == nil else {
      throw problem("SocialCancellationInUse")
    }
    let token = SocialCancellation()
    cancellations[id] = token
    return token
  }

  func end(_ id: String) { cancellations.removeValue(forKey: id) }

  func cancel(_ id: String) { cancellations.removeValue(forKey: id)?.cancel() }

  func opened(_ generation: String, window: SocialWindow) throws -> Document {
    let active: SocialSession
    do { active = try session(generation) } catch {
      window.closeWindow()
      throw error
    }
    let snapshot: WindowSnapshot
    do { snapshot = try window.snapshot() } catch {
      window.closeWindow()
      throw error
    }
    let id = UUID().uuidString.lowercased()
    windows[id] = (active.generation(), window)
    return ["id": id, "snapshot": socialSnapshot(snapshot)]
  }

  func window(_ generation: String, id: String) throws -> SocialWindow {
    let active = try session(generation)
    guard let entry = windows[id], entry.0 == active.generation() else {
      throw problem("SocialWindowClosed")
    }
    return entry.1
  }

  func close(_ generation: String, id: String) throws {
    let window = try window(generation, id: id)
    window.closeWindow()
    windows.removeValue(forKey: id)
  }
}

func socialRevision(_ generation: String, _ sequence: String) throws -> WindowRevision {
  guard let generation = UInt64(generation), let sequence = UInt64(sequence) else {
    throw problem("SocialInvalidArgument")
  }
  return WindowRevision(generation: generation, sequence: sequence)
}

func socialRevisionDocument(_ revision: WindowRevision) -> Document {
  ["generation": String(revision.generation), "sequence": String(revision.sequence)]
}

private func socialPost(_ post: PostView) -> Document {
  [
    "id": post.id,
    "kind": String(describing: post.kind),
    "createdAt": String(post.createdAt),
    "title": socialNullable(post.title),
    "text": socialNullable(post.content?.original),
    "contentWarning": socialNullable(post.contentWarning),
    "author": [
      "publicKey": post.author.publicKey,
      "name": socialNullable(post.author.name),
      "displayName": socialNullable(post.author.displayName),
    ],
    "visibility": socialVisibility(post.visibility),
  ]
}

private func socialVisibility(_ visibility: PostVisibility) -> String {
  return switch visibility {
  case .visible: "visible"
  case .sensitive: "sensitive"
  case .expired: "expired"
  case .withdrawn: "withdrawn"
  case .muted: "muted"
  case .superseded: "superseded"
  case .blocked: "blocked"
  case .hidden: "hidden"
  case .filtered: "filtered"
  case .distanceUnavailable: "distance_unavailable"
  case .moderationUnavailable: "moderation_unavailable"
  }
}

private func socialInfo(_ info: WindowInfo) -> Document {
  [
    "anchor": socialNullable(info.anchor),
    "previousCached": info.previousCached,
    "nextCached": info.nextCached,
    "sync": String(describing: info.sync),
    "pending": [
      "count": info.pending.count,
      "more": info.pending.more,
      "eligibilityChanged": info.pending.eligibilityChanged,
    ],
  ]
}

func socialSnapshot(_ snapshot: WindowSnapshot) -> Document {
  [
    "revision": socialRevisionDocument(snapshot.revision),
    "info": socialInfo(snapshot.info),
    "posts": snapshot.posts.map(socialPost),
  ]
}

func socialDelta(_ delta: WindowDelta) -> Document {
  [
    "revision": socialRevisionDocument(delta.revision),
    "previousSequence": String(delta.previousSequence),
    "info": delta.info.map { socialInfo($0) as Any } ?? NSNull(),
    "upserted": delta.upserted.map(socialPost),
    "removed": delta.removed,
    "order": delta.order.map { $0 as Any } ?? NSNull(),
  ]
}

private func socialNullable(_ value: String?) -> Any { value.map { $0 as Any } ?? NSNull() }
