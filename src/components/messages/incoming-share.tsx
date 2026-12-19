import { router, useIsFocused } from "expo-router";
import {
  useEffect,
  useEffectEvent,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { useTranslation } from "react-i18next";
import { AppState } from "react-native";
import { useStore } from "zustand";
import { GlassInput } from "@/components/glassyui/glass-input";
import { useDialog } from "@/components/ui/dialog";
import { Action, Ink } from "@/components/ui/kit";
import { localAttachmentUpload } from "@/core/marmot/media-send";
import {
  recipientDestination,
  type ConversationRecipient,
} from "@/core/marmot/recipients";
import { contactIdentity } from "@/core/marmot/contact-share";
import type { PreparedIncomingShare } from "@/core/share-in/android";
import {
  finishIncomingShare,
  incomingShareEvent,
} from "@/core/share-in/events";
import {
  maxSharedTextLength,
  type IncomingShareItem,
} from "@/core/share-in/payloads";
import { namespaces } from "@/i18n";
import { useChatsEnabled, useLocal } from "@/services/local-context";
import { ConversationRecipientSheet } from "./conversation-recipient-sheet";
import { useMarmotError } from "./use-marmot-error";

export function IncomingShareHost() {
  const event = useStore(incomingShareEvent);
  const { lock } = useLocal();
  const { active, locked } = useSyncExternalStore(
    lock.subscribe,
    lock.getState,
  );
  const focused = useIsFocused();
  return event && active && !locked && focused ? (
    <IncomingShare key={event} event={event} />
  ) : null;
}

function IncomingShare({ event }: { event: string }) {
  const { t } = useTranslation(namespaces);
  const {
    lock,
    isCurrent,
    contacts,
    privacy,
    features,
    marmotChats,
    outgoingMessages,
  } = useLocal();
  const chats = useChatsEnabled();
  const dialog = useDialog();
  const translate = useMarmotError();
  const [items, setItems] = useState<IncomingShareItem[]>([]);
  const [caption, setCaption] = useState<string>();
  const prepared = useRef<PreparedIncomingShare[] | undefined>(undefined);
  const submitting = useRef(false);
  const [stage, setStage] = useState<"importing" | "sending">();
  const [error, setError] = useState<string>();

  const unavailable = useEffectEvent((reason: "disabled" | "invalid") => {
    finishIncomingShare(event);
    void dialog.show({
      title: t(
        reason === "disabled"
          ? "messages:enableChatsToShare"
          : "messages:shareImportFailed",
      ),
      tone: "error",
    });
  });

  useEffect(() => {
    let cancelled = false;
    let release: (() => void) | undefined;
    void import("@/core/share-in/android")
      .then(({ inspectIncomingShare, discardIncomingShare }) => {
        if (cancelled || incomingShareEvent.getState() !== event) return;
        const selection = inspectIncomingShare(event);
        release = () => {
          const newest = incomingShareEvent.getState();
          discardIncomingShare(
            selection.map((item) => item.id),
            !newest || newest === event,
          );
        };
        if (!selection.length) finishIncomingShare(event);
        else if (!chats) unavailable("disabled");
        else setItems(selection);
      })
      .catch(() => {
        if (!cancelled) unavailable("invalid");
      });
    return () => {
      cancelled = true;
      finishIncomingShare(event);
      release?.();
    };
  }, [chats, event]);

  async function send(recipient: ConversationRecipient) {
    const foreground = lock.foregroundGuard();
    const { peer } = recipient;
    const allowed = () =>
      isCurrent() &&
      foreground() &&
      AppState.currentState === "active" &&
      features.getSnapshot().enabled.chats &&
      incomingShareEvent.getState() === event &&
      (!peer || !privacy.isBlocked(peer)) &&
      (recipient.group != null || !!contacts.get(recipient.peer));
    if (submitting.current || !items.length || !allowed()) return;
    submitting.current = true;
    setError(undefined);
    setStage("importing");
    try {
      const { prepareIncomingShare } = await import("@/core/share-in/android");
      if (!allowed()) return;
      prepared.current ??= await prepareIncomingShare(
        items.map((item) => item.id),
        allowed,
      );
      if (!allowed()) return;
      const files = prepared.current.flatMap((item) => {
        if (item.kind === "text") return [];
        const kind = item.mimeType.startsWith("image/")
          ? "image"
          : item.mimeType.startsWith("video/")
            ? "video"
            : "file";
        return [
          localAttachmentUpload(item.uri, item.name, item.mimeType, kind),
        ];
      });
      const text = prepared.current
        .flatMap((item) => (item.kind === "text" ? [item.text] : []))
        .join("\n");
      if (!files.length && !text.trim()) throw new Error("InvalidShare");
      const publicKey = files.length ? undefined : contactIdentity(text);
      if (publicKey && privacy.isBlocked(publicKey))
        throw new Error("InvalidShare");
      setStage("sending");
      const destination = await recipientDestination(
        recipient,
        marmotChats,
        allowed,
      );
      if (!destination || !allowed()) return;
      const request = files.length
        ? {
            kind: "media" as const,
            files,
            caption: (caption ?? text).trim() || null,
          }
        : publicKey
          ? { kind: "contact" as const, publicKey }
          : { kind: "text" as const, text };
      await outgoingMessages.enqueue(destination.id, {
        ...request,
        peer,
        reply: null,
      });
      // Only now have the private file copies been sealed into the outbox.
      const show = allowed();
      finishIncomingShare(event);
      if (show)
        router.navigate({
          pathname: "/chat/[key]",
          params: { key: "marmot-" + destination.id },
        });
    } catch (reason) {
      if (allowed())
        setError(
          prepared.current
            ? translate(reason)
            : t("messages:shareImportFailed"),
        );
    } finally {
      submitting.current = false;
      setStage(undefined);
    }
  }

  const files = items.filter((item) => item.kind === "file");
  const text = items
    .flatMap((item) => (item.kind === "text" ? [item.text] : []))
    .join("\n");
  const visual = files.some((item) => /^(?:image|video)\//.test(item.mimeType));
  return (
    <ConversationRecipientSheet
      open={items.length > 0}
      title={t("messages:sendTo")}
      busy={!!stage}
      onPick={(recipient) => void send(recipient)}
      onClose={() => finishIncomingShare(event)}
    >
      {files.length > 0 && (
        <Ink kind="caption" muted>
          {t("messages:incomingFileCount", { count: files.length })}
        </Ink>
      )}
      {visual ? (
        <GlassInput
          compact
          value={caption ?? text}
          onChangeText={setCaption}
          placeholder={t("chatKit:labels.attachCaption")}
          accessibilityLabel={t("chatKit:labels.attachCaption")}
          maxLength={maxSharedTextLength}
          editable={!stage}
          returnKeyType="done"
        />
      ) : (
        !!text && (
          <Ink numberOfLines={2}>
            {contactIdentity(text) ? t("messages:sharedContact") : text}
          </Ink>
        )
      )}
      {error && (
        <Ink accessibilityRole="alert" kind="caption">
          {error}
        </Ink>
      )}
      {stage === "importing" && (
        <Action
          size="sm"
          variant="ghost"
          onPress={() => finishIncomingShare(event)}
        >
          {t("common:cancel")}
        </Action>
      )}
    </ConversationRecipientSheet>
  );
}
