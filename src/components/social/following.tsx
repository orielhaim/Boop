import { useIsFocused, usePathname } from "expo-router";
import {
  type ReactNode,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import {
  type FlatList,
  type FlatListProps,
  Keyboard,
  View,
} from "react-native";
import Animated from "react-native-reanimated";
import { StyleSheet } from "react-native-unistyles";
import { useTranslation } from "react-i18next";
import {
  GlassSegmentedControl,
  GlassSegmentedControlItem,
} from "@/components/glassyui/glass-segmented-control";
import { useMinimizeOnScroll } from "@/components/navigation/dock-motion";
import { Ink, Screen, tapFeedback } from "@/components/ui/kit";
import { CompactAction, CompactHeader } from "@/components/ui/messenger-ui";
import { useLocal } from "@/services/local-context";
import {
  type SocialCommand,
  type SocialFeedSource,
  type SocialPost,
  type SocialRevision,
  type SocialTarget,
} from "@/core/social/native";
import { useTheme } from "@/theme";
import {
  SocialDiscoveryHeader,
  SocialDiscoveryPreferences,
} from "./browse-screens";
import { useSocialPersonalizationDwell } from "./use-personalization-dwell";
import { SocialEmptyState } from "./empty-state";
import { useSocialNavigation } from "./navigation";
import { SocialPostRow } from "./post";
import { useSocialSession, useSocialWindow } from "./use-window";

const feeds = [
  { kind: "following" },
  { kind: "discover" },
] as const satisfies readonly SocialFeedSource[];

const feedArtwork = {
  following: "following",
  discover: "discover",
  community: "community",
  bookmarks: "bookmarks",
  private_bookmarks: "privateBookmarks",
  profile: "profile",
  follow_set: "list",
  hashtag: "hashtag",
  relay: "relay",
} as const satisfies Record<SocialFeedSource["kind"], string>;

export default function SocialHome() {
  const [selected, select] =
    useState<(typeof feeds)[number]["kind"]>("discover");
  const [warm, setWarm] = useState(false);
  const [discoveryRefreshKey, setDiscoveryRefreshKey] = useState(0);
  const pathname = usePathname();
  const routeFocused = useIsFocused();
  const focused = routeFocused && pathname === "/social";
  const { t } = useTranslation("social");
  const nav = useSocialNavigation();
  const { identity } = useLocal();
  const { session } = useSocialSession();

  useEffect(() => {
    if (!session) return;
    const task = requestIdleCallback(() => setWarm(true), { timeout: 500 });
    return () => cancelIdleCallback(task);
  }, [session]);

  const change = useCallback(
    (value: string) => {
      const feed = feeds.find(({ kind }) => kind === value);
      if (!feed || feed.kind === selected) return;
      Keyboard.dismiss();
      tapFeedback();
      select(feed.kind);
    },
    [selected],
  );
  const discover = useCallback(() => change("discover"), [change]);
  const refreshDiscoverSuggestions = useCallback(
    () => setDiscoveryRefreshKey((value) => value + 1),
    [],
  );

  return (
    <Screen tab scroll={false}>
      <View
        style={styles.body}
        pointerEvents={focused ? "auto" : "none"}
        accessibilityElementsHidden={!focused}
        importantForAccessibility={focused ? "auto" : "no-hide-descendants"}
      >
        <View style={styles.header}>
          <CompactHeader title={t("title")} wrapActions>
            <CompactAction
              icon="search"
              iconOnly
              label={t("search")}
              onPress={nav.search}
            />
            <CompactAction
              icon="bell"
              iconOnly
              label={t("notifications")}
              onPress={nav.notifications}
            />
            <CompactAction
              icon="bookmark"
              iconOnly
              label={t("bookmarks")}
              onPress={() =>
                nav.openFeed(
                  { kind: "bookmarks", identifier: null },
                  t("bookmarks"),
                )
              }
            />
            <CompactAction
              icon="archive"
              iconOnly
              label={t("library")}
              onPress={nav.library}
            />
            <CompactAction
              icon="person"
              iconOnly
              label={t("myProfile")}
              onPress={() => nav.onProfile(identity.publicKey)}
            />
          </CompactHeader>
          <View style={styles.feedTabs}>
            <GlassSegmentedControl
              style={styles.feedSegments}
              value={selected}
              onValueChange={change}
            >
              {feeds.map(({ kind }) => (
                <GlassSegmentedControlItem key={kind} value={kind}>
                  {t(kind)}
                </GlassSegmentedControlItem>
              ))}
            </GlassSegmentedControl>
            <SocialDiscoveryPreferences
              focused={focused}
              onChange={refreshDiscoverSuggestions}
            />
          </View>
        </View>
        <View style={styles.body}>
          {feeds.map((feed) => {
            const visible = selected === feed.kind;
            const active = visible && focused;
            return (
              <View
                key={feed.kind}
                style={[StyleSheet.absoluteFill, !visible && styles.hidden]}
                pointerEvents={visible ? "auto" : "none"}
                accessibilityElementsHidden={!visible}
                importantForAccessibility={
                  visible ? "auto" : "no-hide-descendants"
                }
              >
                <SocialFeed
                  feed={feed}
                  active={active}
                  keepWarm={feed.kind === "discover" || warm || visible}
                  tab
                  onDiscoverRefresh={
                    feed.kind === "discover"
                      ? refreshDiscoverSuggestions
                      : undefined
                  }
                  onDiscover={feed.kind === "following" ? discover : undefined}
                  header={
                    feed.kind === "discover" && (warm || visible) ? (
                      <SocialDiscoveryHeader
                        active={active}
                        refreshKey={discoveryRefreshKey}
                      />
                    ) : undefined
                  }
                />
              </View>
            );
          })}
        </View>
      </View>
    </Screen>
  );
}

type FeedProps = {
  active: boolean;
  keepWarm?: boolean;
  tab?: boolean;
  header?: ReactNode;
  onDiscover?: () => void;
  onDiscoverRefresh?: () => void;
} & (
  | { feed: SocialFeedSource; thread?: never; reply?: never }
  | { thread: SocialTarget; reply?: string; feed?: never }
);

const anchorConfig = { minIndexForVisible: 0 };
const viewabilityConfig = {
  itemVisiblePercentThreshold: 12,
  minimumViewTime: 80,
};
const noPosts: SocialPost[] = [];
const postKey = ({ id }: SocialPost) => id;
type ScrollRequest = { target: string; revision?: SocialRevision };

export function SocialFeed({
  feed,
  thread,
  reply,
  active,
  keepWarm,
  tab,
  header,
  onDiscover,
  onDiscoverRefresh,
}: FeedProps) {
  const source = useMemo(() => (feed ? { feed } : { thread }), [feed, thread]);
  const { snapshot, command, reportVisible, failed, retry, status } =
    useSocialWindow(source, { active, keepWarm });
  const { session } = useSocialSession();
  const { t } = useTranslation("social");
  const { reduceMotion } = useTheme();
  const nav = useSocialNavigation();
  const onScroll = useMinimizeOnScroll();
  const list = useRef<FlatList<SocialPost>>(null);
  const seen = useRef<string[]>([]);
  const [visible, setVisible] = useState<Set<string>>(new Set());
  const [refreshing, setRefreshing] = useState(false);
  const [commandFailed, setCommandFailed] = useState(false);
  const [scrollRequest, setScrollRequest] = useState<ScrollRequest>();
  const initializedThread = useRef<string | null>(null);
  const revealedReply = useRef<string | undefined>(undefined);
  const autoPage = useRef<string | undefined>(undefined);
  const scrollRetry = useRef<ReturnType<typeof setTimeout> | undefined>(
    undefined,
  );
  const scrollAttempts = useRef(0);
  const info = snapshot?.info;
  const context = info?.thread;
  const focusId = context?.focus_id;
  const ancestorCount = context?.ancestors.length ?? 0;
  const posts = snapshot?.posts ?? noPosts;
  const reportedDiscovery = useRef<
    { generation: string; names: boolean } | undefined
  >(undefined);
  const hasNames =
    feed?.kind === "discover" &&
    posts.some(
      ({ author }) => author.display_name?.trim() || author.name?.trim(),
    );

  useEffect(() => {
    if (feed?.kind !== "discover" || !session || !posts.length) return;
    const reported = reportedDiscovery.current;
    if (
      reported?.generation === session.generation &&
      (reported.names || !hasNames)
    )
      return;
    reportedDiscovery.current = {
      generation: session.generation,
      names: hasNames,
    };
    onDiscoverRefresh?.();
  }, [feed?.kind, hasNames, onDiscoverRefresh, posts.length, session]);

  useSocialPersonalizationDwell(
    thread && focusId ? { kind: "post", eventId: focusId } : null,
    active && Boolean(focusId && visible.has(focusId)),
  );
  useSocialPersonalizationDwell(
    feed?.kind === "hashtag" ? { kind: "topic", topic: feed.hashtag } : null,
    active,
  );
  const replies = useMemo(
    () => new Map(context?.replies.map((item) => [item.post_id, item])),
    [context?.replies],
  );
  const onViewableItemsChanged = useCallback<
    NonNullable<FlatListProps<SocialPost>["onViewableItemsChanged"]>
  >(
    ({ viewableItems }) => {
      const ids = viewableItems.flatMap(({ item, isViewable }) =>
        isViewable ? [item.id] : [],
      );
      if (
        ids.length === seen.current.length &&
        ids.every((id, i) => id === seen.current[i])
      )
        return;
      seen.current = ids;
      reportVisible(ids);
      setVisible(new Set(ids));
    },
    [reportVisible],
  );

  useEffect(() => () => clearTimeout(scrollRetry.current), [active]);

  const execute = useCallback(
    async (value: SocialCommand) => {
      setCommandFailed(false);
      try {
        const result = await command(
          value,
          value.kind === "next" || value.kind === "previous"
            ? seen.current[0]
            : undefined,
        );
        if (result?.target)
          setScrollRequest({
            target: result.target,
            revision: result.revision,
          });
        return result;
      } catch {
        setCommandFailed(true);
      }
    },
    [command],
  );

  useEffect(() => {
    if (
      !active ||
      !reply ||
      !focusId ||
      focusId === reply ||
      revealedReply.current === reply
    )
      return;
    revealedReply.current = reply;
    void execute({ kind: "reveal", target: reply }).then((result) => {
      if (!result?.target) nav.onTarget({ kind: "event", id: reply });
    });
  }, [active, focusId, execute, nav, reply]);

  useEffect(() => {
    if (!active || !snapshot) return;
    const firstFocus =
      !reply && focusId && initializedThread.current !== focusId;
    if (firstFocus) initializedThread.current = focusId;
    const target =
      scrollRequest?.target ??
      (firstFocus && ancestorCount > 2 ? focusId : undefined);
    if (!target) return;
    if (
      scrollRequest?.revision &&
      (snapshot.revision.generation !== scrollRequest.revision.generation ||
        BigInt(snapshot.revision.sequence) <
          BigInt(scrollRequest.revision.sequence))
    )
      return;
    const index = posts.findIndex(({ id }) => id === target);
    if (index < 0) return;
    const frame = requestAnimationFrame(() => {
      scrollAttempts.current = 0;
      list.current?.scrollToIndex({
        index,
        animated: false,
        viewPosition: thread ? 0.24 : 0,
      });
      setScrollRequest(undefined);
    });
    return () => cancelAnimationFrame(frame);
  }, [
    active,
    ancestorCount,
    focusId,
    posts,
    reply,
    scrollRequest,
    snapshot,
    thread,
  ]);

  const handleScrollToIndexFailed = useCallback<
    NonNullable<FlatListProps<SocialPost>["onScrollToIndexFailed"]>
  >(({ index, averageItemLength }) => {
    clearTimeout(scrollRetry.current);
    if (++scrollAttempts.current > 2) return;
    list.current?.scrollToOffset({
      offset: Math.max(0, averageItemLength * index),
      animated: false,
    });
    scrollRetry.current = setTimeout(() => {
      list.current?.scrollToIndex({
        index,
        animated: false,
        viewPosition: 0.1,
      });
    }, 140);
  }, []);
  const refresh = useCallback(async () => {
    if (refreshing) return;
    setRefreshing(true);
    try {
      if (
        info &&
        (info.pending.count > 0 ||
          info.pending.more ||
          info.pending.eligibility_changed)
      ) {
        const applied = await execute({ kind: "jump" });
        if (applied && feed?.kind === "discover") onDiscoverRefresh?.();
      }
      await execute({ kind: "refresh" });
    } finally {
      setRefreshing(false);
    }
  }, [execute, feed?.kind, info, onDiscoverRefresh, refreshing]);
  const applyPending = useCallback(async () => {
    const applied = await execute({ kind: "jump" });
    if (applied && feed?.kind === "discover") onDiscoverRefresh?.();
  }, [execute, feed?.kind, onDiscoverRefresh]);
  const next = useCallback(() => {
    if (!active || !info?.next_cached || !posts.length) return;
    const tail = posts[posts.length - 1]?.id;
    if (autoPage.current === tail) return;
    autoPage.current = tail;
    void execute({ kind: "next" });
  }, [active, execute, info?.next_cached, posts]);
  const postTarget = useCallback(
    (target: SocialTarget) => {
      if (focusId && target.kind === "event" && target.id === focusId) return;
      nav.onTarget(target);
    },
    [focusId, nav],
  );

  const renderPost = useCallback<
    NonNullable<FlatListProps<SocialPost>["renderItem"]>
  >(
    ({ item }) => {
      const nested = replies.get(item.id);
      return (
        <View
          style={
            nested && !nested.detached
              ? { marginStart: Math.min(nested.depth, 4) * 12 }
              : undefined
          }
        >
          <SocialPostRow
            post={item}
            focused={focusId === item.id}
            visible={active && visible.has(item.id)}
            onTarget={postTarget}
            onProfile={nav.onProfile}
            onHashtag={nav.onHashtag}
            openLink={nav.openLink}
            allowHideRecommendation={feed?.kind === "discover"}
          />
        </View>
      );
    },
    [active, feed?.kind, focusId, nav, postTarget, replies, visible],
  );

  const sync = info?.sync;
  const showPending = Boolean(
    info &&
    (info.pending.count ||
      info.pending.more ||
      info.pending.eligibility_changed),
  );
  const pendingText = info?.pending.count
    ? t(thread ? "newReplies" : "newPosts", {
        count: info.pending.count,
        more: info.pending.more ? "+" : "",
      })
    : t("reviewUpdates");
  const emptyScene = feed ? feedArtwork[feed.kind] : "thread";
  const noReplies = Boolean(
    focusId &&
    context &&
    !context.replies.length &&
    !context.limited &&
    !info?.pending.count &&
    !info?.pending.more &&
    sync !== "syncing" &&
    posts.some((post) => post.id === focusId && post.visibility === "visible"),
  );
  const statusText = sync === "offline" ? t("offline") : undefined;
  const canLookOlder =
    posts.length > 0 &&
    (info?.next_cached ||
      sync === "current" ||
      sync === "partial" ||
      sync === "syncing");

  return (
    <View style={styles.body}>
      <Animated.FlatList
        ref={list}
        data={posts}
        keyExtractor={postKey}
        renderItem={renderPost}
        maintainVisibleContentPosition={anchorConfig}
        onScroll={tab && active && !reduceMotion ? onScroll : undefined}
        scrollEventThrottle={16}
        viewabilityConfig={viewabilityConfig}
        onViewableItemsChanged={onViewableItemsChanged}
        onScrollToIndexFailed={handleScrollToIndexFailed}
        contentContainerStyle={styles.list}
        initialNumToRender={7}
        maxToRenderPerBatch={6}
        windowSize={7}
        ListHeaderComponent={
          <>
            {header}
            {statusText ? (
              <Ink kind="caption" muted style={styles.notice}>
                {statusText}
              </Ink>
            ) : null}
            {context?.incomplete && context.focus_id ? (
              <Ink kind="caption" muted style={styles.notice}>
                {t("missingAncestry")}
              </Ink>
            ) : null}
            {context?.focus_id &&
              context.root_id !== context.focus_id &&
              !reply && (
                <CompactAction
                  icon="chat"
                  label={t("viewConversation")}
                  onPress={() =>
                    nav.onTarget(context.root, context.focus_id ?? undefined)
                  }
                  style={styles.page}
                />
              )}
            {info?.previous_cached ? (
              <CompactAction
                icon="collapse"
                label={t(thread ? "previous" : "previousFeedPage")}
                onPress={() => {
                  void execute({ kind: "previous" });
                }}
                style={styles.page}
              />
            ) : null}
          </>
        }
        ListEmptyComponent={
          failed || status === "failed" ? (
            <SocialEmptyState scene="unavailable">
              <CompactAction
                icon="refresh"
                label={t("retry")}
                onPress={retry}
              />
            </SocialEmptyState>
          ) : snapshot && (sync !== "syncing" || onDiscover) ? (
            <SocialEmptyState scene={emptyScene}>
              {onDiscover ? (
                <CompactAction
                  icon="search"
                  label={t("discover")}
                  onPress={onDiscover}
                />
              ) : null}
            </SocialEmptyState>
          ) : undefined
        }
        ListFooterComponent={
          <>
            {noReplies ? <SocialEmptyState scene="replies" /> : null}
            {commandFailed ? (
              <Ink kind="caption" muted style={styles.notice}>
                {t("commandUnavailable")}
              </Ink>
            ) : null}
            {canLookOlder ? (
              <CompactAction
                icon="expand"
                label={t("loadMore")}
                disabled={sync === "syncing" && !info?.next_cached}
                onPress={() => {
                  void execute({ kind: "next" });
                }}
                style={styles.page}
              />
            ) : null}
          </>
        }
        onRefresh={snapshot ? () => void refresh() : undefined}
        refreshing={refreshing}
        onEndReached={next}
        onEndReachedThreshold={0.7}
      />
      {active && showPending ? (
        <View pointerEvents="box-none" style={styles.pending}>
          <CompactAction
            icon="collapse"
            prominent
            label={pendingText}
            onPress={() => {
              void applyPending();
            }}
          />
        </View>
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create(({ space }) => ({
  header: {
    paddingHorizontal: space.lg,
    paddingBottom: space.sm,
    gap: space.sm,
  },
  feedTabs: { flexDirection: "row", alignItems: "center", gap: space.sm },
  feedSegments: { flex: 1 },
  body: { flex: 1 },
  hidden: { opacity: 0 },
  list: { paddingBottom: space.xl, flexGrow: 1 },
  notice: { paddingHorizontal: space.lg, paddingVertical: space.sm },
  page: { alignSelf: "center", marginVertical: space.sm },
  pending: {
    position: "absolute",
    top: space.sm,
    start: 0,
    end: 0,
    alignItems: "center",
  },
}));
