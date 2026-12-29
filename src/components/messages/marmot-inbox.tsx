import {
  ExternalTreeInvites,
  useExternalTreeInvites,
} from "./external-tree-invites";
import { HistoryNotice } from "./history-notice";
import { DownloadsIndicator } from "@/components/downloads/indicator";
import { CountBadge } from "@/components/kinetik/count-badge";
import { LoadingSkeleton } from "@/components/ui/loading-skeleton";
import { ScreenHeader } from "@/components/navigation/screen-header";
import {
  ChatList,
  ChatListCell,
  type ChatListCellProps,
  type ChatListItem,
} from "@kesha-antonov/react-native-chat";
import { router, useIsFocused, useNavigation } from "expo-router";
import {
  useCallback,
  useLayoutEffect,
  useDeferredValue,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { useTranslation } from "react-i18next";
import { Platform, Pressable, View } from "react-native";
import { StyleSheet } from "react-native-unistyles";
import { useBlankStackStore } from "react-native-screen-transitions";
import {
  Empty,
  Action,
  Icon,
  IconButton,
  Ink,
  Screen,
} from "@/components/ui/kit";
import { useTabBarClearance } from "@/components/ui/tab-bar-insets";
import { RelayConfigurationNotice } from "@/components/ui/relay-configuration-notice";
import { useTabFabVisibility } from "@/components/navigation/tab-fab-visibility";
import { useIdentitySheet } from "@/components/people/identity-sheet";
import { usePresentedPerson } from "@/components/people/use-person";
import { toNpub } from "@/core/identity/keys";
import { isChatMuted } from "@/core/marmot/chat-mute";
import type { MarmotChatRow } from "@/core/marmot/native";
import { presentChatPreview } from "@/core/marmot/chat-preview";
import {
  hasMention,
  quoteText,
  type Content,
} from "@/core/marmot/message-content";
import { projectMentions } from "@/core/messaging/mentions";
import { useContactDirectory } from "@/db/contacts";
import { namespaces } from "@/i18n";
import { useDialog } from "@/components/ui/dialog";
import { useLocal } from "@/services/local-context";
import { space, useTheme } from "@/theme";
import { useChatAppearance } from "./appearance";
import { useChatClock, useChatNotifications } from "./chat-mute";
import { EmptyInbox } from "./empty-inbox";
import { useMarmotChatLists } from "./marmot-chat-lists";
import { useAccountMarmotWindow } from "./marmot-window";
import { usePreparedGroupAvatar } from "./use-prepared-group-avatar";
import { useMentionMembers } from "./use-mention-members";

export function conversationRoute(
  group: string,
  view?: "details" | "edit" | "call" | "search",
) {
  return {
    pathname: "/chat/[key]" as const,
    params: { key: `marmot-${group}`, ...(view ? { view } : {}) },
  };
}

type ChatRow = ChatListItem & {
  id: string;
  peer?: string;
  avatarAsset?: MarmotChatRow["avatarAsset"];
  emptyPreview?: string;
  previewContent?: Content | null;
  activity?: Extract<
    ReturnType<typeof presentChatPreview>,
    { kind: "activity" }
  >;
};

function asChat(
  row: MarmotChatRow,
  fallback: string,
  invitationTitle: string,
  preview: ReturnType<typeof presentChatPreview>,
  now: number,
  emptyPreview?: string,
): ChatRow {
  const activity = preview?.kind === "activity" ? preview : undefined;
  const message = row.preview;
  return {
    id: row.id,
    title: row.invited
      ? invitationTitle
      : row.title ||
        (row.peer ? `${toNpub(row.peer).slice(0, 15)}…` : fallback),
    kind: row.kind === "group" ? "group" : "private",
    peer:
      !row.invited && row.kind === "direct"
        ? (row.peer ?? undefined)
        : undefined,
    avatarAsset:
      row.kind === "group" && !row.invited && row.membership === "member"
        ? row.avatarAsset
        : undefined,
    isArchived: row.archived,
    isMuted: isChatMuted(row, now),
    isPinned: row.pinned,
    unreadCount: Math.max(row.unread, row.manualUnread ? 1 : 0),
    draft: row.invited ? undefined : (row.draft ?? undefined),
    emptyPreview,
    activity,
    previewContent:
      preview?.kind === "text" ||
      (activity?.detail && activity.detail === message?.text?.trim())
        ? message?.content
        : undefined,
    lastMessage:
      row.invited || !preview || !message
        ? undefined
        : {
            _id: message.id,
            text:
              preview.kind === "text" ? preview.text : (preview.detail ?? ""),
            createdAt: row.updatedAt * 1_000,
            system: activity?.system,
            pending: message.delivery === "pending",
            isFailed: message.delivery === "failed",
            user: {
              _id: message.sender,
              name: message.senderName ?? undefined,
            },
          },
  };
}

export function MarmotInbox({
  invitations = false,
}: {
  invitations?: boolean;
}) {
  const { t } = useTranslation(namespaces);
  const dialog = useDialog();
  const chooseMuteDuration = useChatNotifications();
  const { identity, privacy, chatPreferences, conversations, marmotChats } =
    useLocal();
  const { byKey: contacts } = useContactDirectory(invitations);
  const focused = useIsFocused();
  const navigation = useNavigation();
  const messengerKey = useBlankStackStore((stack) => stack.navigatorKey);
  const setChatsFabVisible = useTabFabVisibility()?.setChatsVisible;
  const showIdentitySheet = useIdentitySheet();
  const visibility = useSyncExternalStore(
    privacy.subscribe,
    privacy.inboxFilter,
  );
  const hidden = useSyncExternalStore(
    chatPreferences.subscribe,
    chatPreferences.hiddenSnapshot,
  );
  const cacheRevision = useSyncExternalStore(
    conversations.subscribe,
    conversations.revision,
  );
  const kit = useChatAppearance();
  const dockClearance = useTabBarClearance();
  const [archived, setArchived] = useState(false);
  const [search, setSearch] = useState<string | null>(null);
  const term = useDeferredValue(search)?.trim();
  const {
    inbox,
    inboxEmpty,
    archive,
    invitations: pending,
    inviters,
  } = useMarmotChatLists();
  const openSearch = useCallback(
    () =>
      marmotChats.openChatList(archived ? "archived" : "chats", {
        search: term,
      }),
    [archived, term, marmotChats],
  );
  const results = useAccountMarmotWindow(
    openSearch,
    !invitations && Boolean(term),
  );
  const { snapshot, window, error, retry } = invitations
    ? pending
    : term
      ? results
      : archived
        ? archive
        : inbox;
  const rows = useMemo(() => {
    const primary = snapshot?.rows ?? [];
    const extra =
      !archived && !invitations && !term ? archive.snapshot?.rows : undefined;
    return extra?.length ? [...primary, ...extra] : primary;
  }, [archive.snapshot?.rows, archived, invitations, snapshot?.rows, term]);
  const deadlines = useMemo(
    () =>
      rows.flatMap(({ preview, mutedUntilMs }) => [
        ...(preview?.expiresAt == null ? [] : [preview.expiresAt * 1000]),
        ...(mutedUntilMs == null ? [] : [mutedUntilMs]),
      ]),
    [rows],
  );
  const now = useChatClock(deadlines, focused);
  const details = useSyncExternalStore(inviters.subscribe, inviters.snapshot);
  const requests = useMemo(() => {
    const allowed = new Map<MarmotChatRow, string>();
    let loading = false;
    let failed = false;
    for (const row of pending.snapshot?.rows ?? []) {
      if (!row.invited) continue;
      const entry = details.get(row);
      if (entry?.failed) failed = true;
      else if (!entry?.result) loading = true;
      const inviter = entry?.result?.inviter;
      if (!inviter) continue;
      if (visibility.showInvitation(inviter)) allowed.set(row, inviter);
    }
    return { allowed, loading, failed };
  }, [details, pending.snapshot?.rows, visibility]);
  const external = useExternalTreeInvites();
  const invitationCount = requests.allowed.size + external.rows.length;
  const invitationBadge = new Intl.NumberFormat(kit.locale).format(
    invitationCount,
  );
  const fallback = t("messages:marmot.group");
  const invitationTitle = t("messages:marmot.inviteRequired");
  const chats = useMemo(
    () =>
      rows
        .filter((row) =>
          row.invited
            ? invitations && requests.allowed.has(row)
            : row.kind !== "direct" ||
              !row.peer ||
              !visibility.isBlocked(row.peer),
        )
        .map((row) => {
          const preview =
            (row.preview?.sender && visibility.isBlocked(row.preview.sender)) ||
            (row.preview?.id && hidden.get(row.id)?.includes(row.preview.id))
              ? undefined
              : row.preview?.expiresAt != null &&
                  row.preview.expiresAt * 1000 <= now
                ? undefined
                : row.preview && presentChatPreview(row.preview);
          if (row.invited) {
            const inviter = requests.allowed.get(row);
            if (inviter) {
              const name =
                contacts.get(inviter)?.name ||
                toNpub(inviter).slice(0, 16) + "…";
              return asChat(
                row,
                fallback,
                row.title || t("messages:marmot.invitedBy", { name }),
                undefined,
                now,
              );
            }
          }
          const emptyPreview =
            !row.invited &&
            row.membership === "member" &&
            row.kind !== "unknown" &&
            row.previewSelection === "empty"
              ? t("messages:sayHello")
              : undefined;
          return asChat(
            row,
            fallback,
            invitationTitle,
            preview ?? undefined,
            now,
            emptyPreview,
          );
        }),
    [
      contacts,
      fallback,
      hidden,
      invitationTitle,
      invitations,
      now,
      requests.allowed,
      rows,
      t,
      visibility,
    ],
  );
  const showEmptyInbox =
    inboxEmpty && !search && !term && !archived && !invitations;
  const [selecting, setSelecting] = useState(false);
  useLayoutEffect(() => {
    if (!invitations) setChatsFabVisible?.(!archived && !selecting);
  }, [archived, invitations, selecting, setChatsFabVisible]);
  const emptyInbox = showEmptyInbox ? (
    <EmptyInbox
      title={t("messages:inboxEmpty")}
      detail={t("messages:startHint")}
      actionLabel={kit.labels.chatListNewChat}
      focused={focused}
      onAction={() => showIdentitySheet("newConversation")}
    />
  ) : undefined;
  const paging = useRef<typeof window>(undefined);
  const [pageFailure, setPageFailure] = useState<typeof window>();
  const page = (manual = false) => {
    if (
      !window ||
      !snapshot?.hasMoreAfter ||
      paging.current === window ||
      (!manual && pageFailure === window)
    )
      return;
    paging.current = window;
    setPageFailure(undefined);
    void window
      .page("forward")
      .catch(() => {
        if (paging.current === window) setPageFailure(window);
      })
      .finally(() => {
        if (paging.current === window) paging.current = undefined;
      });
  };

  function update(task: Promise<unknown>) {
    void task.catch(() =>
      dialog.show({
        title: t("messages:updateConversationsError"),
        tone: "error",
      }),
    );
  }

  const [visibleRows, setVisibleRows] = useState(new Set<string>());
  const onViewableItemsChanged = useCallback(
    ({
      viewableItems,
    }: {
      viewableItems: { item: ChatRow; isViewable: boolean }[];
    }) => {
      const next = new Set(
        viewableItems
          .filter(({ isViewable }) => isViewable)
          .map(({ item }) => item.id),
      );
      setVisibleRows((previous) =>
        next.size === previous.size && [...next].every((id) => previous.has(id))
          ? previous
          : next,
      );
    },
    [],
  );
  const exposed = useBlankStackStore(
    (stack) => stack.routes.at(-1)?.name === "(tabs)",
  );
  // Wait for the outgoing chat to finish painting. Starting a second Chat
  // tree during the pop competes with the next row press.
  const canPrepare = focused && exposed && !invitations;
  const warmCandidate = useSyncExternalStore(conversations.subscribe, () => {
    if (Platform.OS === "web" || !canPrepare || term || archived) return;
    return snapshot?.rows.find(
      (row) =>
        visibleRows.has(row.id) &&
        !row.invited &&
        row.membership === "member" &&
        (!row.peer || !visibility.isBlocked(row.peer)) &&
        conversations.get(row.id)?.snapshot,
    )?.id;
  });
  useEffect(() => {
    if (!warmCandidate) return;
    const idle = requestIdleCallback(() => {
      if (
        navigation.isFocused() &&
        conversations.canPrefetch() &&
        conversations.get(warmCandidate)?.snapshot
      )
        router.prefetch(conversationRoute(warmCandidate));
    });
    return () => cancelIdleCallback(idle);
  }, [conversations, navigation, warmCandidate]);
  useEffect(() => {
    if (!canPrepare) return;
    conversations.setBrowsing(true);
    return () => conversations.setBrowsing(false);
  }, [canPrepare, conversations]);
  useEffect(() => {
    if (!canPrepare || !snapshot) return;
    conversations.candidates(
      snapshot.rows.filter(
        (row) =>
          !row.invited &&
          row.membership === "member" &&
          (!row.peer || !visibility.isBlocked(row.peer)),
      ),
      visibleRows,
    );
  }, [
    cacheRevision,
    canPrepare,
    conversations,
    visibility,
    snapshot,
    visibleRows,
  ]);

  return (
    <Screen
      tab={!invitations}
      topInset={false}
      scroll={false}
      navigationHeader={
        invitations ? (
          <ScreenHeader title={t("messages:marmot.invitations")} />
        ) : undefined
      }
    >
      {!invitations && <RelayConfigurationNotice feature="chats" />}
      {!invitations && !archived && search === null && <HistoryNotice />}
      <ChatList<ChatRow>
        {...kit}
        labels={{
          ...kit.labels,
          actionPin: t("messages:pinChats"),
          actionUnpin: t("messages:unpinChats"),
        }}
        chats={chats}
        user={{ _id: identity.publicKey }}
        isTopInsetApplied={!invitations}
        isSortEnabled={false}
        isSearchEnabled={!invitations}
        renderHeaderRight={
          invitations || archived
            ? undefined
            : () => (
                <View
                  style={{
                    flexDirection: "row",
                    alignItems: "center",
                    gap: space.xs,
                  }}
                >
                  <IconButton
                    tone="plain"
                    icon="media"
                    label={t("messages:sharedMedia.title")}
                    onPress={() => router.push("/shared-media")}
                  />
                  <DownloadsIndicator />
                </View>
              )
        }
        filterChat={() => true}
        onSearchChange={setSearch}
        dateFormat={kit.locale === "he" ? "D.M.YY" : undefined}
        renderChat={(props) => (
          <MarmotChatCell {...props} visible={visibleRows.has(props.chat.id)} />
        )}
        renderEmpty={(searching) =>
          !snapshot || (invitations && requests.loading) ? (
            error ? (
              <View style={styles.syncStatus}>
                <Ink kind="caption" muted accessibilityLiveRegion="polite">
                  {t("messages:marmot.accountError")}
                </Ink>
                <Action size="sm" variant="soft" onPress={retry}>
                  {t("common:retry")}
                </Action>
              </View>
            ) : (
              <ChatSyncNotice />
            )
          ) : invitations &&
            (requests.failed ||
              external.rows.length > 0 ||
              external.error) ? null : !searching && emptyInbox ? (
            emptyInbox
          ) : (
            <View style={styles.empty}>
              <Empty
                compact
                icon="chat"
                title={
                  searching
                    ? kit.labels.chatListNoResults
                    : invitations
                      ? t("messages:marmot.noInvitations")
                      : archived
                        ? t("messages:noArchived")
                        : kit.labels.chatListEmpty
                }
                detail={
                  searching || invitations || archived
                    ? ""
                    : t("messages:startHint")
                }
              />
            </View>
          )
        }
        isArchiveOpen={archived}
        onArchiveOpenChange={setArchived}
        onPressChat={(row) => {
          conversations.noteNavigation(row.id);
          const href = conversationRoute(row.id);
          if (Platform.OS === "web") router.push(href);
          else
            navigation.dispatchSync({
              type: "PUSH",
              target: messengerKey,
              payload: { name: "chat/[key]", params: href.params },
            });
        }}
        title={
          invitations ? t("messages:marmot.invitations") : t("common:chats")
        }
        onSelectionModeChange={setSelecting}
        onPinChats={
          invitations
            ? undefined
            : (selection, pinned) =>
                update(
                  marmotChats.setPinned(
                    selection.map(({ id }) => id),
                    pinned,
                  ),
                )
        }
        onReorderPinnedChats={
          invitations || archived || search !== null
            ? undefined
            : (order) => update(marmotChats.reorderPinnedChats(order))
        }
        onMuteChats={
          invitations
            ? undefined
            : (selection, muted) => {
                if (muted) chooseMuteDuration(selection.map(({ id }) => id));
                else
                  update(
                    Promise.all(
                      selection.map(({ id }) => marmotChats.clearChatMuted(id)),
                    ),
                  );
              }
        }
        onArchiveChats={
          invitations
            ? undefined
            : (selection, value) =>
                update(
                  Promise.all(
                    selection.map(({ id }) =>
                      marmotChats.setArchived(id, value),
                    ),
                  ),
                )
        }
        listProps={{
          onViewableItemsChanged,
          contentContainerStyle: invitations
            ? undefined
            : [
                { paddingBottom: 88 + dockClearance },
                showEmptyInbox && styles.grow,
              ],
          // Chat Kit inserts a synthetic Archive row when only archived chats exist.
          ListFooterComponent:
            window && pageFailure === window ? (
              <Action size="sm" variant="soft" onPress={() => page(true)}>
                {t("common:retry")}
              </Action>
            ) : chats.length > 0 ? (
              emptyInbox
            ) : undefined,
          ListFooterComponentStyle:
            emptyInbox && chats.length > 0 ? styles.grow : undefined,
          onEndReached: () => page(),
          ListHeaderComponent: (
            <>
              {invitations && <ExternalTreeInvites requests={external} />}
              {(requests.failed ||
                (!invitations && (pending.error || external.error))) &&
              (invitations || !invitationCount) &&
              !archived &&
              search === null ? (
                <View style={styles.syncStatus}>
                  <Ink kind="caption" accessibilityLiveRegion="polite">
                    {t("messages:marmot.invitationReadFailed")}
                  </Ink>
                  <Action
                    size="sm"
                    variant="soft"
                    onPress={
                      pending.error
                        ? pending.retry
                        : external.error
                          ? external.refresh
                          : inviters.retry
                    }
                  >
                    {t("common:retry")}
                  </Action>
                </View>
              ) : !invitations &&
                !archived &&
                search === null &&
                invitationCount > 0 ? (
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel={t("messages:marmot.invitations")}
                  accessibilityValue={{ text: invitationBadge }}
                  onPress={() => router.push("/requests")}
                  style={({ pressed }) => [
                    styles.invitationRow,
                    {
                      direction: kit.rtl ? "rtl" : "ltr",
                      backgroundColor: pressed
                        ? kit.colors.selected
                        : undefined,
                    },
                  ]}
                >
                  <View
                    style={[
                      styles.invitationIcon,
                      { backgroundColor: kit.colors.selected },
                    ]}
                  >
                    <Icon
                      name="invitations"
                      size={24}
                      color={kit.colors.accent}
                    />
                  </View>
                  <View
                    style={[
                      styles.invitationContent,
                      { borderBottomColor: kit.colors.line },
                    ]}
                  >
                    <Ink
                      kind="label"
                      numberOfLines={1}
                      style={styles.invitationTitle}
                    >
                      {t("messages:marmot.invitations")}
                    </Ink>
                    <CountBadge count={invitationCount} tone="accent" />
                  </View>
                </Pressable>
              ) : undefined}
            </>
          ),
        }}
      />
    </Screen>
  );
}

function ChatSyncNotice() {
  const { t } = useTranslation("messenger");
  const [visible, setVisible] = useState(false);
  useEffect(() => {
    const timer = setTimeout(() => setVisible(true), 500);
    return () => clearTimeout(timer);
  }, []);
  return visible ? (
    <LoadingSkeleton layout="chats" label={t("syncingChats")} />
  ) : null;
}

function MarmotChatCell({
  visible,
  ...props
}: ChatListCellProps<ChatRow> & { visible: boolean }) {
  const { t, i18n } = useTranslation(namespaces);
  const { colors } = useTheme();
  const { name, photo: avatar } = usePresentedPerson(
    props.chat.peer ?? "",
    props.chat.title,
    visible,
  );
  const groupAvatar = usePreparedGroupAvatar(props.chat.avatarAsset, visible);
  const { activity, draft, lastMessage, previewContent } = props.chat;
  const mentions = /(?:nostr:|@)npub1/i;
  const { members } = useMentionMembers(
    props.chat.id,
    visible &&
      props.chat.kind === "group" &&
      (mentions.test(draft ?? "") ||
        Boolean(previewContent && hasMention(previewContent))),
  );
  const names = useMemo(
    () => new Map(members?.map((member) => [member.npub, member.label])),
    [members],
  );
  const detail =
    lastMessage &&
    (previewContent
      ? quoteText(previewContent, lastMessage.text, names)
      : lastMessage.text);
  const activityLabel = activity && t(activity.label);
  const label =
    activityLabel && activity?.count && activity.count > 1
      ? t("messages:chatPreview.count", {
          type: activityLabel,
          countText: new Intl.NumberFormat(i18n.resolvedLanguage).format(
            activity.count,
          ),
        })
      : activityLabel;
  const text =
    label && detail
      ? t("messages:chatPreview.detail", { type: label, detail })
      : (label ?? detail ?? "");
  return (
    <ChatListCell
      {...props}
      renderUnreadCount={(count) => (
        <CountBadge
          count={count}
          tone={props.chat.isMuted ? "muted" : "danger"}
        />
      )}
      chat={{
        ...props.chat,
        avatar: avatar ?? groupAvatar,
        avatarId: props.chat.peer ?? props.chat.id,
        title: props.chat.peer ? name : props.chat.title,
        draft: draft && projectMentions(draft, names).text,
        lastMessage: lastMessage && { ...lastMessage, text },
      }}
      renderPreview={(content) =>
        lastMessage ? (
          <>
            {activity && (
              <View style={styles.previewIcon}>
                <Icon name={activity.icon} size={15} color={colors.muted} />
              </View>
            )}
            {content}
          </>
        ) : (
          <Ink muted numberOfLines={1}>
            {props.chat.emptyPreview}
          </Ink>
        )
      }
    />
  );
}

const styles = StyleSheet.create({
  previewIcon: { marginEnd: space.xs },
  grow: { flexGrow: 1 },
  empty: { padding: space.xl },
  syncStatus: {
    alignItems: "center",
    gap: space.sm,
    padding: space.lg,
  },
  invitationRow: {
    minHeight: 70,
    flexDirection: "row",
    alignItems: "center",
    gap: 9,
    paddingStart: 11,
  },
  invitationIcon: {
    width: 52,
    height: 52,
    borderRadius: 26,
    alignItems: "center",
    justifyContent: "center",
  },
  invitationContent: {
    flex: 1,
    alignSelf: "stretch",
    flexDirection: "row",
    alignItems: "center",
    gap: space.sm,
    paddingStart: 4,
    paddingEnd: 15,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  invitationTitle: { flex: 1, fontSize: 16, fontWeight: "500" },
});
