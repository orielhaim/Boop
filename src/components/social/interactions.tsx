import { randomUUID } from "expo-crypto";
import type { TFunction } from "i18next";
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import {
  ActivityIndicator,
  Pressable,
  ScrollView,
  Share,
  View,
} from "react-native";
import { StyleSheet } from "react-native-unistyles";
import { useTranslation } from "react-i18next";
import {
  GlassSheet,
  GlassSheetContent,
  GlassSheetTitle,
} from "@/components/glassyui/glass-sheet";
import { ActionMenu, type ActionMenuProps } from "@/components/ui/action-menu";
import { NumberFlow } from "@/components/ui/molecules/number-flow";
import { usePersonIdentity } from "@/components/people/use-person";
import { ListRow } from "@/components/ui/list-group";
import type { IconName } from "@/components/ui/icon";
import {
  Avatar,
  Icon,
  IconButton,
  Ink,
  tapFeedback,
} from "@/components/ui/kit";
import { useTheme } from "@/theme";
import { mediaMaterial } from "@/theme/tokens";
import { useDialog, type DialogAction } from "@/components/ui/dialog";
import {
  socialAction,
  type SocialEngagementDetails,
  type SocialListAddress,
  type SocialPublication,
  type SocialReportReason,
} from "@/core/social/mutations";
import { SocialBridgeError } from "@/core/social/errors";
import { browseSocial } from "@/core/social/native";
import type {
  SocialPost,
  SocialSessionHandle,
  SocialTarget,
} from "@/core/social/native";
import { useSocialNavigation } from "./navigation";
import { useSocialSession } from "./use-window";
import { postReference, ShareToChat } from "./share-to-chat";
import { useChatsEnabled, useLocal } from "@/services/local-context";

export function targetForPost(post: SocialPost): SocialTarget {
  return post.coordinate
    ? { kind: "address", coordinate: post.coordinate }
    : { kind: "event", id: post.id };
}

function entryForPost(post: SocialPost) {
  return post.coordinate
    ? { kind: "address" as const, value: post.coordinate }
    : { kind: "event" as const, value: post.id };
}

function uncertain(result: unknown) {
  if (typeof result !== "object" || result === null || !("state" in result))
    return false;
  return [
    "queued",
    "signing",
    "signed",
    "publishing",
    "retry_pending",
    "possibly_published",
  ].some((state) => state === result.state);
}

function confirmed(result: SocialPublication) {
  return ["acknowledged", "partially_replicated", "replicated"].includes(
    result.state,
  );
}

function publicationLabel(state: SocialPublication["state"]) {
  switch (state) {
    case "queued":
      return "composer.state.queued";
    case "signing":
      return "composer.state.signing";
    case "signed":
      return "composer.state.signed";
    case "publishing":
      return "composer.state.publishing";
    case "acknowledged":
      return "composer.state.acknowledged";
    case "partially_replicated":
      return "composer.state.partially_replicated";
    case "replicated":
      return "composer.state.replicated";
    case "retry_pending":
      return "composer.state.retry_pending";
    case "rejected":
      return "composer.state.rejected";
    case "possibly_published":
      return "composer.state.possibly_published";
    case "cancelled":
      return "composer.state.cancelled";
  }
}

function definitiveFailure(error: unknown) {
  return (
    error instanceof SocialBridgeError &&
    [
      "SocialInvalidArgument",
      "SocialInvalidConfiguration",
      "SocialNoWriteRelays",
      "SocialInvalidEvent",
      "SocialInvalidSignature",
      "SocialPublicationConflict",
      "SocialIdentityConflict",
    ].includes(error.code)
  );
}

type ReportTarget = { author: string; eventId?: string };
type ReportChoice = SocialReportReason | "csae";
type SocialAuthorMenuAction = ActionMenuProps["actions"][number] & {
  id: string;
};

function reportOnNostr(
  dialog: ReturnType<typeof useDialog>,
  t: TFunction<"social">,
  session: SocialSessionHandle,
  target: ReportTarget,
) {
  const reasons: ReportChoice[] = [
    "nudity",
    "malware",
    "profanity",
    "illegal",
    "spam",
    "impersonation",
    "csae",
    "other",
  ];
  void dialog.show({
    title: t("post.reportReasonTitle"),
    actions: [
      { label: t("cancel"), tone: "cancel" },
      ...reasons.map((reason) => ({
        label: t(`post.reportReason.${reason}`),
        onSelect: () => confirmPublicReport(dialog, t, session, target, reason),
      })),
    ],
  });
}

function confirmPublicReport(
  dialog: ReturnType<typeof useDialog>,
  t: TFunction<"social">,
  session: SocialSessionHandle,
  target: ReportTarget,
  reason: ReportChoice,
) {
  void dialog.show({
    title: t("post.publicReportTitle"),
    message: t("post.publicReportHelp"),
    dismissible: false,
    actions: [
      { label: t("cancel"), tone: "cancel" },
      {
        label: t("post.reportOnNostr"),
        tone: "danger",
        onSelect: async () => {
          try {
            await socialAction(session, {
              kind: "report",
              token: randomUUID(),
              author: target.author,
              event_id: target.eventId ?? null,
              reason: reason === "csae" ? "illegal" : reason,
              details: "",
              confirmed: true,
            });
            await dialog.show({
              title: t("post.reportSubmitted"),
              tone: "info",
            });
          } catch {
            await dialog.show({ title: t("post.reportFailed"), tone: "error" });
          }
        },
      },
    ],
  });
}

export const POST_MENU_SIZE = 44;

type PostInteractionsProps = {
  post: SocialPost;
  session: SocialSessionHandle | null;
  visible?: boolean;
  active?: boolean;
  allowHideRecommendation?: boolean;
  detail?: boolean;
  menuStyle?: ActionMenuProps["style"];
  previewReaction: (reaction: { label: string; url: string }) => void;
  media?: { reply: () => void; share: () => void; close: () => void };
};

type PostTray = "repost_menu" | "likes" | "reposts_and_quotes";

export function SocialPostInteractions(props: PostInteractionsProps) {
  return (
    <PostInteractions
      key={`${props.session?.generation ?? "inactive"}:${props.post.id}`}
      {...props}
    />
  );
}

function PostInteractions({
  post,
  visible = true,
  active = true,
  session,
  allowHideRecommendation,
  detail,
  menuStyle,
  previewReaction,
  media,
}: PostInteractionsProps) {
  const { t, i18n } = useTranslation("social");
  const { colors } = useTheme();
  const locale = i18n.resolvedLanguage;
  const countFormats = useMemo(
    () => ({
      full: new Intl.NumberFormat(locale),
      compact: new Intl.NumberFormat(locale, {
        notation: "compact",
        maximumFractionDigits: 1,
      }),
    }),
    [locale],
  );
  const dialog = useDialog();
  const chatsEnabled = useChatsEnabled();
  const navigation = useSocialNavigation();
  const [busy, setBusy] = useState(false);
  const [details, setDetails] = useState<SocialEngagementDetails>();
  const [detailsFailed, setDetailsFailed] = useState(false);
  const [tray, setTray] = useState<PostTray>();
  const [selected, setSelected] = useState<Set<string>>(() => new Set());
  const [detailsOpen, setDetailsOpen] = useState(false);
  const [shareOpen, setShareOpen] = useState(false);
  const [shareMounted, setShareMounted] = useState(false);
  const [lockedActions, setLockedActions] = useState<ReadonlySet<string>>(
    () => new Set(),
  );
  const [optimisticActions, setOptimisticActions] = useState<
    ReadonlySet<string>
  >(() => new Set());
  const [pendingAction, setPendingAction] = useState<{
    key: string;
    token: string;
    state: SocialPublication["state"];
  }>();
  const tokens = useRef(new Map<string, string>());
  const detailCancellation = useRef<AbortController | undefined>(undefined);
  const owner = useRef<AbortController>(undefined);
  const routeActive = useRef(false);
  const afterDetailsClose = useRef<() => void>(undefined);
  const [recommendationHidden, setRecommendationHidden] = useState(false);
  const target = targetForPost(post);
  const poll = post.poll;
  const pollDeadline = poll?.ends_at ?? null;
  const [closedDeadline, setClosedDeadline] = useState<number>();
  const pollClosed = pollDeadline !== null && pollDeadline === closedDeadline;
  const hasVoted = Boolean(
    poll?.choices.some(({ selected: voted }) => voted) ||
    optimisticActions.has("vote"),
  );
  const observedLike = post.engagement.your_reactions.some(
    ({ text }) => text === "❤️",
  );
  const { postLikes } = useLocal();
  const likeKey = post.coordinate ?? post.id;
  const queuedLike = useSyncExternalStore(
    useCallback(
      (listener) => postLikes.subscribe(likeKey, listener),
      [postLikes, likeKey],
    ),
    useCallback(() => postLikes.get(likeKey), [postLikes, likeKey]),
  );
  const optimisticLike =
    typeof queuedLike === "boolean" ? queuedLike : undefined;
  const likeUnavailable = queuedLike === "unavailable";
  const liked = session ? (optimisticLike ?? observedLike) : observedLike;
  useEffect(() => {
    if (session && active && visible) postLikes.observe(likeKey, observedLike);
  }, [postLikes, likeKey, session, active, visible, observedLike]);

  useEffect(() => {
    if (pollDeadline === null || !visible) return;
    let timer: ReturnType<typeof setTimeout>;
    const schedule = () => {
      const remaining = pollDeadline * 1000 - Date.now();
      if (remaining <= 0) setClosedDeadline(pollDeadline);
      else timer = setTimeout(schedule, Math.min(remaining, 2_147_483_647));
    };
    timer = setTimeout(schedule, 0);
    return () => clearTimeout(timer);
  }, [pollDeadline, visible]);

  useLayoutEffect(() => {
    const controller = new AbortController();
    owner.current = controller;
    return () => {
      controller.abort();
      detailCancellation.current?.abort();
    };
  }, []);

  if (!active) {
    if (detailsOpen) setDetailsOpen(false);
    if (tray) setTray(undefined);
  }
  useLayoutEffect(() => {
    routeActive.current = active;
    return () => {
      routeActive.current = false;
      detailCancellation.current?.abort();
      afterDetailsClose.current = undefined;
    };
  }, [active]);

  const pendingKey = pendingAction?.key;
  const pendingToken = pendingAction?.token;
  useEffect(() => {
    if (!session || !pendingKey || !pendingToken || !visible) return;
    const activeSession = session;
    const pending = { key: pendingKey, token: pendingToken };
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    let attempts = 0;

    async function reconcile() {
      attempts += 1;
      try {
        const receipt = await socialAction(
          activeSession,
          { kind: "publication", token: pending.token },
          controller.signal,
        );
        if (controller.signal.aborted) return;
        if (receipt && confirmed(receipt)) {
          tokens.current.delete(pending.key);
          setPendingAction((current) =>
            current?.token === pending.token ? undefined : current,
          );
          setLockedActions((current) => {
            const next = new Set(current);
            next.delete(pending.key);
            return next;
          });
          if (!pending.key.startsWith("bookmark"))
            setOptimisticActions((current) =>
              new Set(current).add(pending.key),
            );
          return;
        }
        if (receipt?.state === "rejected" || receipt?.state === "cancelled") {
          tokens.current.delete(pending.key);
          setPendingAction((current) =>
            current?.token === pending.token ? undefined : current,
          );
          setLockedActions((current) => {
            const next = new Set(current);
            next.delete(pending.key);
            return next;
          });
          setOptimisticActions((current) => {
            const next = new Set(current);
            next.delete(pending.key);
            return next;
          });
          return;
        }
        if (receipt)
          setPendingAction((current) =>
            current?.token === pending.token
              ? { ...current, state: receipt.state }
              : current,
          );
      } catch {
        // Keep polling this receipt while its post remains visible.
      }
      if (!controller.signal.aborted && attempts < 20)
        timer = setTimeout(() => void reconcile(), 1500);
    }

    timer = setTimeout(() => void reconcile(), 0);
    return () => {
      controller.abort();
      if (timer) clearTimeout(timer);
    };
  }, [pendingKey, pendingToken, session, visible]);

  async function submitAction(
    key: string,
    operation: (token: string) => Promise<SocialPublication | null>,
  ) {
    const signal = owner.current?.signal;
    if (
      !session ||
      !signal ||
      signal.aborted ||
      !routeActive.current ||
      lockedActions.has(key) ||
      pendingAction
    )
      return null;
    const token = tokens.current.get(key) ?? randomUUID();
    tokens.current.set(key, token);
    try {
      const receipt = await operation(token);
      if (signal.aborted) return receipt;
      if (receipt === null) {
        tokens.current.delete(key);
        return null;
      }
      if (uncertain(receipt)) {
        setLockedActions((current) => new Set(current).add(key));
        setPendingAction({ key, token, state: receipt.state });
      } else {
        tokens.current.delete(key);
        if (confirmed(receipt)) {
          setLockedActions((current) => {
            const next = new Set(current);
            next.delete(key);
            return next;
          });
          if (!key.startsWith("bookmark"))
            setOptimisticActions((current) => new Set(current).add(key));
        }
        if (receipt.state === "rejected" || receipt.state === "cancelled") {
          setLockedActions((current) => {
            const next = new Set(current);
            next.delete(key);
            return next;
          });
        }
        setPendingAction((current) =>
          current?.key === key ? undefined : current,
        );
      }
      return receipt;
    } catch (error) {
      if (signal.aborted) return null;
      if (definitiveFailure(error)) {
        tokens.current.delete(key);
        throw error;
      }
      setLockedActions((current) => new Set(current).add(key));
      setPendingAction({ key, token, state: "possibly_published" });
      try {
        const receipt = await socialAction(
          session,
          { kind: "publication", token },
          signal,
        );
        if (receipt && !signal.aborted)
          setPendingAction({ key, token, state: receipt.state });
      } catch {
        // Keep the action locked with its original token while the outcome is unknown.
      }
      throw error;
    }
  }

  async function act(work: () => Promise<unknown>, actionKey?: string) {
    const signal = owner.current?.signal;
    if (
      !session ||
      !signal ||
      signal.aborted ||
      !routeActive.current ||
      busy ||
      pendingAction ||
      (actionKey && lockedActions.has(actionKey))
    )
      return;
    setBusy(true);
    try {
      await work();
    } catch (error) {
      if (signal.aborted) return;
      if (actionKey && !definitiveFailure(error))
        setLockedActions((current) => new Set(current).add(actionKey));
      await dialog.show({
        title: t("post.actionFailed"),
        tone: "error",
      });
    } finally {
      if (!signal.aborted) setBusy(false);
    }
  }

  function publishRepost(signal?: AbortSignal) {
    if (
      !session ||
      pendingAction ||
      post.engagement.your_repost ||
      lockedActions.has("repost") ||
      optimisticActions.has("repost")
    )
      return Promise.resolve(null);
    return submitAction("repost", (token) =>
      socialAction(session, { kind: "repost", target, token }, signal),
    );
  }

  function bookmark(privacy: "public" | "private"): Promise<void> {
    if (!session) return Promise.resolve();
    const address: SocialListAddress = { kind: "bookmarks", identifier: null };
    return act(async () => {
      const signal = owner.current?.signal;
      const list = await socialAction(
        session,
        { kind: "read_list", address },
        signal,
      );
      if (signal?.aborted) return;
      const entry = entryForPost(post);
      const entries =
        privacy === "public" ? list?.public_entries : list?.private_entries;
      const present =
        entries?.some(
          (candidate) =>
            candidate.kind === entry.kind && candidate.value === entry.value,
        ) ?? false;
      return submitAction(`bookmark:${privacy}`, (token) =>
        socialAction(
          session,
          {
            kind: "edit_list",
            address,
            base: list?.event_id ?? null,
            change: { kind: "entry", entry, privacy, present: !present },
            token,
          },
          signal,
        ),
      );
    }, `bookmark:${privacy}`);
  }

  async function openTray(next: PostTray) {
    if (!session || !routeActive.current) return;
    detailCancellation.current?.abort();
    detailCancellation.current = undefined;
    afterDetailsClose.current = undefined;
    setTray(next);
    setDetails(undefined);
    setDetailsFailed(false);
    setDetailsOpen(true);
    if (next === "repost_menu") return;
    const controller = new AbortController();
    detailCancellation.current = controller;
    try {
      const value = await socialAction(
        session,
        { kind: "engagement", target, detail: next },
        controller.signal,
      );
      if (!controller.signal.aborted) setDetails(value);
    } catch {
      if (controller.signal.aborted) return;
      setDetailsFailed(true);
    }
  }

  function closeDetails(open: boolean) {
    setDetailsOpen(open);
    if (!open) {
      detailCancellation.current?.abort();
      detailCancellation.current = undefined;
    }
  }

  function finishDetails(action: () => void) {
    if (!detailsOpen) return;
    afterDetailsClose.current = action;
    closeDetails(false);
  }

  function detailsDismissed() {
    const action = afterDetailsClose.current;
    afterDetailsClose.current = undefined;
    setTray(undefined);
    setDetails(undefined);
    if (routeActive.current && owner.current && !owner.current.signal.aborted)
      action?.();
  }

  function vote() {
    if (!session || pendingAction || !post.poll || selected.size === 0) return;
    if (lockedActions.has("vote") || optimisticActions.has("vote")) return;
    void act(
      () =>
        submitAction("vote", (token) =>
          socialAction(session, {
            kind: "vote",
            target,
            choices: [...selected],
            token,
          }),
        ),
      "vote",
    );
  }

  async function chooseBookmarkList() {
    if (!session) return;
    const signal = owner.current?.signal;
    try {
      const inventory = await browseSocial(
        session,
        {
          kind: "lists",
          refresh: false,
        },
        signal,
      );
      if (signal?.aborted) return;
      const lists = inventory.lists.filter(
        (list) => list.kind === "bookmark_set",
      );
      if (!lists.length) {
        await dialog.show({ title: t("post.noBookmarkLists"), tone: "info" });
        return;
      }
      const listActions: DialogAction[] = lists.map((list) => ({
        label: list.title ?? t("post.untitledBookmarkList"),
        run: (signal: AbortSignal) =>
          addToList(
            { kind: "bookmark_set", identifier: list.identifier },
            signal,
          ),
      }));
      const actions: [DialogAction, ...DialogAction[]] = [
        { label: t("cancel"), tone: "cancel" },
        ...listActions,
      ];
      await dialog.show({
        title: t("post.bookmarkList"),
        actions,
      });
    } catch {
      if (!signal?.aborted)
        await dialog.show({ title: t("post.actionFailed"), tone: "error" });
    }
  }

  async function hideRecommendation() {
    if (!session || !routeActive.current || busy || recommendationHidden)
      return;
    const signal = owner.current?.signal;
    setBusy(true);
    try {
      await socialAction(
        session,
        {
          kind: "personalization_hide",
          event_id: post.id,
        },
        signal,
      );
      if (!signal?.aborted) setRecommendationHidden(true);
    } catch {
      if (!signal?.aborted)
        await dialog.show({ title: t("post.actionFailed"), tone: "error" });
    } finally {
      if (!signal?.aborted) setBusy(false);
    }
  }

  const canInteract = Boolean(session && active);
  const canMutate = canInteract && !pendingAction;
  const reposted =
    post.engagement.your_repost || optimisticActions.has("repost");
  const canRepost =
    canMutate && !busy && !reposted && !lockedActions.has("repost");
  const knownLikes =
    post.engagement.reactions.find(({ reaction }) => reaction.text === "❤️")
      ?.known_count ?? 0;
  const otherReactions =
    tray === "likes"
      ? post.engagement.reactions.filter(
          ({ reaction }) => reaction.text !== "❤️",
        )
      : [];
  const canHide = canInteract && !busy && !recommendationHidden;
  return (
    <>
      {session ? (
        <ActionMenu
          label={t("post.moreActions")}
          style={menuStyle}
          actions={[
            ...(allowHideRecommendation
              ? [
                  {
                    id: "hide",
                    title: t("post.notInterested"),
                    icon: "subtract" as const,
                    attributes: { disabled: !canHide },
                  },
                ]
              : []),
            { id: "report", title: t("post.reportOnNostr"), icon: "report" },
          ]}
          mountOnOpen
          onSelect={(id) => {
            if (id === "hide" && canHide) void hideRecommendation();
            else if (id === "report" && active)
              reportOnNostr(dialog, t, session, {
                author: post.author.public_key,
                eventId: post.id,
              });
          }}
        >
          <View style={styles.overflowButton}>
            <Icon
              name="moreVertical"
              size={20}
              color={media ? "#B0C3FF" : colors.muted}
            />
          </View>
        </ActionMenu>
      ) : null}
      {poll && !media ? (
        <View style={styles.pollCard}>
          <Ink kind="caption" muted>
            {t(
              pollClosed
                ? "post.pollEnded"
                : hasVoted
                  ? "post.pollResults"
                  : poll.multiple
                    ? "post.pollMultiple"
                    : "post.pollSelect",
            )}
          </Ink>
          {poll.choices.map(({ choice, known_votes, selected: voted }) => {
            const checked = selected.has(choice.id);
            return (
              <Pressable
                key={choice.id}
                accessibilityRole="checkbox"
                accessibilityState={{
                  checked: voted || checked,
                  disabled: !canMutate || hasVoted || pollClosed,
                }}
                disabled={
                  !canMutate ||
                  hasVoted ||
                  pollClosed ||
                  busy ||
                  lockedActions.has("vote")
                }
                onPress={() =>
                  setSelected((current) => {
                    const next = new Set(current);
                    if (next.has(choice.id)) next.delete(choice.id);
                    else if (post.poll?.multiple) next.add(choice.id);
                    else {
                      next.clear();
                      next.add(choice.id);
                    }
                    return next;
                  })
                }
                style={[
                  styles.choice,
                  (checked || voted) && styles.choiceSelected,
                ]}
              >
                <Icon
                  name={checked || voted ? "checkCircle" : "check"}
                  size={18}
                />
                <Ink style={styles.choiceLabel}>{choice.label}</Ink>
                <Ink kind="caption" muted>
                  {t("post.knownVotes", { count: known_votes })}
                </Ink>
              </Pressable>
            );
          })}
          {selected.size && !hasVoted && !pollClosed ? (
            <Pressable
              accessibilityRole="button"
              disabled={!canMutate || busy || lockedActions.has("vote")}
              onPress={vote}
              style={styles.vote}
            >
              <Ink kind="label">{t("post.vote")}</Ink>
            </Pressable>
          ) : null}
          <Ink kind="caption" muted>
            {poll.scan_limited ? t("post.pollPartial") : t("post.pollObserved")}
          </Ink>
        </View>
      ) : null}
      <View style={[styles.actions, media && styles.mediaActions]}>
        <CountedPostAction
          icon="reply"
          label={t("post.replyAction")}
          count={post.engagement.known_replies}
          formats={countFormats}
          disabled={!canInteract}
          onPress={media?.reply ?? (() => navigation.compose("reply", target))}
          media={Boolean(media)}
        />
        <CountedPostAction
          icon="repeat"
          label={t(reposted ? "post.repostedByYou" : "post.repost")}
          count={post.engagement.known_reposts}
          formats={countFormats}
          active={reposted || lockedActions.has("repost")}
          disabled={!canInteract}
          onPress={() => void openTray("repost_menu")}
          longPressLabel={canInteract ? t("post.repostsAndQuotes") : undefined}
          onLongPress={() => void openTray("reposts_and_quotes")}
          media={Boolean(media)}
        />
        <CountedPostAction
          icon="heart"
          label={t(
            likeUnavailable
              ? "post.likeUnavailable"
              : liked
                ? "post.unlike"
                : "post.like",
          )}
          count={Math.max(0, knownLikes + Number(liked) - Number(observedLike))}
          initialCount={optimisticLike !== undefined ? knownLikes : undefined}
          formats={countFormats}
          active={liked}
          disabled={!canInteract || likeUnavailable}
          onPress={() => {
            if (session && routeActive.current)
              postLikes.toggle(likeKey, target, observedLike);
          }}
          longPressLabel={
            canInteract && !likeUnavailable ? t("post.viewLikes") : undefined
          }
          onLongPress={() => void openTray("likes")}
          media={Boolean(media)}
        />
        <View style={media ? styles.mediaIconSlot : styles.iconSlot}>
          <IconButton
            icon="bookmark"
            label={t("post.bookmark")}
            disabled={
              !canMutate ||
              busy ||
              lockedActions.has("bookmark:public") ||
              lockedActions.has("bookmark:private")
            }
            onPress={() =>
              void dialog
                .show({
                  title: t("post.bookmarkWhere"),
                  actions: [
                    { label: t("cancel"), tone: "cancel" },
                    {
                      label: t("post.publicBookmark"),
                      run: () => bookmark("public"),
                    },
                    {
                      label: t("post.privateBookmark"),
                      run: () => bookmark("private"),
                    },
                    {
                      label: t("post.bookmarkList"),
                      onSelect: () => void chooseBookmarkList(),
                    },
                  ],
                })
                .catch(() => {})
            }
            tone="plain"
            iconSize={20}
            iconColor={media ? colors.onMedia : undefined}
          />
        </View>
        <View style={media ? styles.mediaIconSlot : styles.iconSlot}>
          <IconButton
            icon="share"
            label={t("media.sharePost")}
            disabled={detail && !canInteract}
            tone="plain"
            iconSize={20}
            iconColor={media ? colors.onMedia : undefined}
            onPress={() => {
              if (chatsEnabled) {
                setShareMounted(true);
                setShareOpen(true);
              } else
                void Share.share({ message: postReference(post) }).catch(
                  () => {},
                );
            }}
          />
        </View>
      </View>
      {shareMounted ? (
        <ShareToChat
          post={post}
          open={shareOpen}
          onOpenChange={setShareOpen}
          onDismiss={() => setShareMounted(false)}
        />
      ) : null}
      {pendingAction ? (
        <Pressable
          accessibilityRole="button"
          onPress={navigation.publications}
          style={styles.pending}
        >
          <ActivityIndicator size="small" />
          <Ink kind="caption" muted>
            {t("post.actionPending", {
              state: t(publicationLabel(pendingAction.state)),
            })}
          </Ink>
          <Icon name="next" size={16} />
        </Pressable>
      ) : null}
      {!media && (post.engagement.scan_limited || post.poll?.scan_limited) ? (
        <Ink kind="caption" muted>
          {t("post.engagementPartial")}
        </Ink>
      ) : null}
      {tray ? (
        <GlassSheet open={detailsOpen} onOpenChange={closeDetails}>
          <GlassSheetContent
            onDismiss={detailsDismissed}
            showCloseButton={tray !== "repost_menu"}
          >
            {tray === "repost_menu" ? (
              <>
                <ListRow
                  icon="repeat"
                  title={t(reposted ? "post.repostedByYou" : "post.repost")}
                  showChevron={false}
                  disabled={!canRepost}
                  onPress={() =>
                    finishDetails(() => {
                      void act(
                        () => publishRepost(owner.current?.signal),
                        "repost",
                      );
                    })
                  }
                />
                <ListRow
                  icon="quote"
                  title={t("post.quoteAction")}
                  showChevron={false}
                  disabled={!canInteract}
                  onPress={() =>
                    finishDetails(() => {
                      media?.close();
                      navigation.compose("quote", target);
                    })
                  }
                />
              </>
            ) : (
              <>
                <GlassSheetTitle>
                  {t(tray === "likes" ? "post.likes" : "post.repostsAndQuotes")}
                </GlassSheetTitle>
                <ScrollView style={styles.entries}>
                  {!details ? (
                    <Ink muted>
                      {t(detailsFailed ? "post.actionFailed" : "post.loading")}
                    </Ink>
                  ) : (
                    <>
                      {details.entries.length ? (
                        details.entries.map((entry) => (
                          <EngagementPerson
                            key={entry.author}
                            publicKey={entry.author}
                            activity={
                              entry.reposted && entry.quoted
                                ? t("post.repostedAndQuoted")
                                : entry.quoted
                                  ? t("post.quotedByPerson")
                                  : entry.reposted
                                    ? t("post.repostedByPerson")
                                    : undefined
                            }
                            onPress={() =>
                              finishDetails(() => {
                                media?.close();
                                navigation.onProfile(entry.author);
                              })
                            }
                          />
                        ))
                      ) : (
                        <Ink kind="caption" muted>
                          {t("post.noEngagementDetails")}
                        </Ink>
                      )}
                      {details.scan_limited ||
                      !details.relay_coverage.length ||
                      details.relay_coverage.some(
                        ({ state }) => state !== "complete",
                      ) ? (
                        <Ink kind="caption" muted>
                          {t("post.engagementPartial")}
                        </Ink>
                      ) : null}
                    </>
                  )}
                  {otherReactions.length ? (
                    <View style={styles.reactionSummary}>
                      <Ink kind="caption" muted>
                        {t("post.otherReactions")}
                      </Ink>
                      {otherReactions.map(({ reaction, known_count }) => {
                        const label =
                          reaction.text +
                          " " +
                          countFormats.full.format(known_count);
                        const url = reaction.emoji_url;
                        return url ? (
                          <Pressable
                            key={reaction.text + url}
                            accessibilityRole="button"
                            accessibilityLabel={t("post.customReaction", {
                              label,
                            })}
                            onPress={() =>
                              finishDetails(() =>
                                previewReaction({ label, url }),
                              )
                            }
                            style={styles.reactionDetail}
                          >
                            <Ink kind="caption">{label}</Ink>
                          </Pressable>
                        ) : (
                          <Ink key={reaction.text} kind="caption" muted>
                            {label}
                          </Ink>
                        );
                      })}
                    </View>
                  ) : null}
                </ScrollView>
              </>
            )}
          </GlassSheetContent>
        </GlassSheet>
      ) : null}
    </>
  );

  async function addToList(address: SocialListAddress, signal?: AbortSignal) {
    if (!session) return;
    const list = await socialAction(
      session,
      { kind: "read_list", address },
      signal,
    );
    const entry = entryForPost(post);
    const present =
      list?.public_entries.some(
        (candidate) =>
          candidate.kind === entry.kind && candidate.value === entry.value,
      ) ?? false;
    return submitAction(`bookmark-list:${address.identifier}`, (token) =>
      socialAction(
        session,
        {
          kind: "edit_list",
          address,
          base: list?.event_id ?? null,
          change: {
            kind: "entry",
            entry,
            privacy: "public",
            present: !present,
          },
          token,
        },
        signal,
      ),
    );
  }
}

type FollowProps = {
  publicKey: string;
  following: boolean | null;
  disabled?: boolean;
  active?: boolean;
  media?: boolean;
};

export function SocialFollowButton(props: FollowProps) {
  const { session } = useSocialSession();
  return (
    <FollowButton
      key={`${session?.generation ?? "inactive"}:${props.publicKey}`}
      {...props}
      session={session}
    />
  );
}

export function useSocialAuthorModerationMenu(publicKey: string) {
  const { t } = useTranslation("social");
  const dialog = useDialog();
  const { session } = useSocialSession();
  const identity = `${session?.generation ?? "inactive"}:${publicKey}`;
  const [muteState, setMuteState] = useState<
    { identity: string; muted: boolean } | undefined
  >();
  const [busyIdentity, setBusyIdentity] = useState<string>();
  const muted = muteState?.identity === identity ? muteState.muted : undefined;
  const busy = busyIdentity === identity;

  useEffect(() => {
    if (!session) return;
    let current = true;
    void socialAction(session, { kind: "moderation_settings" })
      .then((settings) => {
        if (current)
          setMuteState({
            identity,
            muted: settings.muted_authors.includes(publicKey),
          });
      })
      .catch(() => {});
    return () => {
      current = false;
    };
  }, [identity, publicKey, session]);

  async function toggleMute() {
    if (!session || muted === undefined || busy) return;
    setBusyIdentity(identity);
    try {
      await socialAction(session, {
        kind: "moderation_update",
        change: {
          kind: "list_entry",
          list: "muted_authors",
          value: publicKey,
          present: !muted,
        },
      });
      setMuteState({ identity, muted: !muted });
    } catch {
      await dialog.show({
        title: t("post.moderationSaveFailed"),
        tone: "error",
      });
    } finally {
      setBusyIdentity((current) =>
        current === identity ? undefined : current,
      );
    }
  }

  const actions: SocialAuthorMenuAction[] = session
    ? [
        {
          id: "mute",
          title:
            muted === undefined
              ? t("post.moderationSettingsUnavailable")
              : muted
                ? t("post.unmuteAuthor")
                : t("post.muteAuthor"),
          icon: "speakerOff",
          attributes: { disabled: muted === undefined || busy },
        },
        { id: "report", title: t("post.reportOnNostr"), icon: "report" },
      ]
    : [];
  return {
    actions,
    label: t("post.moreActions"),
    onSelect(id: string) {
      if (id === "mute") void toggleMute();
      else if (id === "report" && session)
        reportOnNostr(dialog, t, session, { author: publicKey });
    },
    session,
  };
}

function FollowButton({
  publicKey,
  following,
  disabled = false,
  active = true,
  media = false,
  session,
}: FollowProps & { session: SocialSessionHandle | null }) {
  const { t } = useTranslation("social");
  const dialog = useDialog();
  const [busy, setBusy] = useState(false);
  const [followState, setFollowState] = useState({
    observed: following,
    optimistic: following,
  });
  if (following !== followState.observed) {
    setFollowState({ observed: following, optimistic: following });
  }
  const current =
    followState.observed === following ? followState.optimistic : following;
  const [locked, setLocked] = useState(false);
  const [pending, setPending] = useState(false);
  const [pendingState, setPendingState] =
    useState<SocialPublication["state"]>("possibly_published");
  const token = useRef<string | undefined>(undefined);
  const pendingTarget = useRef<boolean | undefined>(undefined);
  const navigation = useSocialNavigation();
  useEffect(() => {
    if (!session) return;
    const activeSession = session;
    if (!active || !pending || !locked || !token.current) return;
    const operationToken = token.current;
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    let attempts = 0;

    async function reconcileFollow() {
      attempts += 1;
      const wanted = pendingTarget.current;
      if (wanted === undefined) return;
      try {
        let receipt = await socialAction(
          activeSession,
          { kind: "publication", token: operationToken },
          controller.signal,
        );
        if (controller.signal.aborted) return;
        // MDK-owned writes have an identity receipt, with no separate event in
        // the Social outbox. Replaying the original intent checks that receipt.
        if (receipt === null) {
          receipt = await socialAction(
            activeSession,
            {
              kind: "follow",
              pubkey: publicKey,
              following: wanted,
              token: operationToken,
            },
            controller.signal,
          );
        }
        if (controller.signal.aborted) return;
        if (receipt === null || confirmed(receipt)) {
          setFollowState({ observed: following, optimistic: wanted });
          token.current = undefined;
          pendingTarget.current = undefined;
          setPending(false);
          setLocked(false);
          return;
        }
        if (receipt?.state === "rejected" || receipt?.state === "cancelled") {
          token.current = undefined;
          pendingTarget.current = undefined;
          setPending(false);
          setLocked(false);
          return;
        }
        if (receipt) setPendingState(receipt.state);
      } catch (error) {
        if (!controller.signal.aborted && definitiveFailure(error)) {
          token.current = undefined;
          pendingTarget.current = undefined;
          setPending(false);
          setLocked(false);
          return;
        }
        // Keep the follow operation locked while its outcome is unknown.
      }
      if (!controller.signal.aborted && attempts < 20)
        timer = setTimeout(() => void reconcileFollow(), 1500);
    }

    timer = setTimeout(() => void reconcileFollow(), 0);
    return () => {
      controller.abort();
      if (timer) clearTimeout(timer);
    };
  }, [active, following, locked, pending, publicKey, session]);
  const next = !current;
  return (
    <View style={styles.followGroup}>
      <Pressable
        accessibilityRole="button"
        accessibilityState={{ disabled: disabled || busy || locked || !active }}
        disabled={disabled || busy || locked || !active || !session}
        onPress={async () => {
          if (!session || busy) return;
          setBusy(true);
          try {
            const operationToken = token.current ?? randomUUID();
            token.current = operationToken;
            const result = await socialAction(session, {
              kind: "follow",
              pubkey: publicKey,
              following: next,
              token: operationToken,
            });
            if (result && uncertain(result)) {
              setLocked(true);
              setPending(true);
              setPendingState(result.state);
              pendingTarget.current = next;
            } else if (result === null || (result && confirmed(result))) {
              token.current = undefined;
              setFollowState({ observed: following, optimistic: next });
            } else {
              token.current = undefined;
              await dialog.show({
                title: t("post.actionFailed"),
                tone: "error",
              });
            }
          } catch (error) {
            if (!definitiveFailure(error)) {
              setLocked(true);
              setPending(true);
              pendingTarget.current = next;
              try {
                const result = token.current
                  ? await socialAction(session, {
                      kind: "publication",
                      token: token.current,
                    })
                  : null;
                if (result) setPendingState(result.state);
              } catch {
                // Keep the original follow token while the result is unknown.
              }
            } else {
              token.current = undefined;
            }
            await dialog.show({ title: t("post.actionFailed"), tone: "error" });
          } finally {
            setBusy(false);
          }
        }}
        style={[
          styles.follow,
          current && styles.following,
          media && styles.mediaFollow,
        ]}
      >
        <Ink
          kind="label"
          numberOfLines={1}
          style={media && styles.mediaFollowText}
        >
          {busy || pending
            ? t("post.saving")
            : t(current ? "post.unfollow" : "post.follow")}
        </Ink>
      </Pressable>
      {pending ? (
        <Pressable accessibilityRole="button" onPress={navigation.publications}>
          <Ink kind="caption" muted>
            {t("post.actionPending", {
              state: t(publicationLabel(pendingState)),
            })}
          </Ink>
        </Pressable>
      ) : null}
    </View>
  );
}

function EngagementPerson({
  publicKey,
  activity,
  onPress,
}: {
  publicKey: string;
  activity?: string;
  onPress: () => void;
}) {
  const { name } = usePersonIdentity(publicKey);
  return (
    <Pressable
      accessibilityRole="button"
      onPress={onPress}
      style={styles.entry}
    >
      <Avatar name={name} publicKey={publicKey} autoLoad={false} size="sm" />
      <View style={styles.entryName}>
        <Ink kind="label" numberOfLines={1}>
          {name}
        </Ink>
        {activity ? (
          <Ink kind="caption" muted>
            {activity}
          </Ink>
        ) : null}
      </View>
    </Pressable>
  );
}

function CountedPostAction({
  icon,
  label,
  count,
  initialCount,
  formats,
  active = false,
  disabled,
  onPress,
  longPressLabel,
  onLongPress,
  media = false,
}: {
  icon: IconName;
  label: string;
  count: number;
  initialCount?: number;
  formats: { full: Intl.NumberFormat; compact: Intl.NumberFormat };
  active?: boolean;
  disabled: boolean;
  onPress: () => void;
  longPressLabel?: string;
  onLongPress?: () => void;
  media?: boolean;
}) {
  const { colors } = useTheme();
  const fullCount = formats.full.format(count);
  const displayCount = count < 1000 ? fullCount : formats.compact.format(count);
  const openDetails =
    longPressLabel && onLongPress
      ? () => {
          tapFeedback();
          onLongPress();
        }
      : undefined;
  const unavailable = disabled && !openDetails;
  const liked = icon === "heart" && active;
  const color = active
    ? media
      ? "#B0C3FF"
      : colors.accent
    : media
      ? colors.onMedia
      : colors.muted;
  const iconColor = liked
    ? media
      ? mediaMaterial.liked
      : colors.liked
    : color;
  const actionColor =
    icon === "heart" && unavailable ? colors.muted : iconColor;
  const countColor =
    liked && media && !unavailable ? colors.onMedia : actionColor;
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={label}
      accessibilityValue={{ text: fullCount }}
      accessibilityState={{ disabled: unavailable, selected: active }}
      accessibilityActions={
        openDetails ? [{ name: "details", label: longPressLabel }] : undefined
      }
      onAccessibilityAction={
        openDetails
          ? (event) => {
              if (event.nativeEvent.actionName === "details") openDetails();
            }
          : undefined
      }
      disabled={unavailable}
      onLongPress={openDetails}
      onPress={
        disabled
          ? undefined
          : () => {
              tapFeedback();
              onPress();
            }
      }
      style={({ pressed }) => [
        styles.countedAction,
        media && styles.mediaCountedAction,
        icon === "heart" && unavailable && styles.unavailableAction,
        pressed && styles.actionPressed,
      ]}
    >
      <Icon
        name={icon}
        size={20}
        color={actionColor}
        weight={liked ? "fill" : undefined}
      />
      {initialCount !== undefined ? (
        <NumberFlow
          value={count}
          initialValue={initialCount}
          format={formats.compact}
          fontSize={13}
          fontWeight="400"
          color={countColor}
          style={styles.actionCount}
        />
      ) : count > 0 ? (
        <Ink
          kind="caption"
          numberOfLines={1}
          style={[styles.actionCount, { color: countColor }]}
        >
          {displayCount}
        </Ink>
      ) : null}
    </Pressable>
  );
}

const styles = StyleSheet.create(({ colors, space }) => ({
  mediaFollow: {
    backgroundColor: "#2B303C",
    borderColor: "transparent",
    borderRadius: 24,
  },
  mediaFollowText: { color: colors.onMedia },
  actions: {
    flexDirection: "row",
    alignItems: "center",
  },
  mediaActions: { gap: space.xs },
  mediaCountedAction: {
    backgroundColor: "rgba(82, 88, 108, 0.52)",
    borderRadius: 24,
    paddingHorizontal: space.xs,
  },
  mediaIconSlot: {
    minWidth: 46,
    alignItems: "center",
    backgroundColor: "rgba(82, 88, 108, 0.52)",
    borderRadius: 24,
  },
  countedAction: {
    flex: 1,
    minWidth: 44,
    minHeight: 46,
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "center",
    gap: space.xs,
  },
  iconSlot: { flex: 1, minWidth: 46, alignItems: "center" },
  actionCount: { flexShrink: 1 },
  actionPressed: { opacity: 0.6 },
  unavailableAction: { opacity: 0.45 },
  overflowButton: {
    width: POST_MENU_SIZE,
    height: POST_MENU_SIZE,
    alignItems: "center",
    justifyContent: "center",
  },
  reactionSummary: {
    flexDirection: "row",
    flexWrap: "wrap",
    gap: space.sm,
    alignItems: "center",
  },
  reactionDetail: { minHeight: 44, minWidth: 44, justifyContent: "center" },
  pollCard: {
    gap: space.xs,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: colors.line,
    borderRadius: 14,
    padding: space.sm,
  },
  choice: {
    minHeight: 44,
    flexDirection: "row",
    alignItems: "center",
    gap: space.sm,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: colors.line,
    borderRadius: 12,
    paddingHorizontal: space.sm,
  },
  choiceSelected: {
    borderColor: colors.accent,
    backgroundColor: colors.selected,
  },
  choiceLabel: { flex: 1 },
  vote: {
    alignSelf: "flex-start",
    minHeight: 44,
    justifyContent: "center",
    paddingHorizontal: space.md,
    backgroundColor: colors.selected,
    borderRadius: 12,
  },
  pending: {
    minHeight: 44,
    flexDirection: "row",
    alignItems: "center",
    gap: space.sm,
    paddingHorizontal: space.sm,
    borderRadius: 12,
    backgroundColor: colors.selected,
  },
  entries: { maxHeight: 420, gap: space.sm },
  entry: {
    minHeight: 44,
    flexDirection: "row",
    alignItems: "center",
    gap: space.sm,
  },
  entryName: { flexShrink: 1 },
  follow: {
    minHeight: 40,
    minWidth: 100,
    alignItems: "center",
    justifyContent: "center",
    borderRadius: 20,
    backgroundColor: colors.accent,
    paddingHorizontal: space.md,
  },
  following: { backgroundColor: colors.selected },
  followGroup: { alignItems: "flex-start", gap: space.xs },
}));
