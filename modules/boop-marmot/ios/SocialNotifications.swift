import BoopSocial
import Foundation
import UserNotifications

private final class SocialNotificationPresenter: NSObject, UNUserNotificationCenterDelegate {
  @MainActor static let shared = SocialNotificationPresenter()

  func userNotificationCenter(
    _ center: UNUserNotificationCenter, willPresent notification: UNNotification
  ) async -> UNNotificationPresentationOptions {
    notification.request.content.threadIdentifier == "boop-social" ? [.banner, .list, .sound] : []
  }
}

@MainActor
func requestSocialNotificationAuthorization() async throws -> Bool {
  try await UNUserNotificationCenter.current().requestAuthorization(options: [.alert, .sound])
}

@MainActor
func postSocialNotification(_ request: HostNotification, check: SocialDispatchCheck) async throws {
  guard !request.id.isEmpty, request.id.utf8.count <= 128 else {
    throw HostError.NotificationDeliveryFailed
  }
  let center = UNUserNotificationCenter.current()
  let settings = await center.notificationSettings()
  guard settings.authorizationStatus == .authorized
    || settings.authorizationStatus == .provisional
    || settings.authorizationStatus == .ephemeral else {
    throw HostError.NotificationPermissionUnavailable
  }

  let content = UNMutableNotificationContent()
  content.title = "Boop"
  let hebrew = Locale.preferredLanguages.first?.split(separator: "-").first == "he"
  content.body = hebrew ? "פעילות חברתית חדשה" : "New social activity"
  content.sound = .default
  content.threadIdentifier = "boop-social"
  try Task.checkCancellation()
  if center.delegate == nil {
    center.delegate = SocialNotificationPresenter.shared
  }
  try check()
  try await center.add(UNNotificationRequest(identifier: request.id, content: content, trigger: nil))
}
