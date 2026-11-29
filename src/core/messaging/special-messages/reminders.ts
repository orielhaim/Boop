import * as Haptics from "expo-haptics";
import { marmot } from "@/core/marmot/native";

export type ScheduledReminder = {
  id: string;
  title: string;
  body: string;
  triggerAtSec: number;
};

type ReminderEntry = {
  reminder: ScheduledReminder;
  timeout: ReturnType<typeof setTimeout>;
};

const activeReminders = new Map<string, ReminderEntry>();

export function scheduleAppReminder(
  reminder: ScheduledReminder,
  onTrigger: (reminder: ScheduledReminder) => void,
) {
  cancelAppReminder(reminder.id);
  const delayMs = reminder.triggerAtSec * 1_000 - Date.now();
  if (delayMs <= 0) return;

  // Schedule OS local notification when available (runs even if backgrounded).
  void marmot
    .scheduleLocalNotification(
      reminder.id,
      reminder.title,
      reminder.body,
      reminder.triggerAtSec,
    )
    .catch(() => undefined);

  // Also schedule an in-app timer with haptic feedback for foreground alerts.
  // Clamp to 2^31 - 1 ms (~24.8 days) to satisfy JS timer limits.
  const boundedMs = Math.min(delayMs, 2_147_483_647);
  const timeout = setTimeout(() => {
    activeReminders.delete(reminder.id);
    if (Date.now() + 1_500 >= reminder.triggerAtSec * 1_000) {
      void Haptics.notificationAsync(
        Haptics.NotificationFeedbackType.Warning,
      ).catch(() => undefined);
      onTrigger(reminder);
    }
  }, boundedMs);

  activeReminders.set(reminder.id, { reminder, timeout });
}

export function cancelAppReminder(id: string) {
  const existing = activeReminders.get(id);
  if (existing) {
    clearTimeout(existing.timeout);
    activeReminders.delete(id);
  }
  void marmot.cancelLocalNotification(id).catch(() => undefined);
}

export function hasAppReminder(id: string) {
  return activeReminders.has(id);
}
