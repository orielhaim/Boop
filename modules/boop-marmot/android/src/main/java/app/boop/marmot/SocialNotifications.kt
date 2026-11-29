package app.boop.marmot

import android.Manifest
import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.content.Context
import android.content.pm.PackageManager
import android.os.Build
import app.boop.social.ffi.HostException
import java.util.Locale

private const val SOCIAL_CHANNEL_ID = "boop-social"
private const val SOCIAL_NOTIFICATION_ID = 7314

/** Posts a generic notification; event content and author identity stay private. */
internal fun postSocialNotification(context: Context, id: String, check: () -> Unit) {
  if (id.isBlank() || id.length > 128) throw HostException.NotificationDeliveryFailed()
  if (Build.VERSION.SDK_INT >= 33 &&
    context.checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED) {
    throw HostException.NotificationPermissionUnavailable()
  }
  val manager = context.getSystemService(NotificationManager::class.java)
    ?: throw HostException.NotificationDeliveryFailed()
  val hebrew = Locale.getDefault().language in setOf("he", "iw")
  if (Build.VERSION.SDK_INT >= 26) {
    manager.createNotificationChannel(
      NotificationChannel(SOCIAL_CHANNEL_ID, if (hebrew) "חברתי" else "Social", NotificationManager.IMPORTANCE_DEFAULT),
    )
  }
  if (!manager.areNotificationsEnabled() ||
    (Build.VERSION.SDK_INT >= 26 && manager.getNotificationChannel(SOCIAL_CHANNEL_ID)?.importance == NotificationManager.IMPORTANCE_NONE)) {
    throw HostException.NotificationPermissionUnavailable()
  }
  val icon = context.applicationInfo.icon.takeIf { it != 0 } ?: android.R.drawable.ic_dialog_info
  val notification = if (Build.VERSION.SDK_INT >= 26) {
    Notification.Builder(context, SOCIAL_CHANNEL_ID)
  } else {
    @Suppress("DEPRECATION")
    Notification.Builder(context)
  }
    .setSmallIcon(icon)
    .setContentTitle(context.applicationInfo.loadLabel(context.packageManager))
    .setContentText(if (hebrew) "פעילות חברתית חדשה" else "New social activity")
    .setVisibility(Notification.VISIBILITY_PRIVATE)
    .setAutoCancel(true)
    .setOnlyAlertOnce(true)
    .build()
  check()
  try {
    manager.notify(id, SOCIAL_NOTIFICATION_ID, notification)
  } catch (_: SecurityException) {
    throw HostException.NotificationPermissionUnavailable()
  } catch (_: Throwable) {
    throw HostException.NotificationDeliveryFailed()
  }
}
