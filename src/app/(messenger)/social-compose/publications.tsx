import { useIsFocused, router } from "expo-router";
import { LegendList } from "@legendapp/list/react-native";
import { useCallback, useEffect, useRef, useState } from "react";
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
import { createPublicationRefresh } from "@/core/social/publications-refresh";
import { useSocialSession } from "@/components/social/use-window";
import { useLocal } from "@/services/local-context";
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
  const state = useSocialSession();
  return (
    <Publications key={state.session?.generation ?? state.status} {...state} />
  );
}

function Publications({
  session,
  status,
}: ReturnType<typeof useSocialSession>) {
  const { social } = useLocal();
  const { t } = useTranslation("social");
  const { colors } = useTheme();
  const dialog = useDialog();
  const focused = useIsFocused();
  const [publications, setPublications] = useState<SocialPublication[]>([]);
  const [loading, setLoading] = useState(status !== "failed");
  const [failed, setFailed] = useState(status === "failed");
  const [working, setWorking] = useState<string>();
  const refreshRef = useRef<
    ReturnType<typeof createPublicationRefresh> | undefined
  >(undefined);
  const mutationRef = useRef<AbortController | undefined>(undefined);

  useEffect(() => {
    if (!focused || !session || status !== "active") return;
    const refresh = createPublicationRefresh({
      read: (signal) => socialAction(session, { kind: "publications" }, signal),
      publish: setPublications,
      loading: setLoading,
      failure: setFailed,
    });
    refreshRef.current = refresh;
    void refresh.start();
    return () => {
      refresh.stop();
      if (refreshRef.current === refresh) refreshRef.current = undefined;
      mutationRef.current?.abort();
    };
  }, [focused, session, status]);

  const refresh = useCallback(() => {
    if (!focused || mutationRef.current) return;
    if (status === "failed") void social.sync();
    else void refreshRef.current?.refresh();
  }, [focused, social, status]);

  const update = useCallback(
    async (
      item: SocialPublication,
      kind: "retry_publication" | "cancel_publication",
    ) => {
      if (
        !focused ||
        !session ||
        status !== "active" ||
        mutationRef.current ||
        !refreshRef.current
      )
        return;
      const controller = new AbortController();
      mutationRef.current = controller;
      const refresh = refreshRef.current;
      refresh.pause();
      setWorking(item.token);
      setFailed(false);
      let succeeded = false;
      try {
        await socialAction(
          session,
          { kind, token: item.token },
          controller.signal,
        );
        succeeded = true;
      } catch {
        if (!controller.signal.aborted) setFailed(true);
      } finally {
        if (mutationRef.current === controller) {
          mutationRef.current = undefined;
          setWorking(undefined);
          if (!controller.signal.aborted) void refresh.resume(succeeded);
        }
      }
    },
    [focused, session, status],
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
              disabled={working !== undefined}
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
              disabled={working !== undefined}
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
              disabled={loading || working !== undefined}
              onPress={refresh}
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
        onRefresh={refresh}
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
              <Action variant="soft" onPress={refresh}>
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
