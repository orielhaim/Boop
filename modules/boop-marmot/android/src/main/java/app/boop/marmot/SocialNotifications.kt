package app.boop.marmot

import android.Manifest
import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.content.Context
import android.content.pm.PackageManager
import android.os.Build
import java.util.Locale

private const val SOCIAL_CHANNEL_ID = "boop-social"
private const val SOCIAL_NOTIFICATION_ID = 7314

/** Posts a generic notification; event content and author identity stay private. */
internal fun postSocialNotification(context: Context, id: String) {
  if (id.isBlank() || id.length > 128) return
  if (Build.VERSION.SDK_INT >= 33 &&
    context.checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED) {
    return
  }
  val manager = context.getSystemService(NotificationManager::class.java) ?: return
  val hebrew = Locale.getDefault().language in setOf("he", "iw")
  if (Build.VERSION.SDK_INT >= 26) {
    manager.createNotificationChannel(
      NotificationChannel(SOCIAL_CHANNEL_ID, if (hebrew) "חברתי" else "Social", NotificationManager.IMPORTANCE_DEFAULT),
    )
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
  runCatching { manager.notify(id, SOCIAL_NOTIFICATION_ID, notification) }
}
