import { randomUUID } from "expo-crypto";
import { naddrEncode, neventEncode } from "nostr-tools/nip19";
import { useRef, useState, useSyncExternalStore } from "react";
import {
  ActivityIndicator,
  Pressable,
  ScrollView,
  Share,
  TextInput,
  View,
} from "react-native";
import { useTranslation } from "react-i18next";
import { StyleSheet } from "react-native-unistyles";
import {
  GlassSheet,
  GlassSheetContent,
  GlassSheetTitle,
} from "@/components/glassyui/glass-sheet";
import { Action, Avatar, Icon, Ink } from "@/components/ui/kit";
import { marmot } from "@/core/marmot/native";
import type { SocialPost } from "@/core/social/native";
import { toNpub } from "@/core/identity/keys";
import { useMarmotChatLists } from "@/components/messages/marmot-chat-lists";
import { useChatsEnabled, useLocal } from "@/services/local-context";
import { useDialog } from "@/components/ui/dialog";

export function postReference(post: SocialPost) {
  const coordinate = post.coordinate;
  if (coordinate) {
    const [kind, pubkey, ...identifier] = coordinate.split(":");
    if (
      kind &&
      /^\d+$/.test(kind) &&
      pubkey &&
      /^[0-9a-f]{64}$/.test(pubkey) &&
      identifier.length
    ) {
      return (
        "nostr:" +
        naddrEncode({
          kind: Number(kind),
          pubkey,
          identifier: identifier.join(":"),
        })
      );
    }
  }
  return "nostr:" + neventEncode({ id: post.id });
}

export function ShareToChat({
  post,
  open,
  onOpenChange,
  onDismiss,
}: {
  post: SocialPost;
  open: boolean;
  onOpenChange(open: boolean): void;
  onDismiss(): void;
}) {
  const { t } = useTranslation("social");
  const { inbox } = useMarmotChatLists();
  const { privacy, lock, features, marmotSession } = useLocal();
  const chatsEnabled = useChatsEnabled();
  const dialog = useDialog();
  const snapshot = inbox.snapshot;
  const [query, setQuery] = useState("");
  const [selected, setSelected] = useState<ReadonlySet<string>>(
    () => new Set(),
  );
  const [sending, setSending] = useState(false);
  const [failed, setFailed] = useState<ReadonlySet<string>>(() => new Set());
  const tokens = useRef(new Map<string, string>());
  useSyncExternalStore(privacy.subscribe, privacy.revision);
  const locked = useSyncExternalStore(
    lock.subscribe,
    () => lock.getState().locked,
  );
  const search = query.trim().toLocaleLowerCase();
  const rows = (snapshot?.rows ?? [])
    .filter(
      (row) =>
        !row.invited &&
        !row.archived &&
        row.membership === "member" &&
        (!row.peer || !privacy.isBlocked(row.peer)) &&
        (!search ||
          chatLabel(row, t("media.unknownChat"))
            .toLocaleLowerCase()
            .includes(search)),
    )
    .sort((left, right) => right.updatedAt - left.updatedAt);

  function toggle(group: string) {
    setSelected((current) => {
      const next = new Set(current);
      if (next.has(group)) next.delete(group);
      else next.add(group);
      return next;
    });
    setFailed((current) => {
      const next = new Set(current);
      next.delete(group);
      return next;
    });
  }

  async function sendSelected() {
    if (sending || locked || !chatsEnabled) return;
    setSending(true);
    const failedGroups = new Set<string>();
    const sentGroups = new Set<string>();
    try {
      for (const group of selected) {
        const row = inbox.snapshot?.rows.find(
          (candidate) => candidate.id === group,
        );
        if (
          !chatsEnabled ||
          lock.getState().locked ||
          marmotSession.status() !== "ready" ||
          features.getSnapshot().enabled.chats !== true ||
          !row ||
          row.archived ||
          row.invited ||
          row.membership !== "member" ||
          (row.peer && privacy.isBlocked(row.peer))
        ) {
          failedGroups.add(group);
          continue;
        }
        const token = tokens.current.get(group) ?? randomUUID();
        tokens.current.set(group, token);
        try {
          await marmot.sendText(group, postReference(post), token, null);
          tokens.current.delete(group);
          sentGroups.add(group);
        } catch {
          failedGroups.add(group);
        }
      }
      setFailed(failedGroups);
      setSelected(
        (current) => new Set([...current].filter((id) => failedGroups.has(id))),
      );
      if (failedGroups.size === 0) {
        onOpenChange(false);
        setQuery("");
        tokens.current.clear();
      } else if (sentGroups.size > 0) {
        await dialog.show({
          title: t("media.sharePartial", {
            sent: sentGroups.size,
            failed: failedGroups.size,
          }),
          tone: "error",
        });
      }
    } finally {
      setSending(false);
    }
  }

  return (
    <GlassSheet open={open} onOpenChange={onOpenChange}>
      <GlassSheetContent onDismiss={onDismiss}>
        <GlassSheetTitle>{t("media.sharePost")}</GlassSheetTitle>
        <TextInput
          accessibilityLabel={t("media.searchChats")}
          onChangeText={setQuery}
          placeholder={t("media.searchChats")}
          style={styles.search}
          value={query}
        />
        <ScrollView keyboardShouldPersistTaps="handled">
          {rows.map((row) => (
            <Pressable
              accessibilityRole="button"
              accessibilityState={{ selected: selected.has(row.id) }}
              disabled={sending || locked}
              key={row.id}
              onPress={() => toggle(row.id)}
              style={styles.row}
            >
              <Avatar
                name={chatLabel(row, t("media.unknownChat"))}
                publicKey={row.peer ?? undefined}
                size="md"
                autoLoad={false}
              />
              <Ink style={styles.title} numberOfLines={1}>
                {chatLabel(row, t("media.unknownChat"))}
              </Ink>
              {failed.has(row.id) ? (
                <Ink kind="caption" style={styles.failure}>
                  {t("media.shareFailed")}
                </Ink>
              ) : selected.has(row.id) ? (
                <Icon name="check" size={18} />
              ) : null}
            </Pressable>
          ))}
          {snapshot?.hasMoreAfter ? (
            <Pressable
              accessibilityRole="button"
              disabled={sending}
              onPress={() => void inbox.window?.page("forward").catch(() => {})}
              style={styles.loadMore}
            >
              <Ink>{t("media.loadMoreChats")}</Ink>
            </Pressable>
          ) : null}
          {snapshot && rows.length === 0 ? (
            <View style={styles.empty}>
              <Ink muted>{t("media.noChats")}</Ink>
            </View>
          ) : null}
        </ScrollView>
        <Action
          disabled={selected.size === 0 || sending || locked || !chatsEnabled}
          onPress={() => void sendSelected()}
        >
          {sending ? (
            <ActivityIndicator />
          ) : (
            t("media.sendToChats", { count: selected.size })
          )}
        </Action>
        <Action
          size="sm"
          variant="soft"
          onPress={() => {
            onOpenChange(false);
            void Share.share({ message: postReference(post) }).catch(() => {});
          }}
        >
          {t("media.shareOutside")}
        </Action>
      </GlassSheetContent>
    </GlassSheet>
  );
}

function chatLabel(
  row: { title?: string | null; peer?: string | null },
  fallback: string,
) {
  return (
    row.title || (row.peer ? `${toNpub(row.peer).slice(0, 15)}…` : fallback)
  );
}

const styles = StyleSheet.create((theme) => ({
  search: {
    color: theme.colors.text,
    borderColor: theme.colors.line,
    borderWidth: 1,
    borderRadius: 14,
    paddingHorizontal: 14,
    paddingVertical: 10,
    marginVertical: 12,
  },
  row: {
    minHeight: 58,
    flexDirection: "row",
    alignItems: "center",
    gap: 12,
    paddingHorizontal: 4,
  },
  title: { flex: 1 },
  failure: { color: theme.colors.danger, maxWidth: 110 },
  loadMore: { alignItems: "center", padding: 14 },
  empty: { alignItems: "center", padding: 24 },
}));
