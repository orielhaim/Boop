import { useNavigation } from "expo-router";
import { useSyncExternalStore } from "react";
import { useTranslation } from "react-i18next";
import { View } from "react-native";
import { Action, Ink, Card } from "@/components/ui/kit";
import { useLocal } from "@/services/local-context";
import { namespaces, resolveLanguage } from "@/i18n";
import { formatBytes, formatDateTime, isolateText } from "@/i18n/format";
import {
  sameTreeOffer,
  type MarmotExternalTreeInvite,
} from "@/core/marmot/external-tree";
import { useMarmotQuery } from "./use-marmot-query";

export function useExternalTreeInvites() {
  const { marmotChats, privacy, lock, isCurrent } = useLocal();
  const navigation = useNavigation();
  const query = useMarmotQuery(
    marmotChats.pendingExternalTreeInvites,
    "pendingExternalTreeInvitesChanged",
  );
  useSyncExternalStore(privacy.subscribe, privacy.revision);
  function permitted({ transportSender }: MarmotExternalTreeInvite) {
    if (!privacy.blocks.ready()) return false;
    if (transportSender)
      return privacy.inboxFilter().showInvitation(transportSender);
    const policy = privacy.preferences();
    return policy.messages === "everyone" || policy.requests;
  }
  const rows = query.active ? (query.value?.filter(permitted) ?? []) : [];
  function decide(row: MarmotExternalTreeInvite, accept: boolean) {
    const foreground = lock.foregroundGuard();
    return query.run(async () => {
      const latest = await marmotChats.pendingExternalTreeInvites();
      const match = latest.find((other) => other.deliveryId === row.deliveryId);
      if (
        !match ||
        !isCurrent() ||
        !navigation.isFocused() ||
        !foreground() ||
        !permitted(match)
      )
        return latest;
      if (accept) {
        if (!sameTreeOffer(row, match)) return latest;
        await marmotChats.acceptExternalTreeInvite(match.deliveryId);
      } else await marmotChats.declineExternalTreeInvite(match.deliveryId);
      return marmotChats.pendingExternalTreeInvites();
    });
  }
  return {
    rows,
    decide,
    busy: query.busy,
    error: query.error,
    refresh: query.refresh,
  };
}

const unverified = (text: string) =>
  isolateText(
    text.replace(/[\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/gu, ""),
  );

export function ExternalTreeInvites({
  requests,
}: {
  requests: ReturnType<typeof useExternalTreeInvites>;
}) {
  const { t, i18n } = useTranslation(namespaces);
  const locale = resolveLanguage(i18n.resolvedLanguage);
  return (
    <>
      {requests.rows.map((row) => (
        <Card key={row.deliveryId} style={{ margin: 12, gap: 8 }}>
          <Ink kind="label">{t("messages:externalTree.title")}</Ink>
          <Ink muted>{t("messages:externalTree.unverified")}</Ink>
          <Ink kind="rowTitle" numberOfLines={2}>
            {row.unverifiedGroupName
              ? unverified(row.unverifiedGroupName)
              : t("messages:externalTree.unknownGroup")}
          </Ink>
          {!!row.unverifiedGroupDescription && (
            <Ink numberOfLines={4}>
              {unverified(row.unverifiedGroupDescription)}
            </Ink>
          )}
          {row.transportSender && (
            <Ink selectable kind="caption">
              {t("messages:externalTree.sender", {
                sender: isolateText(row.transportSender),
              })}
            </Ink>
          )}
          <Ink kind="caption" muted>
            {t("messages:externalTree.size", {
              size: formatBytes(row.blobSize, locale),
              until: formatDateTime(row.availableUntil * 1000, locale),
            })}
          </Ink>
          <Ink kind="label">{t("messages:externalTree.hosts")}</Ink>
          {row.externalHosts.map((host) => (
            <Ink key={host.ascii} kind="caption" selectable>
              {isolateText(host.unicode)}
              {host.unicode !== host.ascii &&
                " (" + isolateText(host.ascii) + ")"}
            </Ink>
          ))}
          <View
            style={{
              flexDirection: "row",
              gap: 8,
              flexWrap: "wrap",
              justifyContent: "flex-end",
            }}
          >
            <Action
              size="sm"
              variant="soft"
              disabled={requests.busy}
              onPress={() => void requests.decide(row, false)}
            >
              {t("messages:externalTree.decline")}
            </Action>
            <Action
              size="sm"
              disabled={requests.busy || !row.externalHosts.length}
              onPress={() => void requests.decide(row, true)}
            >
              {t("messages:externalTree.accept")}
            </Action>
          </View>
        </Card>
      ))}
      {requests.error && (
        <Card>
          <Ink accessibilityRole="alert">
            {t("messages:externalTree.error")}
          </Ink>
          <Action
            variant="soft"
            disabled={requests.busy}
            onPress={requests.refresh}
          >
            {t("common:retry")}
          </Action>
        </Card>
      )}
    </>
  );
}
