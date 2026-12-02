import { AnimatedLegendList } from "@legendapp/list/reanimated";
import type {
  LegendListRef,
  LegendListRenderItemProps,
} from "@legendapp/list/react-native";
import { router, useIsFocused, usePathname } from "expo-router";
import {
  type ReactNode,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import {
  Keyboard,
  Platform,
  Pressable,
  useWindowDimensions,
  View,
} from "react-native";
import {
  useAnimatedScrollHandler,
  useComposedEventHandler,
  useSharedValue,
} from "react-native-reanimated";
import { scheduleOnRN } from "react-native-worklets";
import { StyleSheet } from "react-native-unistyles";
import { useTranslation } from "react-i18next";
import {
  GlassSegmentedControl,
  GlassSegmentedControlItem,
} from "@/components/glassyui/glass-segmented-control";
import { useMinimizeOnScroll } from "@/components/navigation/dock-motion";
import { Avatar, Icon, Ink, Screen, tapFeedback } from "@/components/ui/kit";
import { LoadingSkeleton } from "@/components/ui/loading-skeleton";
import { useTabBarClearance } from "@/components/ui/tab-bar-insets";
import { CompactAction, CompactHeader } from "@/components/ui/messenger-ui";
import { useLocal } from "@/services/local-context";
import {
  type SocialCommand,
  type SocialFeedSource,
  type SocialPost,
  type SocialRevision,
  type SocialTarget,
} from "@/core/social/native";
import { threadDisplayOrder } from "@/core/social/projection";
import { space, useTheme } from "@/theme";
import { SocialDiscoveryHeader } from "./browse-screens";
import { useSocialPersonalizationDwell } from "./use-personalization-dwell";
import { SocialEmptyState } from "./empty-state";
import { useSocialNavigation } from "./navigation";
import { targetForPost } from "./interactions";
import {
  SocialListPost,
  SocialListPostScope,
  postItemType,
  postViewability,
} from "./list-post";
import {
  useSocialRelays,
  useSocialSession,
  useSocialWindow,
} from "./use-window";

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
              mode={Platform.OS === "android" ? "translucent" : undefined}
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
                        refreshKey={discoveryRefreshKey}
                        active={active}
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
  onAnimatedScroll?: ReturnType<typeof useAnimatedScrollHandler>;
  onDiscover?: () => void;
  onDiscoverRefresh?: () => void;
} & (
  | { feed: SocialFeedSource; thread?: never; reply?: never }
  | { thread: SocialTarget; reply?: string; feed?: never }
);

type FeedRow =
  | { kind: "header"; content: ReactNode }
  | {
      kind: "post";
      post: SocialPost;
      depth: number;
      focused: boolean;
      showReplyReference: boolean;
      startsReplies: boolean;
    };
const noPosts: SocialPost[] = [];
const noRows: FeedRow[] = [];
const rowKey = (item: FeedRow) =>
  item.kind === "header" ? "header" : item.post.id;
const rowType = (item: FeedRow) =>
  item.kind === "header"
    ? "header"
    : item.focused
      ? "detail"
      : postItemType(item.post);
const sameRow = (previous: FeedRow, item: FeedRow) =>
  previous === item ||
  (previous.kind === "post" &&
    item.kind === "post" &&
    previous.post === item.post &&
    previous.depth === item.depth &&
    previous.focused === item.focused &&
    previous.showReplyReference === item.showReplyReference &&
    previous.startsReplies === item.startsReplies);
const anchorConfig = {
  data: true,
  size: true,
  shouldRestorePosition: (item: FeedRow) => item.kind === "post",
};
type ScrollRequest = { target: string; revision: SocialRevision };
const pendingButtonDelay = 10_000;

function renderFeedRow({ item }: LegendListRenderItemProps<FeedRow>) {
  if (item.kind === "header") return <View>{item.content}</View>;
  return (
    <View>
      {item.startsReplies ? <RepliesHeading /> : null}
      <View
        style={
          item.depth
            ? [styles.replyBranch, { marginStart: item.depth * 12 }]
            : undefined
        }
      >
        <SocialListPost
          post={item.post}
          itemKey={item.post.id}
          focused={item.focused}
          showReplyReference={item.showReplyReference}
        />
      </View>
    </View>
  );
}

function RepliesHeading() {
  const { t } = useTranslation("social");
  return (
    <Ink
      kind="section"
      accessibilityRole="header"
      style={styles.repliesHeading}
    >
      {t("post.replies")}
    </Ink>
  );
}

function ThreadReplyBar({
  post,
  account,
  active,
}: {
  post: SocialPost;
  account: string;
  active: boolean;
}) {
  const { t } = useTranslation("social");
  const { initialProfile } = useLocal();
  const { compose } = useSocialNavigation();
  return (
    <View style={styles.replyBar}>
      <Pressable
        accessibilityRole="button"
        disabled={!active}
        onPress={() => compose("reply", targetForPost(post))}
        style={({ pressed }) => [
          styles.replyButton,
          pressed && styles.replyPressed,
        ]}
      >
        <Avatar
          name={initialProfile.name || account}
          publicKey={account}
          autoLoad={false}
          size="sm"
        />
        <Ink muted style={styles.replyLabel}>
          {t("media.writeReply")}
        </Ink>
        <Icon name="reply" size={20} />
      </Pressable>
    </View>
  );
}

export function SocialFeed({
  feed,
  thread,
  reply,
  active,
  keepWarm,
  tab,
  header,
  onAnimatedScroll,
  onDiscover,
  onDiscoverRefresh,
}: FeedProps) {
  const source = useMemo(() => (feed ? { feed } : { thread }), [feed, thread]);
  const {
    snapshot,
    settledSync,
    command,
    reportVisible,
    failed,
    retry,
    status,
  } = useSocialWindow(source, { active, keepWarm });
  const { session } = useSocialSession();
  const relays = useSocialRelays();
  const hasReadRelay = relays.some(
    ({ url, read }) => read && (feed?.kind !== "relay" || feed.url === url),
  );
  const { t } = useTranslation("social");
  const { reduceMotion } = useTheme();
  const nav = useSocialNavigation();
  const dockScroll = useMinimizeOnScroll();
  const dockClearance = useTabBarClearance();
  const list = useRef<LegendListRef>(null);
  const { height: viewportHeight } = useWindowDimensions();
  const drawDistance = Math.max(600, Math.min(1500, viewportHeight * 1.4));
  const [pendingButtonReady, setPendingButtonReady] = useState(false);
  const pendingTimer = useRef<ReturnType<typeof setTimeout>>(undefined);
  const timingEnabled = useRef(false);
  const leftTop = useSharedValue(false);
  const beganScrolling = useSharedValue(false);
  const delayedPending = Boolean(feed && active && session);
  const resetPendingButton = useCallback(() => {
    clearTimeout(pendingTimer.current);
    pendingTimer.current = undefined;
    setPendingButtonReady(false);
  }, []);
  const startPendingTimer = useCallback(() => {
    if (!timingEnabled.current || pendingTimer.current !== undefined) return;
    pendingTimer.current = setTimeout(
      () => setPendingButtonReady(true),
      pendingButtonDelay,
    );
  }, []);
  useLayoutEffect(() => {
    timingEnabled.current = delayedPending;
    return () => {
      timingEnabled.current = false;
      resetPendingButton();
      leftTop.set(false);
      beganScrolling.set(false);
    };
  }, [beganScrolling, delayedPending, leftTop, resetPendingButton, session]);
  const pendingScroll = useAnimatedScrollHandler({
    onBeginDrag({ contentOffset }) {
      beganScrolling.set(true);
      if (contentOffset.y > space.sm) {
        leftTop.set(true);
        scheduleOnRN(startPendingTimer);
      }
    },
    onScroll({ contentOffset }) {
      const away = contentOffset.y > space.sm;
      if (away === leftTop.get()) return;
      leftTop.set(away);
      if (away && beganScrolling.get()) scheduleOnRN(startPendingTimer);
      else if (!away) {
        beganScrolling.set(false);
        scheduleOnRN(resetPendingButton);
      }
    },
  });
  const firstVisiblePost = useRef<string>(undefined);
  const onFirstVisibleItemChanged = useCallback(
    ({ item }: { item: FeedRow }) => {
      firstVisiblePost.current =
        item.kind === "post" ? item.post.id : undefined;
    },
    [],
  );
  const [refreshing, setRefreshing] = useState(false);
  const [commandFailed, setCommandFailed] = useState(false);
  const [scrollRequest, setScrollRequest] = useState<ScrollRequest>();
  const handledScroll = useRef<ScrollRequest>(undefined);
  const initializedThread = useRef<string | null>(null);
  const interruptedThread = useRef<string | null>(null);
  const initialScroll = useRef<{ key: string }>(undefined);
  const revealedReply = useRef<string | undefined>(undefined);
  const info = snapshot?.info;
  const context = info?.thread;
  const focusId = context?.focus_id;
  const threadScrollKey = focusId
    ? `${snapshot?.revision.generation}:${focusId}`
    : null;
  const hasAncestors = Boolean(context?.ancestors.length);
  const posts = snapshot?.posts ?? noPosts;
  const selectedPost = focusId
    ? posts.find(({ id }) => id === focusId)
    : undefined;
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
    feed?.kind === "hashtag" ? { kind: "topic", topic: feed.hashtag } : null,
    active,
  );
  const postRows = useMemo(() => {
    const ordered = context ? threadDisplayOrder(posts, context) : posts;
    const replies = new Map(
      context?.replies.map((item) => [item.post_id, item]),
    );
    const identifiers = context
      ? new Set(
          posts.flatMap(({ id, coordinate }) =>
            coordinate ? [id, coordinate] : [id],
          ),
        )
      : undefined;
    const firstReply = ordered.find(({ id }) => replies.has(id))?.id;
    return ordered.map((post): FeedRow => {
      const reply = replies.get(post.id);
      const parent = post.reply_to;
      const parentShown =
        parent &&
        parent.kind !== "external" &&
        identifiers?.has(
          parent.kind === "event" ? parent.id : parent.coordinate,
        );
      return {
        kind: "post",
        post,
        depth:
          reply && !reply.detached
            ? Math.min(Math.max(reply.depth - 1, 0), 3)
            : 0,
        focused: focusId === post.id,
        showReplyReference: !parentShown || Boolean(reply?.detached),
        startsReplies: post.id === firstReply && post.id !== focusId,
      };
    });
  }, [context, focusId, posts]);

  const execute = useCallback(
    async (value: SocialCommand, reportFailure = true) => {
      if (reportFailure) setCommandFailed(false);
      try {
        const result = await command(
          value,
          value.kind === "next" || value.kind === "previous"
            ? firstVisiblePost.current
            : undefined,
        );
        if (result?.target)
          setScrollRequest({
            target: result.target,
            revision: result.revision,
          });
        return result;
      } catch {
        if (reportFailure) setCommandFailed(true);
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
    let watching = true;
    revealedReply.current = reply;
    void execute({ kind: "reveal", target: reply }).then((result) => {
      if (watching && !result?.target)
        nav.onTarget({ kind: "event", id: reply });
    });
    return () => {
      watching = false;
    };
  }, [active, focusId, execute, nav, reply]);

  useLayoutEffect(() => {
    if (!active || !snapshot || !list.current) return;
    const firstFocus =
      !reply &&
      threadScrollKey &&
      hasAncestors &&
      initializedThread.current !== threadScrollKey &&
      interruptedThread.current !== threadScrollKey &&
      initialScroll.current?.key !== threadScrollKey;
    const request =
      scrollRequest?.revision.generation === snapshot.revision.generation
        ? scrollRequest
        : undefined;
    if (request && handledScroll.current === request) return;
    const target = request?.target ?? (firstFocus ? focusId : undefined);
    if (!target) return;
    if (
      request &&
      BigInt(snapshot.revision.sequence) < BigInt(request.revision.sequence)
    )
      return;
    if (!posts.some(({ id }) => id === target)) return;
    const attempt =
      firstFocus && !request ? { key: threadScrollKey } : undefined;
    initialScroll.current = attempt;
    handledScroll.current = request;
    const scroller = list.current;
    const position = scroller.scrollToKey({
      key: target,
      animated: false,
      viewPosition: 0,
      viewOffset: 0,
    });
    if (request)
      void position.then(() => {
        setScrollRequest((current) =>
          current === request ? undefined : current,
        );
      });
    else if (attempt)
      void position.then(() => {
        if (initialScroll.current !== attempt) return;
        initialScroll.current = undefined;
        const anchor = scroller.anchorVisibleContent({
          key: target,
          hold: false,
        });
        if (!anchor || list.current !== scroller) return;
        const { distanceFromEnd, scrollLength } = scroller.getState();
        if (
          Math.abs(anchor.offset) <= 1 ||
          (distanceFromEnd <= 1 &&
            anchor.offset < 0 &&
            -anchor.offset < scrollLength)
        )
          initializedThread.current = attempt.key;
      });
  }, [
    active,
    hasAncestors,
    focusId,
    posts,
    reply,
    scrollRequest,
    snapshot,
    threadScrollKey,
  ]);

  useLayoutEffect(() => {
    if (!active) return;
    const scroller = list.current;
    return () => {
      initialScroll.current = undefined;
      scroller?.cancelScroll();
    };
  }, [active, threadScrollKey]);
  const interruptInitialScroll = useCallback(() => {
    interruptedThread.current = threadScrollKey;
    initialScroll.current = undefined;
  }, [threadScrollKey]);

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
        await execute({ kind: "jump" });
      }
      const refreshed = await execute({ kind: "refresh" });
      if (refreshed && feed?.kind === "discover") onDiscoverRefresh?.();
    } finally {
      setRefreshing(false);
    }
  }, [execute, feed?.kind, info, onDiscoverRefresh, refreshing]);
  const applyPending = useCallback(async () => {
    const applied = await execute({ kind: "jump" });
    if (applied && feed) resetPendingButton();
    if (applied && feed?.kind === "discover") onDiscoverRefresh?.();
  }, [execute, feed, onDiscoverRefresh, resetPendingButton]);
  const attempted = useRef<{ next?: string; previous?: string }>({});
  const pagingLatency = useSharedValue(550);
  const lastDemand = useSharedValue(0);
  const lastNativeScroll = useSharedValue({ offset: 0, at: 0 });
  const generation = snapshot?.revision.generation;
  const first = posts[0]?.id;
  const tail = posts.at(-1)?.id;
  const nextState = info?.next;
  const previousReady = info?.previous_cached;
  const lastPageStarted = useRef<{
    generation?: string;
    tail?: string;
    at: number;
  }>(undefined);
  useLayoutEffect(() => {
    const page = lastPageStarted.current;
    if (!page) return;
    if (page.generation !== generation || !active) {
      lastPageStarted.current = undefined;
    } else if (page.tail !== tail) {
      const elapsed = Math.min(8000, performance.now() - page.at);
      pagingLatency.set((previous) => previous * 0.75 + elapsed * 0.25);
      lastPageStarted.current = undefined;
    } else if (nextState === "unavailable" || nextState === "exhausted") {
      lastPageStarted.current = undefined;
    }
  }, [active, generation, nextState, pagingLatency, tail]);
  const demand = useCallback(
    (direction: "next" | "previous") => {
      const target = direction === "next" ? tail : first;
      if (!active || !target) return;
      if (
        direction === "next"
          ? nextState !== "ready" && nextState !== "searchable"
          : !previousReady
      )
        return;
      const key = [
        generation,
        target,
        direction === "next" ? nextState : "",
        firstVisiblePost.current,
      ].join(":");
      if (attempted.current[direction] === key) return;
      // A batch can still be projecting while the list delivers another scroll event.
      attempted.current[direction] = key;
      if (direction === "next")
        lastPageStarted.current ??= { generation, tail, at: performance.now() };
      void execute({ kind: direction }, false).then((result) => {
        if (result || attempted.current[direction] !== key) return;
        attempted.current[direction] = undefined;
        if (direction === "next") lastPageStarted.current = undefined;
      });
    },
    [active, execute, first, generation, nextState, previousReady, tail],
  );
  useLayoutEffect(() => {
    if (nextState === "unavailable") attempted.current.next = undefined;
    if (!active) attempted.current = {};
  }, [active, nextState]);
  const nextRef = useRef(demand);
  useLayoutEffect(() => {
    nextRef.current = demand;
  }, [demand]);
  const requestPage = useCallback((direction: "next" | "previous") => {
    nextRef.current(direction);
  }, []);
  const requestEdge = useCallback((direction: "next" | "previous") => {
    // A new drag at an unchanged edge can renew demand after a sparse scan.
    attempted.current[direction] = undefined;
    nextRef.current(direction);
  }, []);
  const pagingScroll = useAnimatedScrollHandler({
    onBeginDrag({ contentOffset, contentSize, layoutMeasurement }) {
      lastNativeScroll.set({ offset: contentOffset.y, at: Date.now() });
      if (!active) return;
      const extent = contentSize.height - layoutMeasurement.height;
      if (extent > 0 && contentOffset.y >= extent - space.sm)
        scheduleOnRN(requestEdge, "next");
      else if (contentOffset.y <= space.sm)
        scheduleOnRN(requestEdge, "previous");
    },
    onScroll({ contentOffset, contentSize, layoutMeasurement }) {
      if (!active) return;
      const now = Date.now();
      const previous = lastNativeScroll.get();
      const offset = contentOffset.y;
      const speed = (offset - previous.offset) / Math.max(8, now - previous.at);
      lastNativeScroll.set({ offset, at: now });
      if (Math.abs(speed) < 0.03 || now - lastDemand.get() < 160) return;
      const towardEnd = speed > 0;
      const viewport = layoutMeasurement.height;
      const remaining = towardEnd
        ? contentSize.height - viewport - offset
        : offset;
      const lead = Math.min(
        viewport * 8,
        Math.max(viewport * 1.5, Math.abs(speed) * (pagingLatency.get() + 250)),
      );
      if (remaining > lead) return;
      lastDemand.set(now);
      scheduleOnRN(requestPage, towardEnd ? "next" : "previous");
    },
  });
  const onScroll = useComposedEventHandler([
    tab && !reduceMotion ? dockScroll : null,
    onAnimatedScroll ?? null,
    delayedPending ? pendingScroll : null,
    pagingScroll,
  ]);
  const next = useCallback(() => requestPage("next"), [requestPage]);
  const previous = useCallback(() => requestPage("previous"), [requestPage]);
  useEffect(() => {
    if (!active || nextState !== "ready") return;
    const metrics = list.current?.getState();
    if (metrics && metrics.distanceFromEnd < metrics.scrollLength * 2) next();
  }, [active, next, nextState, tail]);
  const postTarget = useCallback(
    (target: SocialTarget) => {
      if (focusId && target.kind === "event" && target.id === focusId) return;
      nav.onTarget(target);
    },
    [focusId, nav],
  );

  const hideRecommendation = feed?.kind === "discover";
  const recordReading = Boolean(
    thread ||
    feed?.kind === "following" ||
    hideRecommendation ||
    feed?.kind === "profile" ||
    feed?.kind === "hashtag" ||
    feed?.kind === "community",
  );
  const postScope = useMemo(
    () => ({
      active,
      allowHideRecommendation: hideRecommendation,
      onPostVisible: reportVisible,
      recordReading,
      session,
      onTarget: postTarget,
      onProfile: nav.onProfile,
      onHashtag: nav.onHashtag,
      openLink: nav.openLink,
    }),
    [
      active,
      hideRecommendation,
      nav,
      postTarget,
      recordReading,
      reportVisible,
      session,
    ],
  );

  const sync = info?.sync;
  const homeFeed = feed?.kind === "following" || feed?.kind === "discover";
  const profileFeed = feed?.kind === "profile";
  const profileSync =
    sync === "syncing" || sync === "suspended" ? settledSync : sync;
  const sessionKey = session?.generation ?? "inactive";
  const profileLoading =
    profileFeed &&
    (status === "starting" ||
      (status === "active" && profileSync === undefined));
  const profileCoverageIncomplete =
    profileFeed && (profileSync === "partial" || profileSync === "offline");
  const emptySync = profileFeed || homeFeed ? profileSync : sync;
  const homeFailed = homeFeed && (failed || status === "failed");
  const homeNeedsRetry =
    homeFeed &&
    (homeFailed ||
      (!onDiscover && (emptySync === "partial" || emptySync === "offline")));
  const homeNeedsRelays = homeFeed && session !== null && !hasReadRelay;
  const homeChecking =
    !emptySync || emptySync === "syncing" || emptySync === "suspended";
  const homeLoading =
    homeFeed &&
    active &&
    !homeNeedsRelays &&
    !homeNeedsRetry &&
    posts.length === 0 &&
    (status === "starting" ||
      (status === "active" && (!snapshot || homeChecking)));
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
  const statusText =
    sync === "offline" && (!homeFeed || posts.length > 0)
      ? t("offline")
      : undefined;
  const missingAncestry = Boolean(context?.incomplete && focusId);
  const headerContent = useMemo(() => {
    if (!header && !statusText && !missingAncestry) return undefined;
    return (
      <>
        {header}
        {statusText ? (
          <Ink kind="caption" muted style={styles.notice}>
            {statusText}
          </Ink>
        ) : null}
        {missingAncestry ? (
          <Ink kind="caption" muted style={styles.notice}>
            {t("missingAncestry")}
          </Ink>
        ) : null}
      </>
    );
  }, [header, missingAncestry, statusText, t]);
  const stableHeader = profileFeed || feed?.kind === "discover";
  const rows = useMemo(
    (): FeedRow[] =>
      !postRows.length
        ? noRows
        : !stableHeader && headerContent
          ? [{ kind: "header", content: headerContent }, ...postRows]
          : postRows,
    [headerContent, postRows, stableHeader],
  );

  return (
    <View style={styles.body}>
      {session && !hasReadRelay && (!homeFeed || posts.length > 0) ? (
        <Ink kind="caption" muted style={styles.notice}>
          {t("noSocialReadRelays")}
        </Ink>
      ) : null}
      <SocialListPostScope value={postScope}>
        <AnimatedLegendList
          ref={list}
          key={profileFeed ? undefined : sessionKey}
          dataKey={profileFeed ? sessionKey : undefined}
          data={rows}
          keyExtractor={rowKey}
          getItemType={rowType}
          drawDistance={drawDistance}
          estimatedItemSize={260}
          showImmediately={Boolean(feed && !profileFeed)}
          renderItem={renderFeedRow}
          itemsAreEqual={sameRow}
          recycleItems
          maintainVisibleContentPosition={anchorConfig}
          onFirstVisibleItemChanged={onFirstVisibleItemChanged}
          onScrollBeginDrag={
            threadScrollKey ? interruptInitialScroll : undefined
          }
          onScroll={onScroll}
          scrollEventThrottle={16}
          showsVerticalScrollIndicator={false}
          viewabilityConfig={postViewability}
          contentContainerStyle={[
            styles.list,
            { paddingBottom: space.xl + (tab ? dockClearance : 0) },
          ]}
          ListHeaderComponent={
            stableHeader || !posts.length ? headerContent : undefined
          }
          ListEmptyComponent={
            homeLoading ? (
              <LoadingSkeleton
                layout="posts"
                showStatus
                label={t("loadingProfilePosts")}
              />
            ) : homeFeed && (homeNeedsRelays || homeNeedsRetry || snapshot) ? (
              <SocialEmptyState
                scene={emptyScene}
                title={
                  homeNeedsRelays || homeNeedsRetry
                    ? t("emptyStates.unavailable.title")
                    : homeChecking && !onDiscover
                      ? t("emptyFeedChecking")
                      : undefined
                }
                detail={
                  homeNeedsRelays
                    ? t("emptyNoReadRelays")
                    : homeNeedsRetry
                      ? t("emptyFeedIncomplete")
                      : homeChecking && !onDiscover
                        ? ""
                        : undefined
                }
              >
                {homeNeedsRelays ? (
                  <CompactAction
                    icon="settings"
                    label={t("connectionsSettings")}
                    onPress={() => router.push("/settings/connections")}
                  />
                ) : homeNeedsRetry ? (
                  <CompactAction
                    icon="refresh"
                    label={t("retry")}
                    onPress={homeFailed ? retry : () => void refresh()}
                  />
                ) : onDiscover ? (
                  <CompactAction
                    icon="search"
                    label={t("discover")}
                    onPress={onDiscover}
                  />
                ) : null}
              </SocialEmptyState>
            ) : failed || status === "failed" || profileCoverageIncomplete ? (
              <SocialEmptyState scene="unavailable">
                <CompactAction
                  icon="refresh"
                  label={t("retry")}
                  onPress={
                    profileCoverageIncomplete ? () => void refresh() : retry
                  }
                />
              </SocialEmptyState>
            ) : profileLoading ? (
              <LoadingSkeleton
                layout="posts"
                label={t("loadingProfilePosts")}
              />
            ) : snapshot &&
              (emptySync === "current" || emptySync === "local") ? (
              <SocialEmptyState scene={emptyScene} />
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
            </>
          }
          onRefresh={snapshot ? () => void refresh() : undefined}
          refreshing={refreshing}
          onEndReached={next}
          onEndReachedThreshold={1.25}
          onStartReached={previous}
          onStartReachedThreshold={1.25}
        />
      </SocialListPostScope>
      {active && showPending && (!feed || pendingButtonReady) ? (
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
      {session && selectedPost?.visibility === "visible" ? (
        <ThreadReplyBar
          post={selectedPost}
          account={session.account}
          active={active}
        />
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create(({ colors, space }) => ({
  header: {
    paddingHorizontal: space.lg,
    paddingBottom: space.sm,
    gap: space.sm,
  },
  feedTabs: { flexDirection: "row", alignItems: "center", gap: space.sm },
  feedSegments: { flex: 1 },
  body: { flex: 1 },
  hidden: { opacity: 0 },
  list: { flexGrow: 1 },
  repliesHeading: { paddingHorizontal: space.md, paddingTop: space.md },
  replyBranch: {
    borderStartWidth: StyleSheet.hairlineWidth,
    borderStartColor: colors.line,
  },
  replyBar: {
    paddingHorizontal: space.md,
    paddingVertical: space.sm,
    borderTopWidth: StyleSheet.hairlineWidth,
    borderTopColor: colors.line,
  },
  replyButton: {
    flexDirection: "row",
    alignItems: "center",
    padding: space.sm,
    paddingEnd: space.md,
    gap: space.sm,
    minHeight: 48,
    borderRadius: 28,
    backgroundColor: colors.selected,
  },
  replyPressed: { opacity: 0.7 },
  replyLabel: { flex: 1 },
  notice: { paddingHorizontal: space.lg, paddingVertical: space.sm },
  pending: {
    position: "absolute",
    top: space.sm,
    start: 0,
    end: 0,
    alignItems: "center",
  },
}));
