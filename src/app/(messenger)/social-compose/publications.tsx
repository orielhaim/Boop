import { useIsFocused, router } from "expo-router";
import { LegendList } from "@legendapp/list/react-native";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Pressable, View } from "react-native";
import { StyleSheet } from "react-native-unistyles";
import { useTranslation } from "react-i18next";
import {
  Action,
  Card,
  Empty,
  Icon,
  IconButton,
  tapFeedback,
  Ink,
  Screen,
} from "@/components/ui/kit";
import { publicationPostTarget } from "@/core/social/compose";
import { isolateText } from "@/i18n/format";
import { useSocialNavigation } from "@/components/social/navigation";
import { LoadingSkeleton } from "@/components/ui/loading-skeleton";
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
    const url = new URL(value);
    return url.host + (url.pathname === "/" ? "" : url.pathname);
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
  const { t, i18n } = useTranslation("social");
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

  const navigation = useSocialNavigation();
  const formatter = useMemo(
    () =>
      new Intl.DateTimeFormat(i18n.resolvedLanguage, {
        dateStyle: "medium",
        timeStyle: "short",
      }),
    [i18n.resolvedLanguage],
  );
  const [expandedToken, setExpandedToken] = useState<string>();
  const renderPublication = useCallback(
    ({ item }: { item: SocialPublication }) => {
      const destinations = item.relays.filter((relay) => !relay.sender_copy);
      const acknowledged = destinations.filter(
        (relay) => relay.state === "acknowledged",
      ).length;
      const expanded = expandedToken === item.token;
      const target = publicationPostTarget(item);
      const danger = item.state === "rejected";
      const uncertain = mayRetry(item.state);
      const complete = acknowledged > 0 && acknowledged === item.relays.length;
      const color = danger
        ? colors.danger
        : uncertain
          ? colors.warning
          : complete
            ? colors.positive
            : colors.accent;
      const state = t(`composer.state.${item.state}`);
      const hasDetails = Boolean(item.event_id || item.relays.length);
      const canRetry = !item.cancelled && mayRetry(item.state);
      const canCancel = !item.cancelled && mayCancel(item.state);
      const count = destinations.length
        ? t("composer.acceptances", {
            received: acknowledged,
            total: destinations.length,
          })
        : undefined;
      return (
        <Card style={styles.publicationCard}>
          <Pressable
            accessibilityRole="button"
            accessibilityState={{ expanded, disabled: !hasDetails }}
            disabled={!hasDetails}
            style={({ pressed }) => [styles.summary, pressed && styles.pressed]}
            onPress={() => {
              tapFeedback();
              setExpandedToken((current) =>
                current === item.token ? undefined : item.token,
              );
            }}
          >
            <View style={styles.statusIcon}>
              <Icon
                name={
                  item.private_post_id
                    ? "timedLock"
                    : danger
                      ? "warning"
                      : complete
                        ? "checkCircle"
                        : uncertain
                          ? "time"
                          : item.cancelled
                            ? "close"
                            : "connection"
                }
                color={color}
                weight="duotone"
                size={24}
              />
            </View>
            <View style={styles.copy}>
              <Ink kind="label">{state}</Ink>
              <Ink kind="caption" muted>
                {formatter.format(item.created_at * 1000)}
              </Ink>
              {count ? (
                <Ink kind="caption" style={{ color }}>
                  {count}
                </Ink>
              ) : null}
            </View>
            {hasDetails ? (
              <Icon
                name={expanded ? "collapse" : "expand"}
                color={colors.muted}
                size={18}
              />
            ) : null}
          </Pressable>
          {item.state === "possibly_published" ? (
            <Ink kind="caption" style={styles.uncertain}>
              {t("composer.uncertainHelp")}
            </Ink>
          ) : null}
          {expanded ? (
            <View style={styles.relayList}>
              {item.relays.map((relay) => (
                <View
                  style={styles.relay}
                  key={relay.url + String(relay.sender_copy)}
                >
                  <View
                    style={[
                      styles.dot,
                      {
                        backgroundColor:
                          relay.state === "acknowledged"
                            ? colors.positive
                            : relay.state === "rejected"
                              ? colors.danger
                              : colors.muted,
                      },
                    ]}
                  />
                  <Ink kind="caption" selectable style={styles.host}>
                    {item.private_post_id
                      ? t(
                          relay.sender_copy
                            ? "composer.copyDestination"
                            : "composer.recipientDestination",
                        ) + " · "
                      : null}
                    {isolateText(hostLabel(relay.url))}
                  </Ink>
                  <Ink kind="caption" muted style={styles.status}>
                    {t(`composer.relay.${relay.state}`)}
                  </Ink>
                </View>
              ))}
              {item.event_id ? (
                <View style={styles.event}>
                  <Ink kind="label">{t("composer.event")}</Ink>
                  <Ink kind="caption" muted selectable style={styles.hash}>
                    {item.event_id}
                  </Ink>
                </View>
              ) : null}
            </View>
          ) : null}
          {target || canRetry || canCancel ? (
            <View style={styles.actions}>
              {target ? (
                <Pressable
                  accessibilityRole="button"
                  onPress={() => {
                    tapFeedback();
                    navigation.onTarget(target);
                  }}
                  style={({ pressed }) => [
                    styles.open,
                    pressed && styles.pressed,
                  ]}
                >
                  <Icon name="chat" size={17} color={colors.accent} />
                  <Ink kind="label" style={{ color: colors.accent }}>
                    {t("post.openPost")}
                  </Ink>
                </Pressable>
              ) : null}
              {canRetry ? (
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
              {canCancel ? (
                <Action
                  variant="soft"
                  disabled={working !== undefined}
                  onPress={() => void confirmCancel(item)}
                >
                  {t("composer.cancelPublication")}
                </Action>
              ) : null}
            </View>
          ) : null}
        </Card>
      );
    },
    [
      colors,
      confirmCancel,
      expandedToken,
      formatter,
      navigation,
      t,
      update,
      working,
    ],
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
        estimatedItemSize={153}
        refreshing={loading && publications.length > 0}
        onRefresh={refresh}
        ListHeaderComponent={
          <View style={styles.intro}>
            <Ink kind="caption" muted>
              {t("composer.publicationHelp")}
            </Ink>
            <Ink kind="caption" muted>
              {t("composer.stateHelp")}
            </Ink>
          </View>
        }
        ListEmptyComponent={
          loading ? (
            <LoadingSkeleton label={t("composer.loading")} layout="posts" />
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
  page: { paddingHorizontal: space.lg, paddingBottom: space.xl },
  intro: {
    paddingVertical: space.md,
    paddingHorizontal: space.xs,
    gap: space.xs,
  },
  publicationCard: { marginBottom: space.md },
  summary: {
    flexDirection: "row",
    alignItems: "center",
    gap: space.md,
    padding: space.lg,
    minHeight: 64,
  },
  pressed: { backgroundColor: colors.pressed },
  statusIcon: {
    width: 42,
    height: 42,
    borderRadius: 21,
    backgroundColor: colors.recessed,
    alignItems: "center",
    justifyContent: "center",
  },
  copy: { flex: 1, gap: 2 },
  relayList: {
    marginHorizontal: space.lg,
    paddingVertical: space.sm,
    borderTopWidth: StyleSheet.hairlineWidth,
    borderTopColor: colors.line,
    gap: space.xs,
  },
  relay: {
    flexDirection: "row",
    gap: space.sm,
    alignItems: "center",
    minHeight: 30,
  },
  dot: { width: 6, height: 6, borderRadius: 3 },
  host: { flex: 1 },
  status: { maxWidth: "48%", textAlign: "auto" },
  event: { gap: space.xs, paddingVertical: space.sm },
  hash: { writingDirection: "ltr" },
  uncertain: {
    paddingHorizontal: space.lg,
    paddingBottom: space.md,
    color: colors.warning,
  },
  actions: {
    marginHorizontal: space.md,
    borderTopWidth: StyleSheet.hairlineWidth,
    borderTopColor: colors.line,
    paddingVertical: space.xs,
    flexDirection: "row",
    alignItems: "center",
    gap: space.sm,
    flexWrap: "wrap",
  },
  open: {
    minHeight: 44,
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "center",
    gap: space.sm,
    flexGrow: 1,
    paddingHorizontal: space.sm,
    borderRadius: 16,
  },
}));
