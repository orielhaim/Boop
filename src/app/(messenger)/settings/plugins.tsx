import { router } from "expo-router";
import { useEffect } from "react";
import { useTranslation } from "react-i18next";
import { ActivityIndicator, View } from "react-native";
import { DownloadProgressRing } from "@/components/downloads/progress-ring";
import { FileStackArtwork } from "@/components/ui/file-stack-artwork";
import { IllustratedEmptyState } from "@/components/ui/illustrated-empty-state";
import { StyleSheet } from "react-native-unistyles";
import { useStore } from "zustand";
import { ScreenHeader } from "@/components/navigation/screen-header";
import { usePluginAction } from "@/components/plugins/settings-action";
import {
  Action,
  Card,
  Icon,
  Ink,
  Screen,
  type IconName,
} from "@/components/ui/kit";
import { ListGroup, ListRow } from "@/components/ui/list-group";
import { useLocal } from "@/services/local-context";
import { useTheme } from "@/theme";

export default function Plugins() {
  const { t } = useTranslation("settings");
  const { torrents } = useLocal();
  const { delivery, initialized, loadFailed } = useStore(torrents.state);
  const { busy, run } = usePluginAction();
  const { colors } = useTheme();
  const installed = delivery?.kind === "installed";

  useEffect(() => {
    void torrents.refresh();
  }, [torrents]);
  useEffect(() => {
    if (installed && !initialized && !loadFailed) void torrents.retryLoad();
  }, [initialized, installed, loadFailed, torrents]);

  const installing = delivery?.kind === "installing";
  const progress =
    installing && delivery.total > 0
      ? Math.max(0, Math.min(1, delivery.received / delivery.total))
      : undefined;
  let action: { title: string; icon: IconName; run: () => void } | undefined;
  switch (delivery?.kind) {
    case "notInstalled":
    case "failed":
      action = {
        title: t(delivery.kind === "failed" ? "pluginRetry" : "pluginInstall"),
        icon: delivery.kind === "failed" ? "refresh" : "download",
        run: () => void run(torrents.install),
      };
      break;
    case "installing":
      action = {
        title: t("pluginCancel"),
        icon: "close",
        run: () => void run(() => torrents.cancelInstall(delivery.sessionId)),
      };
      break;
    case "confirmation":
      action = {
        title: t("pluginConfirm"),
        icon: "check",
        run: () =>
          void run(async () => {
            if (!(await torrents.confirmInstall(delivery.sessionId)))
              throw new Error("ConfirmationUnavailable");
          }),
      };
      break;
    case "installed":
    case "pendingRemoval":
      action = {
        title: t("torrentPluginSettings"),
        icon: "settings",
        run: () => router.push(torrents.descriptor.settingsRoute),
      };
      break;
  }

  const status = !torrents.supported
    ? t("pluginUnsupported")
    : delivery?.kind === "failed"
      ? delivery.errorCode === -10
        ? t("pluginStorage")
        : delivery.errorCode === -6
          ? t("pluginNetwork")
          : [-2, -5, -14, -15].includes(delivery.errorCode)
            ? t("pluginPlayUnavailable")
            : t("pluginState.failed")
      : delivery?.kind === "pendingRemoval"
        ? t("pluginState.pendingRemoval")
        : undefined;

  return (
    <Screen navigationHeader={<ScreenHeader title={t("plugins")} />}>
      <Card>
        <IllustratedEmptyState
          artwork={<FileStackArtwork icon="plugins" />}
          title={t("torrents")}
          detail={t("torrentsDescription")}
        >
          {installing && (
            <View
              style={styles.progress}
              accessible
              accessibilityRole="progressbar"
              accessibilityState={{ busy: progress === undefined }}
              accessibilityValue={
                progress === undefined
                  ? undefined
                  : { min: 0, max: 100, now: Math.floor(progress * 100) }
              }
            >
              <DownloadProgressRing
                fraction={progress}
                indeterminate={progress === undefined}
              >
                <Icon name="download" size={19} />
              </DownloadProgressRing>
              {progress !== undefined && (
                <Ink kind="control" style={styles.label}>
                  {t("pluginPercent", { progress: Math.floor(progress * 100) })}
                </Ink>
              )}
            </View>
          )}
          {status && (
            <Ink
              muted
              kind="description"
              accessibilityLiveRegion="polite"
              style={styles.status}
            >
              {status}
            </Ink>
          )}
          {torrents.supported &&
            (action ? (
              <Action
                variant={installing ? "soft" : "prominent"}
                onPress={action.run}
                accessibilityState={{ busy, disabled: busy }}
                disabled={busy}
                style={styles.action}
              >
                {busy ? (
                  <ActivityIndicator
                    color={installing ? colors.accent : colors.outgoingInk}
                    size="small"
                  />
                ) : (
                  <Icon
                    name={action.icon}
                    size={20}
                    color={installing ? colors.accent : colors.outgoingInk}
                  />
                )}
                {action.title}
              </Action>
            ) : (
              <ActivityIndicator color={colors.accent} />
            ))}
        </IllustratedEmptyState>
      </Card>
      <ListGroup>
        <ListRow
          icon="connection"
          title={t("torrentPublicTransfer")}
          detail={t("torrentPrivacyNotice")}
          detailLines={0}
        />
      </ListGroup>
    </Screen>
  );
}

const styles = StyleSheet.create(({ space }) => ({
  action: { alignSelf: "center" },
  progress: { flexDirection: "row", alignItems: "center", gap: space.md },
  label: { fontVariant: ["tabular-nums"] },
  status: { textAlign: "center", paddingHorizontal: space.lg },
}));
