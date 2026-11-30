import { useIsFocused, router } from "expo-router";
import { LegendList } from "@legendapp/list/react-native";
import { useCallback, useEffect, useState } from "react";
import { View } from "react-native";
import { StyleSheet } from "react-native-unistyles";
import { useTranslation } from "react-i18next";
import {
  Action,
  Card,
  Empty,
  IconButton,
  Ink,
  Screen,
} from "@/components/ui/kit";
import { useDialog } from "@/components/ui/dialog";
import { ScreenHeader } from "@/components/navigation/screen-header";
import { SocialEmptyState } from "@/components/social/empty-state";
import { socialAction, type SocialPublication } from "@/core/social/mutations";
import { useSocialSession } from "@/components/social/use-window";
import { space, useTheme } from "@/theme";

function mayRetry(state: SocialPublication["state"]) {
  return state === "retry_pending" || state === "possibly_published";
}

function mayCancel(state: SocialPublication["state"]) {
  return (
    state === "queued" ||
    state === "signing" ||
    state === "publishing" ||
    state === "retry_pending"
  );
}

function hostLabel(value: string) {
  try {
    return new URL(value).host;
  } catch {
    return value;
  }
}

const publicationKey = (item: SocialPublication) => item.token;
const publicationItemType = () => "publication";

export default function SocialPublicationsRoute() {
  const { session, status } = useSocialSession();
  const { t } = useTranslation("social");
  const { colors } = useTheme();
  const dialog = useDialog();
  const focused = useIsFocused();
  const [publications, setPublications] = useState<SocialPublication[]>([]);
  const [loading, setLoading] = useState(true);
  const [failed, setFailed] = useState(false);
  const [working, setWorking] = useState<string>();

  const refresh = useCallback(
    async ({ quiet = false }: { quiet?: boolean } = {}) => {
      if (!session || status !== "active") {
        setPublications([]);
        setLoading(status !== "failed");
        setFailed(status === "failed");
        return;
      }
      if (!quiet) setLoading(true);
      setFailed(false);
      try {
        setPublications(await socialAction(session, { kind: "publications" }));
      } catch {
        setFailed(true);
      } finally {
        if (!quiet) setLoading(false);
      }
    },
    [session, status],
  );

  useEffect(() => {
    if (!focused) return;
    const start = setTimeout(() => void refresh(), 0);
    const timer = setInterval(() => void refresh({ quiet: true }), 5000);
    return () => {
      clearTimeout(start);
      clearInterval(timer);
    };
  }, [focused, refresh]);

  const update = useCallback(
    async (
      item: SocialPublication,
      kind: "retry_publication" | "cancel_publication",
    ) => {
      if (!session || working) return;
      setWorking(item.token);
      setFailed(false);
      try {
        await socialAction(session, { kind, token: item.token });
        setPublications(await socialAction(session, { kind: "publications" }));
      } catch {
        setFailed(true);
      } finally {
        setWorking(undefined);
      }
    },
    [session, working],
  );

  const confirmCancel = useCallback(
    async (item: SocialPublication) => {
      await dialog.show({
        title: t("composer.cancelConfirmTitle"),
        message: t("composer.cancelConfirmDetail"),
        actions: [
          { label: t("composer.keep"), tone: "cancel" },
          {
            label: t("composer.cancelPublication"),
            tone: "danger",
            onSelect: () => update(item, "cancel_publication"),
          },
        ],
      });
    },
    [dialog, t, update],
  );

  const renderPublication = useCallback(
    ({ item }: { item: SocialPublication }) => (
      <Card style={styles.publicationCard}>
        <View style={styles.statusRow}>
          <View
            style={[
              styles.statusDot,
              {
                backgroundColor:
                  item.state === "rejected"
                    ? colors.danger
                    : item.state === "replicated" ||
                        item.state === "acknowledged"
                      ? colors.positive
                      : colors.accent,
              },
            ]}
          />
          <Ink kind="label" style={styles.stateText}>
            {t(`composer.state.${item.state}`)}
          </Ink>
        </View>
        {item.event_id ? (
          <Ink kind="caption" muted numberOfLines={1}>
            {t("composer.event")}: {item.event_id}
          </Ink>
        ) : null}
        {item.state === "possibly_published" ? (
          <Ink kind="caption" style={{ color: colors.warning }}>
            {t("composer.uncertainHelp")}
          </Ink>
        ) : null}
        <Ink kind="caption" muted>
          {t("composer.stateHelp")}
        </Ink>
        {item.relays.length ? (
          <View style={styles.relayList}>
            {item.relays.slice(0, 4).map((relay) => (
              <Ink key={relay.url} kind="caption" muted numberOfLines={1}>
                {hostLabel(relay.url)} · {t(`composer.relay.${relay.state}`)}
              </Ink>
            ))}
            {item.relays.length > 4 ? (
              <Ink kind="caption" muted>
                {t("composer.moreRelays", {
                  count: item.relays.length - 4,
                })}
              </Ink>
            ) : null}
          </View>
        ) : null}
        <View style={styles.actions}>
          {mayRetry(item.state) ? (
            <Action
              variant="soft"
              disabled={working === item.token}
              onPress={() => void update(item, "retry_publication")}
            >
              {working === item.token
                ? t("composer.working")
                : t("composer.retry")}
            </Action>
          ) : null}
          {mayCancel(item.state) ? (
            <Action
              variant="soft"
              disabled={working === item.token}
              onPress={() => void confirmCancel(item)}
            >
              {t("composer.cancelPublication")}
            </Action>
          ) : null}
        </View>
      </Card>
    ),
    [colors, confirmCancel, t, update, working],
  );

  return (
    <Screen
      scroll={false}
      topInset
      navigationHeader={
        <ScreenHeader
          title={t("composer.publications")}
          action={
            <IconButton
              icon="refresh"
              label={t("composer.refresh")}
              disabled={loading}
              onPress={() => void refresh()}
            />
          }
        />
      }
    >
      <LegendList
        data={publications}
        dataKey={session?.generation ?? "inactive"}
        keyExtractor={publicationKey}
        getItemType={publicationItemType}
        recycleItems
        contentContainerStyle={styles.page}
        refreshing={loading}
        onRefresh={() => void refresh()}
        ListHeaderComponent={
          <Ink kind="caption" muted>
            {t("composer.publicationHelp")}
          </Ink>
        }
        ListEmptyComponent={
          loading ? (
            <Card>
              <Ink muted>{t("composer.loading")}</Ink>
            </Card>
          ) : failed ? (
            <Empty
              icon="warning"
              title={t("composer.loadFailed")}
              detail={t("composer.retryLoad")}
            >
              <Action variant="soft" onPress={() => void refresh()}>
                {t("composer.refresh")}
              </Action>
            </Empty>
          ) : (
            <SocialEmptyState scene="publications">
              <Action onPress={() => router.push("/social-compose")}>
                {t("composer.title")}
              </Action>
            </SocialEmptyState>
          )
        }
        renderItem={renderPublication}
        extraData={renderPublication}
        ListFooterComponent={
          failed && !loading && publications.length > 0 ? (
            <Ink accessibilityRole="alert" style={{ color: colors.danger }}>
              {t("composer.actionFailed")}
            </Ink>
          ) : undefined
        }
      />
    </Screen>
  );
}

const styles = StyleSheet.create(({ colors }) => ({
  page: { padding: space.lg, gap: space.md },
  publicationCard: { gap: space.sm },
  statusRow: { flexDirection: "row", alignItems: "center", gap: space.sm },
  statusDot: { width: 9, height: 9, borderRadius: 5 },
  stateText: { flex: 1 },
  relayList: {
    borderTopWidth: 1,
    borderTopColor: colors.line,
    paddingTop: space.sm,
    gap: 3,
  },
  actions: { flexDirection: "row", gap: space.sm, flexWrap: "wrap" },
}));
