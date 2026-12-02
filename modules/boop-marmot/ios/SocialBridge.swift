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
  private var media: [String: (UInt64, PublicMediaDownload)] = [:]
  private var mediaEpoch: UInt64 = 0
  private var cancellations: [String: SocialCancellation] = [:]

  func install(_ session: SocialSession) {
    for (_, window) in windows.values { window.closeWindow() }
    windows.removeAll()
    releaseMedia()
    mediaEpoch &+= 1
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
    retireActive(active)
  }

  func retire(account: String) {
    guard let active, active.account() == account else { return }
    retireActive(active)
  }

  private func retireActive(_ active: SocialSession) {
    active.invalidate()
    for (_, window) in windows.values { window.closeWindow() }
    windows.removeAll()
    releaseMedia()
    mediaEpoch &+= 1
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

  func validateCancellation(_ id: String, token: SocialCancellation) throws {
    guard cancellations[id] === token else { throw problem("SocialCancelled") }
  }

  func revokeMedia(_ generation: String) {
    guard let active, String(active.generation()) == generation else { return }
    mediaEpoch &+= 1
    releaseMedia()
  }

  func revokeCurrentMedia() {
    guard active != nil else { return }
    mediaEpoch &+= 1
    releaseMedia()
  }

  func mediaEpoch(for generation: String) throws -> UInt64 {
    _ = try session(generation)
    return mediaEpoch
  }

  func validate(_ generation: String, epoch: UInt64, cancellationId: String, token: SocialCancellation) throws {
    _ = try session(generation)
    guard epoch == mediaEpoch else { throw problem("SocialSessionClosed") }
    guard cancellations[cancellationId] === token else { throw problem("SocialCancelled") }
  }

  func validate(_ generation: String, epoch: UInt64) throws {
    _ = try session(generation)
    guard epoch == mediaEpoch else { throw problem("SocialSessionClosed") }
  }

  func registerMedia(
    _ generation: String,
    epoch: UInt64,
    download: PublicMediaDownload,
    cancellationId: String,
    token: SocialCancellation
  ) throws -> Document {
    let active = try session(generation)
    guard epoch == mediaEpoch else { throw problem("SocialSessionClosed") }
    guard cancellations[cancellationId] === token else { throw problem("SocialCancelled") }
    let id = UUID().uuidString.lowercased()
    media[id] = (active.generation(), download)
    do {
      return ["id": id, "path": try download.localPath(), "mime": download.mimeType()]
    } catch {
      media.removeValue(forKey: id)?.1.release()
      throw error
    }
  }

  func closeMedia(_ generation: String, id: String) throws {
    let active = try session(generation)
    guard let entry = media[id], entry.0 == active.generation() else { throw problem("SocialMediaClosed") }
    media.removeValue(forKey: id)
    entry.1.release()
  }

  private func releaseMedia() {
    for (_, download) in media.values { download.release() }
    media.removeAll()
  }

  func opened(
    _ generation: String,
    window: SocialWindow,
    epoch: UInt64,
    cancellationId: String,
    token: SocialCancellation
  ) throws -> Document {
    let active: SocialSession
    do {
      try validate(generation, epoch: epoch, cancellationId: cancellationId, token: token)
      active = try session(generation)
    } catch {
      window.closeWindow()
      throw error
    }
    let snapshot: String
    do { snapshot = try window.snapshotJson() } catch {
      window.closeWindow()
      throw error
    }
    let id = UUID().uuidString.lowercased()
    windows[id] = (active.generation(), window)
    do {
      try validate(generation, epoch: epoch, cancellationId: cancellationId, token: token)
    } catch {
      windows.removeValue(forKey: id)
      window.closeWindow()
      throw error
    }
    return ["id": id, "snapshot": snapshot]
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

private func socialNullable(_ value: String?) -> Any { value.map { $0 as Any } ?? NSNull() }
