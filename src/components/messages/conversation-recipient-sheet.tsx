import { useIsFocused, useNavigation } from "expo-router";
import { useMemo, useState, useSyncExternalStore, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import {
  ActivityIndicator,
  AppState,
  FlatList,
  Pressable,
  View,
  useWindowDimensions,
} from "react-native";
import { StyleSheet } from "react-native-unistyles";
import { GlassAvatar } from "@/components/glassyui/glass-avatar";
import { GlassInput } from "@/components/glassyui/glass-input";
import { GlassSheet } from "@/components/glassyui/glass-sheet";
import { PersonAvatar } from "@/components/people/person-avatar";
import { Action, Icon, Ink, tapFeedback } from "@/components/ui/kit";
import { useAvatar } from "@/core/avatars/use-avatar";
import { toNpub } from "@/core/identity/keys";
import type { MarmotChatRow } from "@/core/marmot/native";
import {
  recipientSections,
  type ConversationRecipient,
} from "@/core/marmot/recipients";
import { useContactDirectory } from "@/db/contacts";
import { directionFor, namespaces, resolveLanguage } from "@/i18n";
import { useChatsEnabled, useLocal } from "@/services/local-context";
import { useMarmotWindow } from "./marmot-window";

type Props = {
  excludeGroup?: string;
  busy: boolean;
  onPick: (recipient: ConversationRecipient) => void;
  children?: ReactNode;
};

export function ConversationRecipientSheet({
  open,
  title,
  onClose,
  ...props
}: Props & { open: boolean; title: string; onClose(): void }) {
  const { t } = useTranslation("common");
  return (
    <GlassSheet
      open={open}
      title={title}
      closeLabel={t("close")}
      onOpenChange={(next) => {
        if (!next && !props.busy) onClose();
      }}
    >
      {open && <ConversationRecipientList {...props} />}
    </GlassSheet>
  );
}

type RecipientRow = {
  recipient: ConversationRecipient;
  name?: string | null;
  favorite?: boolean;
};
type Item = { section: "recent" | "contacts" } | RecipientRow;
const emptyChats: MarmotChatRow[] = [];

export function ConversationRecipientList({
  excludeGroup,
  busy,
  onPick,
  children,
}: Props) {
  const { t, i18n } = useTranslation(namespaces);
  const { height } = useWindowDimensions();
  const {
    lock,
    marmotSession,
    marmotChats,
    privacy,
    contacts,
    identity,
    isCurrent,
  } = useLocal();
  const focused = useIsFocused();
  const navigation = useNavigation();
  const enabled = useChatsEnabled();
  const { active, locked } = useSyncExternalStore(
    lock.subscribe,
    lock.getState,
  );
  const blocks = useSyncExternalStore(
    privacy.blocks.subscribe,
    privacy.blocks.snapshot,
  );
  const ready =
    enabled && focused && active && !locked && blocks.status === "ready";
  const directory = useContactDirectory(ready);
  const { snapshot, window, error, retry } = useMarmotWindow(
    marmotChats.openInbox,
    ready,
  );
  const [query, setQuery] = useState("");
  const chats = snapshot?.rows ?? emptyChats;
  const items = useMemo(() => {
    if (!ready) return [];
    const { recent, contacts: saved } = recipientSections(
      chats,
      directory,
      blocks.keys,
      identity.publicKey,
      query,
      excludeGroup,
    );
    const entries: Item[] = [];
    if (recent.length) entries.push({ section: "recent" });
    for (const chat of recent) {
      const peer = chat.peer ?? undefined;
      const local = peer ? directory.byKey.get(peer) : undefined;
      entries.push({
        recipient: { group: chat.id, peer },
        name: local?.name || chat.title,
        favorite: local?.favorite,
      });
    }
    if (saved.length) entries.push({ section: "contacts" });
    for (const person of saved)
      entries.push({
        recipient: { peer: person.publicKey },
        name: person.name,
        favorite: person.favorite,
      });
    return entries;
  }, [
    ready,
    chats,
    directory,
    blocks,
    identity.publicKey,
    query,
    excludeGroup,
  ]);
  const canPick = ready && !!snapshot && !busy && !error;
  function pick(recipient: ConversationRecipient) {
    const state = lock.getState();
    if (
      !canPick ||
      !navigation.isFocused() ||
      !isCurrent() ||
      state.locked ||
      !state.active ||
      AppState.currentState !== "active" ||
      marmotSession.status() !== "ready" ||
      (recipient.peer && privacy.isBlocked(recipient.peer)) ||
      (recipient.group == null && !contacts.get(recipient.peer))
    )
      return;
    tapFeedback();
    onPick(recipient);
  }
  return (
    <View
      style={[
        styles.content,
        {
          maxHeight: height * 0.62,
          direction: directionFor(resolveLanguage(i18n.resolvedLanguage)),
        },
      ]}
    >
      <GlassInput
        value={query}
        onChangeText={setQuery}
        placeholder={t("messages:searchRecipients")}
        accessibilityLabel={t("messages:searchRecipients")}
        autoCorrect={false}
        autoCapitalize="none"
        returnKeyType="search"
        leading={<Icon name="search" size={18} />}
        editable={!busy}
      />
      {children}
      {busy && (
        <ActivityIndicator accessibilityLabel={t("messages:messageSending")} />
      )}
      {error ? (
        <Action size="sm" onPress={retry}>
          {t("common:retry")}
        </Action>
      ) : (
        <FlatList
          data={items}
          keyExtractor={(item) =>
            "section" in item
              ? item.section
              : item.recipient.group != null
                ? "chat:" + item.recipient.group
                : "contact:" + item.recipient.peer
          }
          renderItem={({ item }) =>
            "section" in item ? (
              <Ink kind="section" muted style={styles.section}>
                {t(
                  item.section === "recent"
                    ? "messages:recentChats"
                    : "navigation:contacts",
                )}
              </Ink>
            ) : (
              <Recipient
                item={item}
                disabled={!canPick}
                onPress={() => pick(item.recipient)}
              />
            )
          }
          keyboardShouldPersistTaps="handled"
          keyboardDismissMode="on-drag"
          style={styles.list}
          initialNumToRender={8}
          windowSize={4}
          ListEmptyComponent={
            snapshot ? (
              <Ink muted style={styles.section}>
                {t("contacts:noResults")}
              </Ink>
            ) : (
              <ActivityIndicator />
            )
          }
          ListFooterComponent={
            snapshot?.hasMoreAfter ? (
              <Action
                size="sm"
                onPress={() =>
                  void window?.page("forward").catch(() => undefined)
                }
              >
                {t("messages:marmot.loadMore")}
              </Action>
            ) : undefined
          }
        />
      )}
    </View>
  );
}

function Recipient({
  item,
  disabled,
  onPress,
}: {
  item: RecipientRow;
  disabled: boolean;
  onPress(): void;
}) {
  const { t } = useTranslation("messages");
  const { peer, group } = item.recipient;
  const photo = useAvatar(peer, false);
  const address = peer && toNpub(peer);
  const short = address && address.slice(0, 12) + "…" + address.slice(-7);
  const label = item.name || short || t("marmot.group");
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={label}
      accessibilityState={{ disabled }}
      disabled={disabled}
      onPress={onPress}
      style={({ pressed }) => [styles.row, pressed && styles.pressed]}
    >
      {peer ? (
        <PersonAvatar
          publicKey={peer}
          name={label}
          photo={photo}
          hasName={!!item.name}
          size="md"
        />
      ) : (
        <GlassAvatar name={label} identityKey={group} size="md" />
      )}
      <View style={styles.rowText}>
        <Ink kind="rowTitle" numberOfLines={1}>
          {label}
        </Ink>
        {short && item.name && (
          <Ink kind="caption" muted numberOfLines={1} style={styles.address}>
            {short}
          </Ink>
        )}
      </View>
      {item.favorite && <Icon name="favorite" size={16} />}
      <Icon name="send" size={17} />
    </Pressable>
  );
}

const styles = StyleSheet.create(({ colors, radius, space }) => ({
  content: { flexShrink: 1, minHeight: 100, gap: space.sm },
  list: { flexGrow: 0 },
  section: { paddingVertical: space.sm, paddingHorizontal: space.xs },
  row: {
    minHeight: 60,
    flexDirection: "row",
    alignItems: "center",
    gap: space.md,
    paddingHorizontal: space.sm,
    borderRadius: radius.control,
  },
  pressed: { backgroundColor: colors.selected },
  rowText: { flex: 1, minWidth: 0 },
  address: { writingDirection: "ltr" },
}));
