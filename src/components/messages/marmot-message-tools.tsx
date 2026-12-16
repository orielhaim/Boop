import { locationKind } from "@/core/messaging/special-messages/kinds";
import { recipientAccounts } from "@/core/marmot/outgoing-types";
import { acceptedAttachments } from "@/core/marmot/message-projection";
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { useTranslation } from "react-i18next";
import { AppState, FlatList, ScrollView, View } from "react-native";
import { useNavigation } from "expo-router";
import {
  createConversationSearch,
  visibleSearchResult,
} from "@/core/marmot/conversation-search";
import { useChatClock } from "./chat-mute";
import { StyleSheet } from "react-native-unistyles";
import { useDialog } from "@/components/ui/dialog";
import { Action, Ink, Row } from "@/components/ui/kit";
import {
  type MarmotEditHistory,
  type MarmotMessage,
  type MarmotSearchResult,
  type MarmotUpload,
} from "@/core/marmot/native";
import { namespaces } from "@/i18n";
import { useLocal } from "@/services/local-context";
import { space } from "@/theme";
import { useMarmotError } from "./use-marmot-error";
import { useMarmotWindow } from "./marmot-window";
import type { useMentionMembers } from "./use-mention-members";

export function MentionMember({
  roster,
  query,
  onSelect,
}: {
  roster: ReturnType<typeof useMentionMembers>;
  query: string;
  onSelect(npub: string): void;
}) {
  const { t } = useTranslation(namespaces);
  const { privacy } = useLocal();
  const term = query.trim().toLowerCase();
  const members = (roster.members ?? []).filter(
    ({ self, id, label, npub }) =>
      !self &&
      !privacy.isBlocked(id) &&
      (label.toLowerCase().includes(term) || npub.includes(term)),
  );
  return (
    <View
      accessibilityLabel={t("messages:marmot.mentionSuggestions")}
      style={styles.mentions}
    >
      {roster.failed ? (
        <Action size="sm" onPress={roster.retry}>
          {t("common:retry")}
        </Action>
      ) : roster.members && !members.length ? (
        <Ink style={styles.mentionStatus}>{t("messages:marmot.noResults")}</Ink>
      ) : !roster.members ? (
        <Ink style={styles.mentionStatus}>{t("common:checking")}</Ink>
      ) : null}
      <ScrollView
        keyboardShouldPersistTaps="handled"
        style={styles.mentionResults}
      >
        {members.map(({ id, npub, label }) => (
          <Row
            key={id}
            title={label}
            onPress={() => {
              if (!privacy.isBlocked(id)) onSelect(npub);
            }}
          />
        ))}
      </ScrollView>
    </View>
  );
}

const styles = StyleSheet.create({
  mentions: { marginHorizontal: space.sm },
  mentionResults: { maxHeight: 160 },
  mentionStatus: { padding: space.sm },
});

export function ConversationSearch({
  group,
  query,
  messages,
  onSelect,
}: {
  group: string;
  query: string;
  messages: readonly MarmotMessage[];
  onSelect(id: string, query: string): void;
}) {
  const { t, i18n } = useTranslation(namespaces);
  const {
    privacy,
    chatPreferences,
    isCurrent,
    lock,
    marmotSession,
    marmotChats,
  } = useLocal();
  const navigation = useNavigation();
  const term = query.trim();
  const revision = useSyncExternalStore(
    marmotSession.subscribe,
    marmotSession.revision,
  );
  const search = useMemo(
    () =>
      createConversationSearch(async (before) => {
        if (
          !isCurrent() ||
          !navigation.isFocused() ||
          AppState.currentState !== "active" ||
          lock.getState().locked ||
          revision !== marmotSession.revision()
        )
          throw new Error("AccountClosed");
        return marmotChats.searchConversation(group, term, before);
      }),
    [
      group,
      isCurrent,
      lock,
      marmotSession,
      marmotChats,
      navigation,
      revision,
      term,
    ],
  );
  useEffect(() => {
    if (!term) return;
    const job = setTimeout(() => void search.next(), 220);
    return () => {
      clearTimeout(job);
      search.reset();
    };
  }, [search, term]);
  const result = useSyncExternalStore(search.subscribe, search.snapshot);
  const hidden = useSyncExternalStore(chatPreferences.subscribe, () =>
    chatPreferences.hidden(group),
  );
  const deadlines = useMemo(
    () =>
      result.rows.flatMap((row) =>
        row.expiresAt == null ? [] : [row.expiresAt * 1000],
      ),
    [result.rows],
  );
  const now = useChatClock(deadlines, true);
  const date = useMemo(
    () =>
      new Intl.DateTimeFormat(i18n.language, {
        dateStyle: "medium",
        timeStyle: "short",
      }),
    [i18n.language],
  );
  if (!term) return null;

  const excluded = new Set(hidden);
  for (const message of messages) {
    if (message.deleted || message.invalidationStatus) excluded.add(message.id);
  }
  const visible = result.rows.filter((row) =>
    visibleSearchResult(row, now, excluded, privacy.isBlocked),
  );
  function select(row: MarmotSearchResult, pressedAt: number) {
    if (
      !isCurrent() ||
      !navigation.isFocused() ||
      AppState.currentState !== "active" ||
      lock.getState().locked ||
      revision !== marmotSession.revision() ||
      chatPreferences.hidden(group).includes(row.id) ||
      !visibleSearchResult(row, pressedAt, excluded, privacy.isBlocked)
    )
      return;
    onSelect(row.id, term);
  }
  return (
    <FlatList
      data={visible}
      keyboardShouldPersistTaps="handled"
      style={{ maxHeight: 240 }}
      initialNumToRender={6}
      keyExtractor={(row) => row.id}
      renderItem={({ item }) => (
        <Row
          title={
            item.text.trim().slice(0, 140) || t("messages:marmot.mediaAndFiles")
          }
          detail={date.format(item.sentAt * 1000)}
          onPress={() => select(item, Date.now())}
        />
      )}
      ListEmptyComponent={
        result.status === "ready" && !result.next ? (
          <Ink accessibilityLiveRegion="polite">
            {t("messages:marmot.noResults")}
          </Ink>
        ) : undefined
      }
      ListFooterComponent={
        result.status === "failed" ? (
          <View>
            <Ink accessibilityLiveRegion="polite">
              {t("messages:marmot.operationError")}
            </Ink>
            <Action size="sm" onPress={() => void search.next()}>
              {t("common:retry")}
            </Action>
          </View>
        ) : result.status === "loading" ? (
          <Ink accessibilityLiveRegion="polite">{t("common:checking")}</Ink>
        ) : result.next ? (
          <Action size="sm" onPress={() => void search.next()}>
            {t("messages:marmot.loadMore")}
          </Action>
        ) : undefined
      }
    />
  );
}

export function MessageEditHistory({
  group,
  message,
  onClose,
}: {
  group: string;
  message: string;
  onClose(): void;
}) {
  const { t } = useTranslation(namespaces);
  const dialog = useDialog();
  const { marmotChats } = useLocal();
  const [history, setHistory] = useState<MarmotEditHistory>();
  const [busy, setBusy] = useState(false);
  const load = useCallback(
    async (before?: { id: string; at: number }) => {
      setBusy(true);
      try {
        const page = await marmotChats.editHistory(group, message, before);
        setHistory((old) => ({
          versions:
            before && old ? [...old.versions, ...page.versions] : page.versions,
          more: page.more,
        }));
      } catch {
        dialog.show({
          title: t("messages:editHistoryUnavailable"),
          tone: "error",
        });
      } finally {
        setBusy(false);
      }
    },
    [dialog, group, message, t, marmotChats],
  );
  useEffect(() => {
    let active = true;
    void marmotChats
      .editHistory(group, message)
      .then((page) => {
        if (active) setHistory(page);
      })
      .catch(() => {
        if (active)
          dialog.show({
            title: t("messages:editHistoryUnavailable"),
            tone: "error",
          });
      });
    return () => {
      active = false;
    };
  }, [dialog, group, message, t, marmotChats]);
  const oldest = history?.versions.at(-1);
  return (
    <View style={{ padding: space.sm }}>
      <Ink kind="title">{t("messages:editHistory")}</Ink>
      <ScrollView style={{ maxHeight: 240 }}>
        {history?.versions.map((version) => (
          <View key={version.id} style={{ marginBottom: space.sm }}>
            <Ink kind="caption">
              {new Date(version.at * 1_000).toLocaleString()}
            </Ink>
            <Ink>{version.text}</Ink>
          </View>
        ))}
      </ScrollView>
      {history?.more && oldest && (
        <Action size="sm" disabled={busy} onPress={() => void load(oldest)}>
          {t("messages:marmot.loadMore")}
        </Action>
      )}
      <Action size="sm" onPress={onClose}>
        {t("common:close")}
      </Action>
    </View>
  );
}

export function ForwardMessage({
  group,
  row,
  onlyAttachment,
  canDispatch,
  onClose,
}: {
  group: string;
  row: MarmotMessage;
  onlyAttachment?: number;
  canDispatch(): boolean;
  onClose(): void;
}) {
  const { t } = useTranslation(namespaces);
  const dialog = useDialog();
  const { identity, privacy, outgoingMessages, marmotChats, marmotMedia } =
    useLocal();
  const open = marmotChats.openInbox;
  const { snapshot, window, error } = useMarmotWindow(open);
  const [busy, setBusy] = useState(false);
  const translateError = useMarmotError();
  const attempt = useRef<AbortController>(undefined);
  useEffect(() => () => attempt.current?.abort(), []);
  async function send(destination: string, peer: string | null | undefined) {
    if (
      attempt.current ||
      busy ||
      !canDispatch() ||
      privacy.isBlocked(row.sender) ||
      (peer && privacy.isBlocked(peer))
    )
      return;
    const abort = new AbortController();
    attempt.current = abort;
    setBusy(true);
    const leases: string[] = [];
    try {
      const details = await marmotChats.groupAccess(
        destination,
        row.eventKind === locationKind,
      );
      if (
        details.membership !== "member" ||
        details.pendingInvitation ||
        details.unrecoverable ||
        details.pendingLeave ||
        details.disbanding ||
        abort.signal.aborted ||
        privacy.isBlocked(row.sender) ||
        (peer && privacy.isBlocked(peer)) ||
        !canDispatch()
      )
        return;
      if (row.attachments.length && row.sourceId) {
        const files: MarmotUpload[] = [];
        const attachments = acceptedAttachments(row).filter(
          (item) => onlyAttachment == null || item.index === onlyAttachment,
        );
        if (!attachments.length) throw new Error("MediaUnavailable");
        for (const item of attachments) {
          if (!canDispatch() || privacy.isBlocked(row.sender)) return;
          const file = await marmotMedia.openAttachment(
            group,
            row.id,
            row.sourceId,
            item.index,
          );
          if (!file) {
            dialog.show({ title: t("messages:marmot.downloadToForward") });
            return;
          }
          leases.push(file.lease);
          files.push({
            path: file.path,
            name: file.name,
            type: file.type,
            dimensions: item.dimensions ?? undefined,
            thumbhash: item.thumbhash ?? undefined,
            duration: item.duration == null ? undefined : String(item.duration),
            waveform: item.waveform?.join(","),
            presentation: item.round
              ? ("round" as const)
              : item.voice
                ? ("voice" as const)
                : undefined,
          });
        }
        if (
          canDispatch() &&
          !privacy.isBlocked(row.sender) &&
          !abort.signal.aborted
        )
          await outgoingMessages.enqueue(destination, {
            kind: "media",
            files,
            caption: onlyAttachment == null ? row.text || null : null,
            reply: null,
            peer: peer ?? undefined,
            sourcePeer: row.sender,
          });
      } else if (onlyAttachment != null) {
        throw new Error("MediaUnavailable");
      } else if (row.eventKind === locationKind) {
        await outgoingMessages.enqueue(destination, {
          kind: "location",
          recipients: recipientAccounts(identity.publicKey, details.members),
          body: row.text,
          reply: null,
          peer: peer ?? undefined,
          sourcePeer: row.sender,
        });
      } else if (row.eventKind === 9 || row.eventKind === 1111) {
        await outgoingMessages.enqueue(destination, {
          kind: "text",
          text: row.text,
          reply: null,
          peer: peer ?? undefined,
          sourcePeer: row.sender,
        });
      } else {
        return;
      }
      onClose();
    } catch (reason) {
      if (!abort.signal.aborted)
        dialog.show({ title: translateError(reason), tone: "error" });
    } finally {
      await Promise.allSettled(
        leases.map((lease) => marmotMedia.releaseAttachment(lease)),
      );
      if (attempt.current === abort) attempt.current = undefined;
      setBusy(false);
    }
  }
  return (
    <View style={{ padding: space.sm }}>
      <Ink kind="title">{t("messages:marmot.forwardTo")}</Ink>
      {error && <Ink>{t("messages:marmot.accountError")}</Ink>}
      <ScrollView style={{ maxHeight: 240 }}>
        {snapshot?.rows
          .filter(
            (chat) =>
              chat.id !== group &&
              !chat.invited &&
              chat.membership === "member" &&
              !(chat.peer && privacy.isBlocked(chat.peer)),
          )
          .map((chat) => (
            <Action
              size="sm"
              disabled={busy}
              key={chat.id}
              onPress={() => void send(chat.id, chat.peer)}
            >
              {chat.title || chat.peer || t("messages:marmot.group")}
            </Action>
          ))}
      </ScrollView>
      {snapshot?.hasMoreAfter && (
        <Action
          size="sm"
          onPress={() => void window?.page("forward").catch(() => undefined)}
        >
          {t("messages:marmot.loadMore")}
        </Action>
      )}
      <Action size="sm" onPress={onClose}>
        {t("common:close")}
      </Action>
    </View>
  );
}
