import { useLayoutEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { AppState } from "react-native";
import { useDialog, type DialogAction } from "@/components/ui/dialog";
import { chatMuteDurations, muteChats } from "@/core/marmot/chat-mute";
import { useLocal } from "@/services/local-context";

export function useChatNotifications() {
  const { t } = useTranslation(["messages", "common"]);
  const dialog = useDialog();
  const { isCurrent, lock, marmotChats } = useLocal();

  return (
    groups: readonly string[],
    settings?: {
      mode: "all" | "mentions";
      muted: boolean;
      refresh: () => void;
    },
  ) => {
    const foreground = lock.foregroundGuard();
    const action = (
      label: string,
      apply: () => Promise<void>,
      selected = false,
    ): DialogAction => ({
      label,
      tone: selected ? "primary" : "neutral",
      async run(signal) {
        if (signal.aborted || !isCurrent() || !foreground()) return;
        await apply();
        if (!signal.aborted && isCurrent() && foreground()) settings?.refresh();
      },
    });
    const actions: DialogAction[] = [];
    if (settings) {
      const [group] = groups;
      for (const value of ["all", "mentions"] as const) {
        actions.push(
          action(
            t(`chatMute.${value}`),
            () => marmotChats.setChatNotificationMode(group, value),
            settings.mode === value,
          ),
        );
      }
      // Mode and mute are independent in MDK. Changing mode never shortens a
      // timer or silently re-enables notifications.
      if (settings.muted)
        actions.push(
          action(t("marmot.unmuteConversation"), () =>
            marmotChats.clearChatMuted(group),
          ),
        );
    }
    for (const { label, ms } of chatMuteDurations) {
      const title = !settings
        ? t(`chatMute.${label}`)
        : ms === null
          ? t("chatMute.off")
          : t(`chatMute.offFor.${label}`);
      actions.push(
        action(title, () => muteChats(groups, ms, marmotChats.setChatMuted)),
      );
    }
    void dialog.show({
      title: settings
        ? t("chatMute.notificationsTitle")
        : t("chatMute.title", { count: groups.length }),
      actions: [{ label: t("common:cancel"), tone: "cancel" }, ...actions],
    });
  };
}

/** Update mounted UI at the next deadline and recheck the wall clock on resume. */
export function useChatClock(deadlines: readonly number[], enabled: boolean) {
  const [now, setNow] = useState(Date.now);
  useLayoutEffect(() => {
    if (!enabled || !deadlines.length) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    function update() {
      clearTimeout(timer);
      if (AppState.currentState !== "active") return;
      const current = Date.now();
      // A new window snapshot can contain exactly the same deadlines. Avoid
      // another render unless a boundary actually changed sides.
      let next = Infinity;
      for (const deadline of deadlines) {
        if (deadline > current !== deadline > now) {
          setNow(current);
          return;
        }
        if (deadline > current) next = Math.min(next, deadline);
      }
      if (Number.isFinite(next))
        timer = setTimeout(update, Math.min(next - current, 2_147_483_647));
    }
    update();
    const subscription = AppState.addEventListener("change", update);
    return () => {
      clearTimeout(timer);
      subscription.remove();
    };
  }, [deadlines, enabled, now]);
  return now;
}
