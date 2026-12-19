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
  mergeContactResults,
  visibleSearchResult,
} from "@/core/marmot/conversation-search";
import { contactPrefix, contactIdentity } from "@/core/marmot/contact-share";
import { useContactDirectory } from "@/db/contacts";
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
import {
  recipientDestination,
  type ConversationRecipient,
} from "@/core/marmot/recipients";
import {
  ConversationRecipientList,
  ConversationRecipientSheet,
} from "./conversation-recipient-sheet";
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
    profiles,
    isCurrent,
    lock,
    marmotSession,
    marmotChats,
  } = useLocal();
  const navigation = useNavigation();
  const term = query.trim();
  const { byKey } = useContactDirectory();
  const summary = t("messages:sharedContact");
  const contactLabel = t("messages:chatPreview.contact");
  // Resolve each hit against cached account data, even if the card is outside
  // the current timeline window. Paging or a receipt must not reset a search.
  const matches = useCallback(
    (key: string) => {
      if (privacy.isBlocked(key)) return false;
      const needle = term.toLowerCase();
      const profile = profiles.profile(key);
      return [
        summary,
        contactLabel,
        key,
        byKey.get(key)?.name,
        profile?.name,
        profile?.handle,
      ].some((value) => value?.toLowerCase().includes(needle));
    },
    [byKey, privacy, profiles, summary, contactLabel, term],
  );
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
        const page = marmotChats.searchConversation(group, term, before);
        const [text, shares] = await Promise.all([
          page,
          marmotChats.searchConversation(group, contactPrefix, before),
        ]);
        return mergeContactResults(text, shares, matches);
      }),
    [
      group,
      isCurrent,
      lock,
      marmotSession,
      marmotChats,
      matches,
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

  function title(row: MarmotSearchResult) {
    const key = contactIdentity(row.text);
    if (!key)
      return (
        row.text.trim().slice(0, 140) || t("messages:marmot.mediaAndFiles")
      );
    if (privacy.isBlocked(key)) return t("contacts:unavailable");
    const name = byKey.get(key)?.name || profiles.profile(key)?.name;
    return name
      ? t("messages:chatPreview.detail", { type: contactLabel, detail: name })
      : summary;
  }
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
          title={title(item)}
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
            <Ink>
              {contactIdentity(version.text)
                ? t("messages:sharedContact")
                : version.text}
            </Ink>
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
  const {
    identity,
    privacy,
    outgoingMessages,
    marmotChats,
    marmotMedia,
    contacts,
    lock,
    isCurrent,
  } = useLocal();
  const [busy, setBusy] = useState(false);
  const translateError = useMarmotError();
  const attempt = useRef<AbortController>(undefined);
  useEffect(() => () => attempt.current?.abort(), []);
  async function send(recipient: ConversationRecipient) {
    const { peer } = recipient;
    const foreground = lock.foregroundGuard();
    const valid = () =>
      foreground() &&
      isCurrent() &&
      canDispatch() &&
      !privacy.isBlocked(row.sender) &&
      (!peer || !privacy.isBlocked(peer)) &&
      (recipient.group != null || !!contacts.get(recipient.peer)) &&
      (!row.sharedContact || !privacy.isBlocked(row.sharedContact)) &&
      !row.deleted &&
      !row.invalidationStatus &&
      (row.expiresAt == null || row.expiresAt * 1000 > Date.now());
    if (attempt.current || busy || !valid()) return;
    const abort = new AbortController();
    attempt.current = abort;
    setBusy(true);
    const leases: string[] = [];
    try {
      const allowed = () => !abort.signal.aborted && valid();
      const details = await recipientDestination(
        recipient,
        marmotChats,
        allowed,
        group,
        row.eventKind === locationKind,
      );
      if (!details || !allowed()) return;
      const destination = details.id;
      const context = { reply: null, peer, sourcePeer: row.sender };
      if (row.attachments.length && row.sourceId) {
        const files: MarmotUpload[] = [];
        const attachments = acceptedAttachments(row).filter(
          (item) => onlyAttachment == null || item.index === onlyAttachment,
        );
        if (!attachments.length) throw new Error("MediaUnavailable");
        for (const item of attachments) {
          if (!allowed()) return;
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
        if (allowed())
          await outgoingMessages.enqueue(destination, {
            kind: "media",
            files,
            caption: onlyAttachment == null ? row.text || null : null,
            ...context,
          });
      } else if (onlyAttachment != null || row.attachments.length) {
        throw new Error("MediaUnavailable");
      } else if (row.poll) {
        // Votes and voter identities belong to the original conversation.
        await outgoingMessages.enqueue(destination, {
          kind: "poll",
          question: row.poll.question,
          multiple: row.poll.multiple,
          options: row.poll.options.map(({ name }) => name),
          expiresAt:
            row.poll.expiresAt && row.poll.expiresAt * 1000 > Date.now()
              ? row.poll.expiresAt
              : null,
          ...context,
        });
      } else if (row.sharedContact) {
        await outgoingMessages.enqueue(destination, {
          kind: "contact",
          publicKey: row.sharedContact,
          ...context,
        });
      } else if (row.eventKind === locationKind) {
        await outgoingMessages.enqueue(destination, {
          kind: "location",
          recipients: recipientAccounts(identity.publicKey, details.members),
          body: row.text,
          ...context,
        });
      } else if (row.eventKind === 9 || row.eventKind === 1111) {
        await outgoingMessages.enqueue(destination, {
          kind: "text",
          text: row.text,
          ...context,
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
  const props = {
    excludeGroup: group,
    busy,
    onPick: (recipient: ConversationRecipient) => void send(recipient),
  };
  if (onlyAttachment != null) return <ConversationRecipientList {...props} />;
  return (
    <ConversationRecipientSheet
      {...props}
      open
      title={t("messages:marmot.forwardTo")}
      onClose={onClose}
    >
      {row.poll && (
        <Ink kind="caption" muted>
          {t("messages:forwardPollHint")}
        </Ink>
      )}
    </ConversationRecipientSheet>
  );
}
