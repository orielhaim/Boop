import { useEffect, useState, useSyncExternalStore } from "react";
import { useIsFocused } from "expo-router";
import { useTranslation } from "react-i18next";
import { Pressable } from "react-native";
import { StyleSheet } from "react-native-unistyles";
import { useDialog } from "@/components/ui/dialog";
import { Icon, Ink, tapFeedback } from "@/components/ui/kit";
import { namespaces, resolveLanguage } from "@/i18n";
import { formatDateTime } from "@/i18n/format";
import { useLocal } from "@/services/local-context";
import { space, useTheme } from "@/theme";

export function HistoryNotice({ group }: { group?: string }) {
  const { deviceController, marmotChats } = useLocal();
  const dialog = useDialog();
  const { t, i18n } = useTranslation(namespaces);
  const { colors } = useTheme();
  // Keep the banner tied to one durable occurrence, including its dismissal.
  const notice = useSyncExternalStore(deviceController.subscribe, () => {
    const state = deviceController.getState();
    return state.connection === "observing"
      ? state.projections.recovery?.notices.find((item) =>
          item.groupIdHex === null
            ? group === undefined
            : marmotChats.conversationKey(item.groupIdHex) === group,
        )
      : undefined;
  });
  if (!notice) return null;
  const title = t(
    group
      ? "messages:marmot.groupHistoryIncomplete"
      : "messages:marmot.historyNotice.account",
  );
  const review = t("messages:marmot.historyNotice.review");
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={title}
      accessibilityHint={review}
      onPress={() => {
        tapFeedback();
        const reason = t(`messages:marmot.historyNotice.${notice.cause}`);
        const date =
          notice.parkedAtMs === null
            ? undefined
            : formatDateTime(
                notice.parkedAtMs,
                resolveLanguage(i18n.resolvedLanguage),
              );
        void dialog.show({
          title,
          message: [reason, date, t("messages:marmot.historyNotice.help")]
            .filter(Boolean)
            .join("\n\n"),
          actions: [
            { label: t("common:cancel"), tone: "cancel" },
            {
              label: t("messages:marmot.historyNotice.dismiss"),
              run: async (signal) => {
                if (!signal.aborted)
                  await deviceController.dismissHistoryNotice(notice.noticeId);
              },
            },
          ],
        });
      }}
      style={({ pressed }) => [
        styles.row,
        { backgroundColor: pressed ? colors.selected : colors.background },
      ]}
    >
      <Icon name="warning" color={colors.warning} size={18} />
      <Ink kind="caption" style={styles.text}>
        {title}
      </Ink>
      <Ink kind="caption" style={{ color: colors.accent }}>
        {review}
      </Ink>
    </Pressable>
  );
}

// MDK evaluates the one-day deadline on read, without a timer event.
// A dismissal destroys the remaining local offer, so bind it to the exact
// predecessor the user saw, including on a second or later upgrade.
export function SuccessorNotice({ group }: { group: string }) {
  const { marmotChats, marmotSession, lock, isCurrent } = useLocal();
  const focused = useIsFocused();
  const dialog = useDialog();
  const { t } = useTranslation(namespaces);
  const { colors } = useTheme();
  const current = useSyncExternalStore(marmotSession.subscribe, () =>
    marmotChats.currentGroup(group),
  );
  const active = useSyncExternalStore(
    lock.subscribe,
    () => lock.getState().active && !lock.getState().locked,
  );
  const [revision, setRevision] = useState(0);
  const [state, setState] = useState<{
    id: string;
    status: "awaiting" | "not_received";
  }>();
  useEffect(() => {
    if (!focused || !active) return;
    let live = true;
    void marmotChats
      .groupAccess(current)
      .then(({ successorStatus: status }) => {
        if (live)
          setState(
            status === "awaiting" || status === "not_received"
              ? { id: current, status }
              : undefined,
          );
      })
      .catch(() => {
        if (live) setState(undefined);
      });
    return () => {
      live = false;
    };
  }, [active, focused, marmotChats, current, revision]);
  if (!active || !focused || state?.id !== current) return null;
  const title = t(`messages:marmot.reinitSuccessor.${state.status}`);
  const canDismiss = state.status === "not_received";
  return (
    <Pressable
      accessibilityRole={canDismiss ? "button" : "text"}
      disabled={!canDismiss}
      onPress={() => {
        const permitted = lock.foregroundGuard();
        void dialog.show({
          title,
          message: t("messages:marmot.dismissReinitHelp"),
          actions: [
            { label: t("common:cancel"), tone: "cancel" },
            {
              label: t("messages:marmot.dismissReinitSuccessorNotice"),
              tone: "danger",
              run: async (signal) => {
                if (
                  signal.aborted ||
                  !permitted() ||
                  !isCurrent() ||
                  marmotChats.currentGroup(group) !== current
                )
                  return;
                try {
                  await marmotChats.dismissReinitSuccessorNotice(current);
                } finally {
                  setRevision((value) => value + 1);
                }
              },
            },
          ],
        });
      }}
      style={styles.row}
    >
      <Icon name="refresh" color={colors.warning} size={18} />
      <Ink kind="caption" style={styles.text}>
        {title}
      </Ink>
      {canDismiss && (
        <Ink kind="caption" style={{ color: colors.accent }}>
          {t("messages:marmot.historyNotice.review")}
        </Ink>
      )}
    </Pressable>
  );
}

const styles = StyleSheet.create({
  row: {
    flexDirection: "row",
    alignItems: "center",
    minHeight: 44,
    gap: space.sm,
    paddingHorizontal: space.md,
    paddingVertical: space.sm,
    borderRadius: 12,
    marginHorizontal: space.sm,
  },
  text: { flex: 1 },
});
