import { randomUUID } from "expo-crypto";
import { useEffect, useMemo, useRef, useState } from "react";
import { ActivityIndicator, Pressable, ScrollView, View } from "react-native";
import { StyleSheet } from "react-native-unistyles";
import { useTranslation } from "react-i18next";
import {
  GlassSheet,
  GlassSheetContent,
  GlassSheetTitle,
} from "@/components/glassyui/glass-sheet";
import { ActionMenu, type ActionMenuProps } from "@/components/ui/action-menu";
import type { IconName } from "@/components/ui/icon";
import {
  Avatar,
  Icon,
  IconButton,
  Ink,
  tapFeedback,
} from "@/components/ui/kit";
import { useTheme } from "@/theme";
import { useDialog, type DialogAction } from "@/components/ui/dialog";
import {
  socialAction,
  type SocialEngagementDetails,
  type SocialListAddress,
  type SocialPublication,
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

function targetForPost(post: SocialPost): SocialTarget {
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
      "SocialInvalidEvent",
      "SocialInvalidSignature",
      "SocialPublicationConflict",
      "SocialIdentityConflict",
    ].includes(error.code)
  );
}

export function SocialPostInteractions(props: {
  post: SocialPost;
  visible?: boolean;
  allowHideRecommendation?: boolean;
  openThread?: () => void;
  previewReaction: (reaction: { label: string; url: string }) => void;
}) {
  const { session } = useSocialSession();
  return (
    <PostInteractions
      key={`${session?.generation ?? "inactive"}:${props.post.id}`}
      {...props}
      session={session}
    />
  );
}

function PostInteractions({
  post,
  visible = true,
  session,
  allowHideRecommendation,
  openThread,
  previewReaction,
}: {
  post: SocialPost;
  visible?: boolean;
  session: SocialSessionHandle | null;
  allowHideRecommendation?: boolean;
  openThread?: () => void;
  previewReaction: (reaction: { label: string; url: string }) => void;
}) {
  const { t, i18n } = useTranslation("social");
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
  const navigation = useSocialNavigation();
  const [busy, setBusy] = useState(false);
  const [details, setDetails] = useState<SocialEngagementDetails>();
  const [detailsFailed, setDetailsFailed] = useState(false);
  const [detailKind, setDetailKind] = useState<"reactions" | "reposts">();
  const [selected, setSelected] = useState<Set<string>>(() => new Set());
  const [detailsOpen, setDetailsOpen] = useState(false);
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
  const [afterDetailsClose, setAfterDetailsClose] = useState<() => void>();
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
  const observedLike =
    post.engagement.your_reactions.some(({ text }) => text === "❤️") ||
    optimisticActions.has("like");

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

  useEffect(() => {
    if (detailsOpen || !afterDetailsClose) return;
    const timer = setTimeout(() => {
      afterDetailsClose();
      setAfterDetailsClose(undefined);
    }, 280);
    return () => clearTimeout(timer);
  }, [afterDetailsClose, detailsOpen]);

  useEffect(() => () => detailCancellation.current?.abort(), []);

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
    if (!session || lockedActions.has(key) || pendingAction) return null;
    const token = tokens.current.get(key) ?? randomUUID();
    tokens.current.set(key, token);
    try {
      const receipt = await operation(token);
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
      if (definitiveFailure(error)) {
        tokens.current.delete(key);
        throw error;
      }
      setLockedActions((current) => new Set(current).add(key));
      setPendingAction({ key, token, state: "possibly_published" });
      try {
        const receipt = await socialAction(session, {
          kind: "publication",
          token,
        });
        if (receipt) setPendingAction({ key, token, state: receipt.state });
      } catch {
        // Keep the action locked with its original token while the outcome is unknown.
      }
      throw error;
    }
  }

  async function act(work: () => Promise<unknown>, actionKey?: string) {
    if (
      !session ||
      busy ||
      pendingAction ||
      (actionKey && lockedActions.has(actionKey))
    )
      return;
    setBusy(true);
    try {
      await work();
    } catch (error) {
      if (actionKey && !definitiveFailure(error))
        setLockedActions((current) => new Set(current).add(actionKey));
      await dialog.show({
        title: t("post.actionFailed"),
        tone: "error",
      });
    } finally {
      setBusy(false);
    }
  }

  function react(reaction: "like" | "dislike" | "emoji", text?: string) {
    if (!session) return;
    const key = reaction === "like" ? "like" : `reaction:${text ?? reaction}`;
    const label =
      reaction === "like" ? "❤️" : reaction === "dislike" ? "👎" : text;
    if (
      label &&
      post.engagement.your_reactions.some(
        ({ text: current }) => current === label,
      )
    )
      return;
    if (lockedActions.has(key) || optimisticActions.has(key)) return;
    void act(
      () =>
        submitAction(key, (token) =>
          socialAction(session, {
            kind: "react",
            target,
            reaction:
              reaction === "emoji"
                ? { kind: "emoji", text: text ?? "" }
                : { kind: reaction },
            token,
          }),
        ),
      key,
    );
  }

  function repost() {
    if (
      !session ||
      pendingAction ||
      post.engagement.your_repost ||
      lockedActions.has("repost") ||
      optimisticActions.has("repost")
    )
      return;
    void dialog
      .show({
        title: t("post.repostConfirmTitle"),
        actions: [
          { label: t("cancel"), tone: "cancel" },
          {
            label: t("post.repost"),
            tone: "primary",
            run: async (signal) => {
              setBusy(true);
              try {
                await submitAction("repost", (token) =>
                  socialAction(
                    session,
                    { kind: "repost", target, token },
                    signal,
                  ),
                );
              } finally {
                setBusy(false);
              }
            },
          },
        ],
      })
      .catch(() => {});
  }

  function bookmark(privacy: "public" | "private"): Promise<void> {
    if (!session) return Promise.resolve();
    const address: SocialListAddress = { kind: "bookmarks", identifier: null };
    return act(async () => {
      const list = await socialAction(session, {
        kind: "read_list",
        address,
      });
      const entry = entryForPost(post);
      const entries =
        privacy === "public" ? list?.public_entries : list?.private_entries;
      const present =
        entries?.some(
          (candidate) =>
            candidate.kind === entry.kind && candidate.value === entry.value,
        ) ?? false;
      return submitAction(`bookmark:${privacy}`, (token) =>
        socialAction(session, {
          kind: "edit_list",
          address,
          base: list?.event_id ?? null,
          change: { kind: "entry", entry, privacy, present: !present },
          token,
        }),
      );
    }, `bookmark:${privacy}`);
  }

  async function showEngagement(detail: "reactions" | "reposts") {
    if (!session) return;
    setDetailKind(detail);
    setDetails(undefined);
    setDetailsFailed(false);
    setDetailsOpen(true);
    const controller = new AbortController();
    detailCancellation.current?.abort();
    detailCancellation.current = controller;
    try {
      const value = await socialAction(
        session,
        { kind: "engagement", target, detail },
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
      setDetails(undefined);
    }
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
    try {
      const inventory = await browseSocial(session, {
        kind: "lists",
        refresh: false,
      });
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
      await dialog.show({ title: t("post.actionFailed"), tone: "error" });
    }
  }

  async function hideRecommendation() {
    if (!session || !visible || busy || recommendationHidden) return;
    setBusy(true);
    try {
      await socialAction(session, {
        kind: "personalization_hide",
        event_id: post.id,
      });
      setRecommendationHidden(true);
    } catch {
      await dialog.show({ title: t("post.actionFailed"), tone: "error" });
    } finally {
      setBusy(false);
    }
  }

  const canInteract = Boolean(session && visible);
  const canMutate = canInteract && !pendingAction;
  const reposted =
    post.engagement.your_repost || optimisticActions.has("repost");
  const reactionCount = post.engagement.reactions.reduce(
    (sum, item) => sum + item.known_count,
    0,
  );
  const overflow: ActionMenuProps["actions"] = [];
  if (openThread) {
    overflow.push({
      id: "thread",
      title: t("post.openThread"),
      icon: "chat",
    });
  }
  if (canInteract && !busy) {
    overflow.push(
      {
        id: "quote",
        title: t("post.quoteAction"),
        icon: "quote",
      },
      {
        id: "reposts",
        title: t("post.viewReposts"),
        icon: "repeat",
      },
      {
        id: "reactions",
        title: t("post.showReactions"),
        icon: "heart",
      },
    );
    if (allowHideRecommendation && !recommendationHidden) {
      overflow.push({
        id: "hide",
        title: t("post.notInterested"),
        icon: "subtract",
      });
    }
  }
  if (canMutate && !busy) {
    overflow.push({
      id: "emoji",
      title: t("post.addReaction"),
      icon: "emoji",
    });
  }
  function selectPostAction(id: string) {
    if (!overflow.some((action) => action.id === id)) return;
    switch (id) {
      case "thread":
        openThread?.();
        break;
      case "quote":
        navigation.compose("quote", target);
        break;
      case "reposts":
      case "reactions":
        void showEngagement(id);
        break;
      case "hide":
        void hideRecommendation();
        break;
      case "emoji":
        void dialog
          .show({
            title: t("post.addReaction"),
            actions: [
              { label: "😂", onSelect: () => react("emoji", "😂") },
              { label: "🔥", onSelect: () => react("emoji", "🔥") },
              { label: "👏", onSelect: () => react("emoji", "👏") },
              { label: "💡", onSelect: () => react("emoji", "💡") },
              { label: "👎", onSelect: () => react("dislike") },
            ],
          })
          .catch(() => {});
    }
  }
  return (
    <>
      {poll ? (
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
      <View style={styles.actions}>
        <CountedPostAction
          icon="reply"
          label={t("post.replyAction")}
          count={post.engagement.known_replies}
          formats={countFormats}
          disabled={!canInteract || busy}
          onPress={() => navigation.compose("reply", target)}
        />
        <CountedPostAction
          icon="repeat"
          label={t(reposted ? "post.repostedByYou" : "post.repost")}
          count={post.engagement.known_reposts}
          formats={countFormats}
          active={reposted || lockedActions.has("repost")}
          disabled={
            !canMutate || busy || reposted || lockedActions.has("repost")
          }
          onPress={repost}
        />
        <CountedPostAction
          icon="heart"
          label={t("post.like")}
          count={reactionCount}
          formats={countFormats}
          active={observedLike}
          disabled={
            !canMutate || busy || observedLike || lockedActions.has("like")
          }
          onPress={() => react("like")}
        />
        <View style={styles.iconSlot}>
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
          />
        </View>
        {overflow.length ? (
          <ActionMenu
            label={t("post.moreActions")}
            style={styles.iconSlot}
            actions={overflow}
            onSelect={selectPostAction}
          >
            <View style={styles.overflowButton}>
              <Icon name="more" size={20} />
            </View>
          </ActionMenu>
        ) : (
          <View style={styles.iconSlot} />
        )}
      </View>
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
      {post.engagement.scan_limited || post.poll?.scan_limited ? (
        <Ink kind="caption" muted>
          {t("post.engagementPartial")}
        </Ink>
      ) : null}
      <GlassSheet open={detailsOpen} onOpenChange={closeDetails}>
        <GlassSheetContent>
          <GlassSheetTitle>
            {t(
              detailKind === "reactions"
                ? "post.reactions"
                : "post.repostsLabel",
            )}
          </GlassSheetTitle>
          {detailKind === "reposts" && post.engagement.known_quotes > 0 ? (
            <Ink kind="caption" muted>
              {t("post.quotes", { count: post.engagement.known_quotes })}
            </Ink>
          ) : null}
          {detailKind === "reactions" &&
          post.engagement.reactions.length > 0 ? (
            <View style={styles.reactionSummary}>
              {post.engagement.reactions.map(({ reaction, known_count }) => {
                const label =
                  reaction.text + " " + countFormats.full.format(known_count);
                const url = reaction.emoji_url;
                return url ? (
                  <Pressable
                    key={reaction.text + url}
                    accessibilityRole="button"
                    accessibilityLabel={t("post.customReaction", { label })}
                    onPress={() => {
                      setAfterDetailsClose(
                        () => () => previewReaction({ label, url }),
                      );
                      closeDetails(false);
                    }}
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
          {!details ? (
            <Ink muted>
              {t(detailsFailed ? "post.actionFailed" : "post.loading")}
            </Ink>
          ) : (
            <ScrollView style={styles.entries}>
              {details.entries.length ? (
                details.entries.map((entry) => (
                  <Pressable
                    key={entry.event_id}
                    onPress={() => {
                      setAfterDetailsClose(
                        () => () => navigation.onProfile(entry.author),
                      );
                      closeDetails(false);
                    }}
                    style={styles.entry}
                  >
                    <Avatar
                      name={entry.author.slice(0, 12)}
                      publicKey={entry.author}
                      autoLoad={false}
                      size="sm"
                    />
                    <Ink kind="label" numberOfLines={1}>
                      {entry.author.slice(0, 16)}
                    </Ink>
                    {entry.reaction ? (
                      <Ink muted>{entry.reaction.text}</Ink>
                    ) : null}
                  </Pressable>
                ))
              ) : (
                <Ink kind="caption" muted>
                  {t("post.noEngagementDetails")}
                </Ink>
              )}
              {details.scan_limited ? (
                <Ink kind="caption" muted>
                  {t("post.engagementPartial")}
                </Ink>
              ) : null}
            </ScrollView>
          )}
        </GlassSheetContent>
      </GlassSheet>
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

function FollowButton({
  publicKey,
  following,
  disabled = false,
  active = true,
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
        style={[styles.follow, current && styles.following]}
      >
        <Ink kind="label">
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

function CountedPostAction({
  icon,
  label,
  count,
  formats,
  active = false,
  disabled,
  onPress,
}: {
  icon: IconName;
  label: string;
  count: number;
  formats: { full: Intl.NumberFormat; compact: Intl.NumberFormat };
  active?: boolean;
  disabled: boolean;
  onPress: () => void;
}) {
  const { colors } = useTheme();
  const fullCount = formats.full.format(count);
  const displayCount = count < 1000 ? fullCount : formats.compact.format(count);
  const color = active ? colors.accent : colors.muted;
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={label}
      accessibilityValue={{ text: fullCount }}
      accessibilityState={{ disabled, selected: active }}
      disabled={disabled}
      onPress={() => {
        tapFeedback();
        onPress();
      }}
      style={({ pressed }) => [
        styles.countedAction,
        pressed && styles.actionPressed,
      ]}
    >
      <Icon name={icon} size={20} color={color} />
      {count > 0 ? (
        <Ink
          kind="caption"
          numberOfLines={1}
          style={[styles.actionCount, { color }]}
        >
          {displayCount}
        </Ink>
      ) : null}
    </Pressable>
  );
}

const styles = StyleSheet.create(({ colors, space }) => ({
  actions: {
    flexDirection: "row",
    alignItems: "center",
    marginTop: space.xs,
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
  overflowButton: {
    width: 46,
    height: 46,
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
