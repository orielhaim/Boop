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
import { Keyboard, Platform, useWindowDimensions, View } from "react-native";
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
import { ActionMenu } from "@/components/ui/action-menu";
import {
  Icon,
  IconButton,
  Ink,
  Screen,
  tapFeedback,
} from "@/components/ui/kit";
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
import type {
  PrivateReply,
  ReplyOrder,
  OutgoingReply,
} from "@/core/social/wire";
import { PrivateThreadReply, type PagePrivateReplies } from "./private-reply";
import { threadRows, type ThreadLink } from "@/core/social/projection";
import { space, useTheme } from "@/theme";
import { useDiscoveryShelf } from "./discovery";
import { useSocialPersonalizationDwell } from "./use-personalization-dwell";
import { SocialEmptyState } from "./empty-state";
import { useSocialNavigation } from "./navigation";
import { ThreadReplyBar, useReplyParent } from "./reply";
import { OutgoingThreadReply } from "./post";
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
  const shelf = useDiscoveryShelf(focused && selected === "discover");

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
            <IconButton
              icon="search"
              tone="plain"
              label={t("search")}
              onPress={nav.search}
            />
            <IconButton
              icon="bell"
              tone="plain"
              label={t("notifications")}
              onPress={nav.notifications}
            />
            <IconButton
              icon="bookmark"
              tone="plain"
              label={t("bookmarks")}
              onPress={() =>
                nav.openFeed(
                  { kind: "bookmarks", identifier: null },
                  t("bookmarks"),
                )
              }
            />
            <ActionMenu
              label={t("composer.socialActions")}
              actions={[
                { id: "profile", title: t("myProfile"), icon: "person" },
                { id: "library", title: t("library"), icon: "archive" },
                { id: "drafts", title: t("composer.drafts"), icon: "edit" },
                {
                  id: "publications",
                  title: t("composer.publications"),
                  icon: "history",
                },
              ]}
              onSelect={(id) => {
                if (id === "profile") nav.onProfile(identity.publicKey);
                if (id === "library") nav.library();
                if (id === "drafts") router.push("/social-compose/drafts");
                if (id === "publications") nav.publications();
              }}
            >
              <View style={styles.more}>
                <Icon name="more" size={25} />
              </View>
            </ActionMenu>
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
                    feed.kind === "discover" ? shelf.refresh : undefined
                  }
                  hasPeople={shelf.hasPeople}
                  onDiscover={feed.kind === "following" ? discover : undefined}
                  header={feed.kind === "discover" ? shelf.header : undefined}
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
  hasPeople?: boolean;
} & (
  | { feed: SocialFeedSource; thread?: never }
  | { thread: SocialTarget; feed?: never }
);

type FeedRow =
  | { kind: "outgoing"; reply: OutgoingReply; depth: number }
  | { kind: "header"; content: ReactNode }
  | {
      kind: "private";
      reply: PrivateReply;
      onPage: PagePrivateReplies;
      depth: number;
    }
  | {
      kind: "post";
      post: SocialPost;
      depth: number;
      focused: boolean;
      link?: ThreadLink;
      showReplyReference: boolean;
    };
const noPosts: SocialPost[] = [];
const noRows: FeedRow[] = [];
const rowKey = (item: FeedRow) =>
  item.kind === "header"
    ? item.kind
    : item.kind === "private"
      ? "private-" + item.reply.id
      : item.kind === "outgoing"
        ? item.reply.id
        : item.post.id;
const rowType = (item: FeedRow) =>
  item.kind !== "post"
    ? item.kind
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
    previous.link === item.link &&
    previous.showReplyReference === item.showReplyReference);
const anchorConfig = {
  data: true,
  size: true,
  shouldRestorePosition: (item: FeedRow) => item.kind !== "header",
};
type ScrollRequest = { target: string; revision: SocialRevision };
const pendingButtonDelay = 10_000;

function renderFeedRow({ item }: LegendListRenderItemProps<FeedRow>) {
  if (item.kind === "header") return <View>{item.content}</View>;
  return (
    <View
      style={
        item.depth
          ? [styles.replyBranch, { marginStart: item.depth * 12 }]
          : undefined
      }
    >
      {item.kind === "outgoing" ? (
        <OutgoingThreadReply reply={item.reply} />
      ) : item.kind === "private" ? (
        <PrivateThreadReply reply={item.reply} onPage={item.onPage} />
      ) : (
        <SocialListPost
          post={item.post}
          itemKey={item.post.id}
          focused={item.focused}
          link={item.link}
          showReplyReference={item.showReplyReference}
        />
      )}
    </View>
  );
}

function ReplyOrderMenu({
  order,
  onSelect,
}: {
  order: ReplyOrder;
  onSelect(order: ReplyOrder): void;
}) {
  const { t } = useTranslation("social");
  const labels = {
    newest: t("post.newest"),
    popular: t("post.mostPopular"),
    private: t("composer.private"),
  };
  return (
    <View style={styles.replyMenu}>
      <ActionMenu
        label={t("post.sortReplies")}
        value={labels[order]}
        actions={(
          [
            { id: "newest", icon: "time" },
            { id: "popular", icon: "heart" },
            { id: "private", icon: "timedLock" },
          ] as const
        ).map(({ id, icon }) => ({
          id,
          title: labels[id],
          icon,
          state: order === id ? "on" : "off",
        }))}
        onSelect={(value) => {
          if (
            order !== value &&
            (value === "newest" || value === "popular" || value === "private")
          ) {
            tapFeedback();
            onSelect(value);
          }
        }}
      >
        <View style={styles.replyOrder}>
          {order === "private" ? (
            <Icon name="timedLock" size={15} weight="fill" />
          ) : null}
          <Ink kind="label">{labels[order]}</Ink>
          <Icon name="expand" size={15} weight="bold" />
        </View>
      </ActionMenu>
    </View>
  );
}

export function SocialFeed({
  feed,
  thread,
  active,
  keepWarm,
  tab,
  header,
  onAnimatedScroll,
  onDiscover,
  onDiscoverRefresh,
  hasPeople,
}: FeedProps) {
  const source = useMemo(() => (feed ? { feed } : { thread }), [feed, thread]);
  const {
    snapshot,
    presentation,
    settledSync,
    command,
    reportVisible,
    failed,
    retry,
    status,
  } = useSocialWindow(source, { active, keepWarm });
  useReplyParent(snapshot, active && Boolean(presentation));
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
        item.kind === "post"
          ? item.post.id
          : item.kind === "outgoing"
            ? item.reply.post_id
            : item.kind === "private"
              ? item.reply.target.post_id
              : undefined;
    },
    [],
  );
  const [refreshing, setRefreshing] = useState(false);
  const [commandFailed, setCommandFailed] = useState(false);
  const [scrollRequest, setScrollRequest] = useState<ScrollRequest>();
  const handledScroll = useRef<ScrollRequest>(undefined);
  const info = snapshot?.info;
  const context = info?.thread;
  const focusId = context?.focus_id;
  const posts = snapshot?.posts ?? noPosts;
  const selectedPost = focusId
    ? posts.find(({ id }) => id === focusId)
    : undefined;
  const reportedDiscovery = useRef<string>(undefined);
  const hasNames =
    feed?.kind === "discover" &&
    posts.some(
      ({ author }) => author.display_name?.trim() || author.name?.trim(),
    );

  useEffect(() => {
    if (
      !active ||
      !hasNames ||
      !session ||
      reportedDiscovery.current === session.generation
    )
      return;
    reportedDiscovery.current = session.generation;
    if (!hasPeople) onDiscoverRefresh?.();
  }, [active, hasNames, hasPeople, onDiscoverRefresh, session]);

  useSocialPersonalizationDwell(
    feed?.kind === "hashtag" ? { kind: "topic", topic: feed.hashtag } : null,
    active,
  );
  const pagePrivate = useCallback<PagePrivateReplies>(
    (target, older) => {
      setCommandFailed(false);
      void command({
        kind: older ? "private_older" : "private_newer",
        target,
      }).catch(() => setCommandFailed(true));
    },
    [command],
  );
  const orderReplies = useCallback(
    (target: ReplyOrder) => {
      setCommandFailed(false);
      void command({ kind: "order_replies", target }).catch(() =>
        setCommandFailed(true),
      );
    },
    [command],
  );
  const postRows = useMemo(() => {
    if (!context)
      return posts.map((post): FeedRow => ({
        kind: "post",
        post,
        depth: 0,
        focused: false,
        showReplyReference: true,
      }));
    return threadRows(posts, context).map((item): FeedRow =>
      item.kind === "private" ? { ...item, onPage: pagePrivate } : item,
    );
  }, [context, posts, pagePrivate]);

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

  // Ordinary navigation starts at the original post. Only explicit navigation
  // commands (such as jumping to new replies) should move an existing list.
  useLayoutEffect(() => {
    const request = scrollRequest;
    const scroller = list.current;
    if (
      !active ||
      !snapshot ||
      !scroller ||
      !request ||
      request === handledScroll.current ||
      request.revision.generation !== snapshot.revision.generation ||
      BigInt(snapshot.revision.sequence) < BigInt(request.revision.sequence) ||
      !posts.some(({ id }) => id === request.target)
    )
      return;
    handledScroll.current = request;
    void scroller
      .scrollToKey({
        key: request.target,
        animated: false,
        viewPosition: 0,
        viewOffset: 0,
      })
      .then(() => {
        setScrollRequest((current) =>
          current === request ? undefined : current,
        );
      });
  }, [active, posts, scrollRequest, snapshot]);
  useLayoutEffect(() => {
    if (!active) return;
    const scroller = list.current;
    return () => {
      scroller?.cancelScroll();
    };
  }, [active, focusId]);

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
  const order = context?.order;
  const postScope = useMemo(
    () => ({
      active: active && Boolean(session),
      allowHideRecommendation: hideRecommendation,
      afterActions: order ? (
        <ReplyOrderMenu order={order} onSelect={orderReplies} />
      ) : undefined,
      onPostVisible: reportVisible,
      recordReading,
      session: presentation,
      onTarget: postTarget,
      onProfile: nav.onProfile,
      onHashtag: nav.onHashtag,
      openLink: nav.openLink,
    }),
    [
      active,
      order,
      orderReplies,
      hideRecommendation,
      nav,
      postTarget,
      presentation,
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
  const sessionKey = presentation?.generation ?? "inactive";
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
    !context.outgoing_replies.length &&
    !context.private_replies.length &&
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
  const headerContent = useMemo(() => {
    if (!header && !statusText) return undefined;
    return (
      <>
        {header}
        {statusText ? (
          <Ink kind="caption" muted style={styles.notice}>
            {statusText}
          </Ink>
        ) : null}
      </>
    );
  }, [header, statusText]);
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
          showImmediately={!profileFeed}
          renderItem={renderFeedRow}
          itemsAreEqual={sameRow}
          recycleItems
          maintainVisibleContentPosition={anchorConfig}
          onFirstVisibleItemChanged={onFirstVisibleItemChanged}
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
              {noReplies ? (
                <SocialEmptyState
                  scene="replies"
                  title={
                    order === "private"
                      ? t("emptyStates.replies.privateTitle")
                      : undefined
                  }
                  detail={
                    order === "private"
                      ? t(
                          selectedPost?.relationship.is_self
                            ? "emptyStates.replies.privateOwn"
                            : "emptyStates.replies.privateDetail",
                        )
                      : undefined
                  }
                />
              ) : null}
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
        <View
          pointerEvents="box-none"
          style={thread ? styles.threadUpdates : styles.pending}
        >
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
      {presentation &&
      selectedPost?.visibility === "visible" &&
      !(context?.order === "private" && selectedPost.relationship.is_self) ? (
        <ThreadReplyBar
          post={selectedPost}
          active={active && Boolean(session)}
          privately={context?.order === "private"}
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
  more: {
    width: 44,
    height: 44,
    alignItems: "center",
    justifyContent: "center",
  },
  feedTabs: { flexDirection: "row", alignItems: "center", gap: space.sm },
  feedSegments: { flex: 1 },
  body: { flex: 1 },
  hidden: { opacity: 0 },
  list: { flexGrow: 1 },
  replyMenu: {
    alignItems: "flex-start",
    marginHorizontal: -space.md,
    paddingHorizontal: space.sm,
    borderTopWidth: StyleSheet.hairlineWidth,
    borderTopColor: colors.line,
  },
  replyOrder: {
    paddingHorizontal: space.sm,
    minHeight: 46,
    flexDirection: "row",
    alignItems: "center",
    gap: space.xs,
  },
  replyBranch: {
    borderStartWidth: StyleSheet.hairlineWidth,
    borderStartColor: colors.line,
  },
  notice: { paddingHorizontal: space.lg, paddingVertical: space.sm },
  threadUpdates: { alignItems: "center", paddingVertical: space.xs },
  pending: {
    position: "absolute",
    top: space.sm,
    start: 0,
    end: 0,
    alignItems: "center",
  },
}));
