import { router } from "expo-router";
import { useState, useSyncExternalStore } from "react";
import { useTranslation } from "react-i18next";
import { View } from "react-native";
import { StyleSheet } from "react-native-unistyles";
import { Ink } from "@/components/ui/kit";
import { ListGroup, ListRow } from "@/components/ui/list-group";
import { conversationRoute } from "@/components/messages/marmot-inbox";
import { useMarmotChatLists } from "@/components/messages/marmot-chat-lists";
import { useContactDirectory } from "@/db/contacts";
import { useChatsEnabled, useLocal } from "@/services/local-context";
import { useTheme } from "@/theme";
import {
  DeviceCard,
  DeviceNote,
  formatActivity,
  type DeviceController,
} from "./presentation";

const PAGE_SIZE = 12;

export function DeviceSynchronization({
  state,
}: {
  state: ReturnType<DeviceController["getState"]>;
}) {
  const { t, i18n } = useTranslation("devices");
  const { colors } = useTheme();
  const chatsEnabled = useChatsEnabled();
  const {
    projections: {
      pairing,
      history,
      closedChats,
      leftoverChats,
      roster,
      recovery,
    },
  } = state;
  const progress = pairing?.chatProgress;
  const [historyLimit, setHistoryLimit] = useState(PAGE_SIZE);
  const [closedLimit, setClosedLimit] = useState(PAGE_SIZE);
  const { inbox, archive } = useMarmotChatLists();
  const { privacy, marmotChats } = useLocal();
  useSyncExternalStore(privacy.subscribe, privacy.revision);
  const { byKey } = useContactDirectory(
    chatsEnabled && Boolean(history?.length || closedChats?.length),
  );
  const titles = new Map<string, string>();
  if (chatsEnabled) {
    for (const { snapshot } of [archive, inbox]) {
      for (const row of snapshot?.rows ?? []) {
        if (row.invited || row.membership !== "member") continue;
        const peer = row.kind === "direct" && row.peer;
        if (peer && privacy.isBlocked(peer)) continue;
        const title = (peer && byKey.get(peer)?.name) || row.title;
        if (title) titles.set(row.id, title);
      }
    }
  }
  const chatName = (id: string, index: number) =>
    titles.get(marmotChats.conversationKey(id)) ??
    t("conversationNumber", { number: index + 1 });

  return (
    <>
      <DeviceCard>
        <Ink kind="heading" accessibilityRole="header">
          {t("sync")}
        </Ink>
        {!progress?.length && <Ink muted>{t("noProgress")}</Ink>}
        {progress?.map((entry) => {
          const device = roster?.find(
            (row) => row.slotIdHex === entry.slotIdHex,
          );
          const done = entry.total - entry.remaining;
          const status = t(entry.onNewDevice ? "syncingNew" : "syncingOther", {
            done,
            total: entry.total,
          });
          return (
            <View
              key={`${entry.slotIdHex}-${entry.onNewDevice}`}
              style={styles.progress}
            >
              {device?.label && <Ink kind="rowTitle">{device.label}</Ink>}
              <Ink muted accessible={!entry.total}>
                {status}
              </Ink>
              {entry.closed > 0 && (
                <Ink muted>{t("syncExcluded", { count: entry.closed })}</Ink>
              )}
              {entry.total > 0 && (
                <View
                  accessible
                  accessibilityRole="progressbar"
                  accessibilityLabel={device?.label || t("sync")}
                  accessibilityValue={{
                    min: 0,
                    max: entry.total,
                    now: done,
                    text: status,
                  }}
                  style={styles.track}
                >
                  <View
                    style={[
                      styles.fill,
                      {
                        width: `${(100 * done) / entry.total}%`,
                        backgroundColor: colors.accent,
                      },
                    ]}
                  />
                </View>
              )}
            </View>
          );
        })}
      </DeviceCard>
      {history?.length ? (
        <ListGroup title={t("history")}>
          {history.slice(0, historyLimit).map((entry, index) => {
            const stage = entry.state;
            const title =
              stage.kind === "imported"
                ? t("historyImported", {
                    date: formatActivity(stage.at, i18n.resolvedLanguage),
                  })
                : stage.kind === "receiving"
                  ? t(stage.retrying ? "historyRetrying" : "historyReceiving")
                  : t("unknown");
            const source =
              stage.kind === "imported" && stage.from.deviceLabel
                ? t("historyFrom", { name: stage.from.deviceLabel })
                : undefined;
            return (
              <ListRow
                key={entry.groupIdHex}
                icon="chat"
                title={chatName(entry.groupIdHex, index)}
                detail={source ? `${title} · ${source}` : title}
                detailLines={3}
                onPress={
                  chatsEnabled
                    ? () => router.push(conversationRoute(entry.groupIdHex))
                    : undefined
                }
              />
            );
          })}
          {history.length > historyLimit && (
            <ListRow
              title={t("moreConversations")}
              onPress={() => setHistoryLimit((n) => n + PAGE_SIZE)}
            />
          )}
        </ListGroup>
      ) : (
        <DeviceNote>{t(history ? "noHistory" : "loading")}</DeviceNote>
      )}
      {recovery &&
        (recovery.inboxCatchingUp ||
          recovery.catchingUpGroupIdsHex.length > 0 ||
          recovery.notices.length > 0) && (
          <DeviceCard>
            <Ink kind="rowTitle">{t("recovery")}</Ink>
            {recovery.inboxCatchingUp && <Ink muted>{t("recoveryInbox")}</Ink>}
            {recovery.catchingUpGroupIdsHex.length > 0 && (
              <Ink muted>
                {t("recoveryCatchingUp", {
                  count: recovery.catchingUpGroupIdsHex.length,
                })}
              </Ink>
            )}
            {recovery.notices.length > 0 && (
              <Ink muted>
                {t("recoveryIncomplete", { count: recovery.notices.length })}
              </Ink>
            )}
          </DeviceCard>
        )}
      {!!closedChats?.length && (
        <ListGroup title={t("closedChats", { count: closedChats.length })}>
          {closedChats
            .slice(0, closedLimit)
            .map(({ groupIdHex, reason, activation }, index) => (
              <ListRow
                key={groupIdHex}
                icon="chat"
                title={chatName(groupIdHex, index)}
                detail={t(
                  reason === "chatRelays"
                    ? "unavailableRelays"
                    : reason === "deviceLimitReached" ||
                        activation === "alreadyEnabled"
                      ? "chatDeviceLimit"
                      : activation,
                )}
                detailLines={4}
                onPress={
                  chatsEnabled
                    ? () =>
                        router.push(conversationRoute(groupIdHex, "details"))
                    : undefined
                }
              />
            ))}
          {closedChats.length > closedLimit && (
            <ListRow
              title={t("moreConversations")}
              onPress={() => setClosedLimit((n) => n + PAGE_SIZE)}
            />
          )}
        </ListGroup>
      )}
      {!!leftoverChats && (
        <DeviceCard>
          <Ink>{t("leftoverChats", { count: leftoverChats })}</Ink>
          <Ink muted>{t("leftoverHelp")}</Ink>
        </DeviceCard>
      )}
    </>
  );
}

const styles = StyleSheet.create((theme) => ({
  progress: { gap: theme.space.sm },
  track: {
    height: 5,
    backgroundColor: theme.colors.recessed,
    borderRadius: 5,
    overflow: "hidden",
  },
  fill: { height: "100%", borderRadius: 5 },
}));
