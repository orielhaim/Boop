import { useSyncExternalStore } from "react";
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
  const { deviceController } = useLocal();
  const dialog = useDialog();
  const { t, i18n } = useTranslation(namespaces);
  const { colors } = useTheme();
  // Keep the banner tied to one durable occurrence, including its dismissal.
  const notice = useSyncExternalStore(deviceController.subscribe, () => {
    const state = deviceController.getState();
    return state.connection === "observing"
      ? state.projections.recovery?.notices.find(
          (item) => item.groupIdHex === (group ?? null),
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
