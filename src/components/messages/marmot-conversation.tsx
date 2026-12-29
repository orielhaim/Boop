import { HistoryNotice, SuccessorNotice } from "./history-notice";
import type { LegendListRef } from "@legendapp/list/react-native";
import {
  acceptedAttachments,
  canForwardMessage,
  delivery,
  messageReactions,
} from "@/core/marmot/message-projection";
import { plainMessageText, quoteText } from "@/core/marmot/message-content";
import { PreparedMessageText } from "./prepared-message-text";
import { TextActionBubble } from "./text-action-bubble";
import { ContactPicker } from "./contact-picker";
import { ContactCard } from "./contact-card";
import { GlassSheet } from "@/components/glassyui/glass-sheet";
import { contactIdentity } from "@/core/marmot/contact-share";
import { SocialReferencePreview } from "./social-reference-preview";
import {
  AttachmentTray,
  AttachmentTrayBoundary,
  AttachmentTrayTrigger,
  createAttachmentTray,
} from "./attachment-tray";
import { useContactDirectory } from "@/db/contacts";
import { useAudioActions } from "@/components/audio/actions";
import { VoiceUploadAttachment } from "@/components/audio/attachment";
import { usePlayerPresentation } from "@/components/audio/presentation";
import {
  conversationWindowActive,
  profileMorphParam,
} from "@/core/marmot/conversation-route";
import { messagingMetric } from "@/core/messaging/diagnostics";
import { audioFile, showMiniPlayer } from "@/core/audio/types";
import { groupActivity } from "@/core/marmot/chat-preview";
import { playerPlayback } from "@/core/audio/controller";
import { ScreenHeader } from "@/components/navigation/screen-header";
import { ProfileElement } from "@/components/navigation/profile-elements";
import { GlassAvatar } from "@/components/glassyui/glass-avatar";
import { CountBadge } from "@/components/kinetik/count-badge";
import {
  Bubble,
  Chat,
  type ChatHandle,
  Composer,
  type IMessage,
  InputToolbar,
  Send,
} from "@kesha-antonov/react-native-chat";
import { SelectionBar } from "@kesha-antonov/react-native-chat/lib/components/SelectionBar";
import { randomUUID } from "expo-crypto";
import { File, Paths } from "expo-file-system";
import { removeMediaFile } from "@/core/media/files";
import { submitRecording, voiceClipName } from "@/core/marmot/recording";
import { ConversationBackdrop } from "./backdrop";
import { router, useIsFocused, useNavigation, useRoute } from "expo-router";
import { useNavigationState } from "expo-router/react-navigation";
import { useBlankStackStore } from "react-native-screen-transitions";
import {
  type ComponentRef,
  startTransition,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useOptimistic,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { useTranslation } from "react-i18next";
import {
  AppState,
  BackHandler,
  Keyboard,
  Linking,
  Platform,
  ToastAndroid,
  type LayoutChangeEvent,
  type LayoutRectangle,
  type NativeScrollEvent,
  type NativeSyntheticEvent,
  Pressable,
  StyleSheet,
  type TextInput,
  View,
} from "react-native";
import { type DialogAction, useDialog } from "@/components/ui/dialog";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { useStore } from "zustand";
import { GlassSurface } from "@/components/glassyui/glass-surface";
import {
  GlassBackdropProvider,
  GlassBackdropTarget,
} from "@/components/glassyui/lib/glass-backdrop";
import { ActionMenu } from "@/components/ui/action-menu";
import { backButtonSize } from "@/components/ui/back-button";
import {
  useChatBackdropActive,
  useChatNavigation,
} from "@/components/navigation/profile-reopen";
import {
  Action,
  Avatar,
  Empty,
  Icon,
  IconButton,
  Ink,
  Screen,
  Search,
  tapFeedback,
} from "@/components/ui/kit";
import { ScreenInsets } from "@/components/ui/screen-insets";
import {
  usePresentedName,
  usePresentedPerson,
} from "@/components/people/use-person";
import { toNpub } from "@/core/identity/keys";
import { locationFromText, locationText } from "@/core/messaging/location";
import {
  editMentionText,
  insertMention,
  mentionAt,
  mentionWireOffset,
  projectMentions,
} from "@/core/messaging/mentions";
import {
  timeLockKind,
  locationKind,
} from "@/core/messaging/special-messages/kinds";
import { createAttachmentPresentation } from "@/core/marmot/attachment-presentation";
import { retryableSubmission } from "@/core/marmot/retryable-submission";
import { speechSource } from "@/core/speech/service";
import {
  type MarmotGroupInvitation,
  type MarmotMessage,
  type MarmotUpload,
} from "@/core/marmot/native";
import { localAttachmentUpload } from "@/core/marmot/media-send";
import { marmotErrorCode } from "@/core/marmot/errors";
import { videoFile } from "@/core/video/types";
import { namespaces } from "@/i18n";
import {
  useChatPresentation,
  useFeatureEnabled,
  useLocal,
} from "@/services/local-context";
import { radius, space } from "@/theme";
import { conversationMaterials, useChatAppearance } from "./appearance";
import { GroupCallHeaderButton, MarmotActiveCall } from "./marmot-active-call";
import {
  audioTrackForMessage,
  conversationMedia,
  MarmotAttachments,
  exportMarmotAttachment,
  type PendingMediaFile,
  MediaTimestampBackground,
} from "./marmot-attachments";
import { useMarmotError } from "./use-marmot-error";
import { conversationRoute } from "./marmot-inbox";
import { MarmotLocked } from "./marmot-locked";
import { useOpenLater } from "./use-open-later";
import { MarmotLink } from "./marmot-link";
import { PluginEmbeds } from "@/components/plugins/embeds";
import { useLinkMenu } from "@/components/ui/link-menu";
import { useFileApproval } from "@/components/media/file-review";
import {
  ConversationSearch,
  ForwardMessage,
  MentionMember,
  MessageEditHistory,
} from "./marmot-message-tools";
import { MarmotPoll, MarmotPollComposer } from "./marmot-poll";
import {
  useConversationWindow,
  useGroupCallWindow,
  useMessagingStartup,
} from "./marmot-window";
import { OpenLaterTray } from "./open-later-tray";
import { SendMenu } from "./send-menu";
import { useMessageTranslations } from "./use-message-translations";
import { usePreparedGroupAvatar } from "./use-prepared-group-avatar";
import { useMentionMembers } from "./use-mention-members";
import { ChatOpening } from "./chat-opening";
import {
  canQueueConversationText,
  createDirectChatOpening,
} from "@/core/marmot/conversation-lifecycle";

import type { OutgoingMessage } from "@/core/marmot/outgoing-queue";
import { recipientAccounts } from "@/core/marmot/outgoing-types";

const roundNoteResolution = { width: 640, height: 480 };
function subscribeForeground(listener: () => void) {
  const subscription = AppState.addEventListener("change", listener);
  return () => subscription.remove();
}
const isForeground = () => AppState.currentState === "active";
const noVisibleMessages: ReadonlySet<string> = new Set();
// Keep counts consistent whether Marmot supplies all reactors or a sample.
const noReactionAvatar = () => undefined;

export function OpenMarmotDirect({ peer }: { peer: string }) {
  const { t } = useTranslation(namespaces);
  const {
    features,
    marmotSession,
    marmotChats,
    identity,
    privacy,
    lock,
    isCurrent,
  } = useLocal();
  const focused = useIsFocused();
  const foreground = useSyncExternalStore(subscribeForeground, isForeground);
  const locked = useSyncExternalStore(lock.subscribe, lock.getState).locked;
  const blocks = useSyncExternalStore(
    privacy.blocks.subscribe,
    privacy.blocks.snapshot,
  );
  const revision = useSyncExternalStore(
    marmotSession.subscribe,
    marmotSession.revision,
  );
  const startup = useMessagingStartup();
  const { status } = startup;
  const [open] = useState(createDirectChatOpening);
  const [failure, setFailure] = useState<{
    revision: number;
    reason: unknown;
  }>();
  const translateError = useMarmotError();
  const recipient = usePresentedName(peer);
  const allowed =
    blocks.status === "ready" &&
    !blocks.keys.has(peer) &&
    peer !== identity.publicKey;
  const failed = failure?.revision === revision;
  const navigation = useNavigation();
  useEffect(() => {
    if (
      !allowed ||
      !focused ||
      !foreground ||
      locked ||
      failed ||
      status !== "ready"
    )
      return;
    let observing = true;
    const authorized = () =>
      isCurrent() &&
      marmotSession.revision() === revision &&
      features.getSnapshot().enabled.chats &&
      !lock.getState().locked &&
      !privacy.isBlocked(peer);
    const visible = () => navigation.isFocused() && isForeground();
    void open(revision, () => {
      if (!authorized() || !visible()) throw { code: "ChatOpeningInterrupted" };
      return marmotChats.startDirect(peer);
    })
      .then((group) => {
        if (observing && authorized() && visible()) {
          const route = conversationRoute(group);
          router.replace({
            ...route,
            params: { ...route.params, openingPeer: peer },
          });
        }
      })
      .catch((reason: unknown) => {
        if (
          observing &&
          authorized() &&
          marmotErrorCode(reason) !== "ChatOpeningInterrupted"
        )
          setFailure({ revision, reason });
      });
    return () => {
      observing = false;
    };
  }, [
    allowed,
    failed,
    features,
    focused,
    foreground,
    identity.publicKey,
    isCurrent,
    lock,
    locked,
    marmotSession,
    marmotChats,
    navigation,
    open,
    peer,
    privacy,
    revision,
    status,
  ]);
  const detail =
    peer === identity.publicKey
      ? t("contacts:ownAddress")
      : blocks.status === "ready" && !allowed
        ? t("messages:marmot.blocked")
        : startup.failed
          ? t("messages:marmot.accountError")
          : blocks.status === "unavailable"
            ? t("security:blockedUnavailable")
            : failed
              ? translateError(failure.reason)
              : undefined;
  const retry =
    peer === identity.publicKey || (blocks.status === "ready" && !allowed)
      ? undefined
      : () => {
          if (startup.failed) startup.retry();
          else if (blocks.status === "unavailable") privacy.blocks.retry();
          else setFailure(undefined);
        };
  return (
    <ChatOpening
      title={t("messages:marmot.newDirect")}
      state={
        detail
          ? { kind: "unavailable", detail, retry }
          : {
              kind: "opening",
              recipient: allowed && !locked ? recipient : undefined,
            }
      }
    />
  );
}

type ChatMessage = IMessage & {
  _id: string;
  row?: MarmotMessage;
  sharedContact?: string;
  direction: "incoming" | "outgoing";
  originalText?: string;
  singleVisual?: boolean;
  plainText?: boolean;
  openLaterPreview?: number;
};

function outgoingRowKey(id: string) {
  return `outgoing:${id}`;
}

function outgoingText({ request }: OutgoingMessage) {
  switch (request.kind) {
    case "contact":
      return "";
    case "text":
      return request.text;
    case "poll":
      return request.question;
    case "location":
      return "";
    case "media":
      return request.caption ?? "";
    case "later":
      return "";
  }
}

type PreparedMessageEntry = {
  context: readonly unknown[];
  message: ChatMessage;
};
// Native deltas keep unchanged rows by reference. Weak keys tie prepared
// rows to the lifetime of that projection, including across React mounts.
const preparedMessages = new WeakMap<MarmotMessage, PreparedMessageEntry>();

const locationsByMessage = new WeakMap<
  MarmotMessage,
  { text: string; location: ReturnType<typeof locationFromText> }
>();

function messageLocation(row: MarmotMessage) {
  const cached = locationsByMessage.get(row);
  if (cached?.text === row.text) return cached.location;
  const location = locationFromText(row.text);
  locationsByMessage.set(row, { text: row.text, location });
  return location;
}

type InlineUpload = {
  message: OutgoingMessage;
  files: PendingMediaFile[];
  kind: "voice" | "media";
};

type MarmotConversationScreenProps = {
  id: string;
  openingPeer?: string;
  messageTarget?: string;
  initialPanel?: "search";
};

const subscribeNever = () => () => {};

export function MarmotConversationScreen(props: MarmotConversationScreenProps) {
  const route = useRoute();
  const glassActive = useChatBackdropActive(route.key);
  const { conversations } = useLocal();
  const preloaded = "isPreloaded" in route && route.isPreloaded === true;
  const ready = useSyncExternalStore(
    preloaded ? conversations.subscribe : subscribeNever,
    () => !preloaded || Boolean(conversations.get(props.id)?.snapshot),
  );
  if (!ready) return null;
  return (
    <GlassBackdropProvider active={glassActive}>
      <MarmotConversationContent {...props} />
    </GlassBackdropProvider>
  );
}

function MarmotConversationContent({
  id,
  openingPeer,
  initialPanel,
  messageTarget,
}: MarmotConversationScreenProps) {
  const { t } = useTranslation(namespaces);
  const approveHandoff = useFileApproval();
  const callsEnabled = useFeatureEnabled("calls");
  const dialog = useDialog();
  const { linkProps } = useLinkMenu(id);
  const navigation = useNavigation();
  const {
    identity,
    contacts: directory,
    privacy,
    features,
    lock,
    marmotViewport,
    marmotChats,
    marmotMedia,
    derivedText,
    chatPreferences,
    marmotSession,
    conversations,
    outgoingMessages,
    plugins,
    speech,
    audio,
    calling,
    downloads,
    isCurrent,
  } = useLocal();
  const { open: openAudio, queue: queueAudio } = useAudioActions();
  const recordingOwner = useRef(Symbol("chat recording")).current;
  const audioSessionOwner = useRef(Symbol("recorder audio session")).current;
  const audioSessionAvailable = useCallback(() => {
    const call = calling.store.getState().call;
    return !call || call.phase === "ended";
  }, [calling]);
  const canRecord = useCallback(
    () =>
      isCurrent() &&
      navigation.isFocused() &&
      isForeground() &&
      !lock.getState().locked &&
      audioSessionAvailable(),
    [audioSessionAvailable, isCurrent, lock, navigation],
  );
  const recordingSessionChanged = useCallback(
    (active: boolean) => audio.recording(active, audioSessionOwner),
    [audio, audioSessionOwner],
  );
  const recordingChanged = useCallback(
    (active: boolean) => {
      audio.recording(active, recordingOwner);
      speech.setRecording(active);
    },
    [audio, recordingOwner, speech],
  );
  useSyncExternalStore(privacy.subscribe, privacy.revision);
  const focused = useIsFocused();
  const route = useRoute();
  const goBack = useCallback(() => {
    if (!navigation.isFocused()) return;
    const state = navigation.getState();
    if (
      state &&
      state.routes[state.index]?.key === route.key &&
      state.index > 0
    ) {
      // The stack retains this chat for its exit animation. Give the inbox
      // focus now so an immediate row press can interrupt that animation.
      navigation.dispatchSync({
        type: "POP",
        source: route.key,
        target: state.key,
        payload: { count: 1 },
      });
      return;
    }
    if (router.canGoBack()) router.back();
    else router.replace("/chats");
  }, [navigation, route.key]);
  const reopenClosingRoute = useBlankStackStore(
    (stack) => stack.reopenClosingRoute,
  );
  const keepChatWindow = useNavigationState(
    (state) => focused || conversationWindowActive(state, route.key, id),
  );
  const { miniHeight } = usePlayerPresentation();
  const {
    top: safeTop,
    left: safeLeft,
    right: safeRight,
  } = useSafeAreaInsets();
  const playerClearance = miniHeight - safeTop + space.sm;
  const playerVisible = useStore(
    audio.store,
    (state) =>
      !state.blocked && showMiniPlayer(playerPlayback(state)?.track, id),
  );
  const chromeOffset = playerVisible ? playerClearance : 0;
  const [chromeHeight, setChromeHeight] = useState(
    backButtonSize + space.xs + space.sm,
  );
  const foreground = useSyncExternalStore(subscribeForeground, isForeground);
  const locked = useSyncExternalStore(lock.subscribe, lock.getState).locked;
  const accountRevision = useSyncExternalStore(
    marmotSession.subscribe,
    marmotSession.revision,
  );
  const target = messageTarget;
  const { snapshot, window, error, retry } = useConversationWindow(
    id,
    target,
    keepChatWindow,
  );
  const [opening] = useState(() => ({
    at: conversations.navigationStarted(id),
    cached: Boolean(snapshot),
    position: conversations.position(id, target),
  }));
  const presentedGeneration = useRef<string>(undefined);
  const readyGeneration = useRef<string>(undefined);
  const preloaded = "isPreloaded" in route && route.isPreloaded === true;
  const wasPreloaded = useRef(preloaded);
  useLayoutEffect(() => {
    if (preloaded) wasPreloaded.current = true;
    if (focused && wasPreloaded.current && readyGeneration.current)
      messagingMetric("conversation presented", {
        ms: performance.now() - conversations.navigationStarted(id),
      });
    if (focused) wasPreloaded.current = false;
  }, [conversations, focused, id, preloaded]);
  useLayoutEffect(() => {
    if (!snapshot || presentedGeneration.current === snapshot.generation)
      return;
    presentedGeneration.current = snapshot.generation;
    messagingMetric("conversation snapshot committed", {
      cached: opening.cached,
      ms: performance.now() - opening.at,
      rows: snapshot.messages.length,
    });
  }, [opening, snapshot]);
  const messageStyle = useChatPresentation();
  const kit = useChatAppearance(messageStyle);
  const material = conversationMaterials[kit.colorScheme][messageStyle.palette];
  const translateError = useMarmotError();
  const [reply, setReply] = useState<ChatMessage | null>(null);
  const replyRevision = useRef(0);
  const [paging, setPaging] = useState(false);
  const [failedHistoryWindow, setFailedHistoryWindow] =
    useState<typeof window>(undefined);
  const historyFailed = Boolean(window && failedHistoryWindow === window);
  const pagingWindow = useRef<typeof window>(undefined);
  const [attachmentTray] = useState(createAttachmentTray);
  const [composer, setComposer] = useState<string>();
  const [composerFocused, setComposerFocused] = useState(false);
  const textDraftSubmitted = useRef(false);
  const subscribeOutgoing = useCallback(
    (notify: () => void) => outgoingMessages.subscribe(id, notify),
    [id, outgoingMessages],
  );
  const readOutgoing = useCallback(
    () => outgoingMessages.get(id),
    [id, outgoingMessages],
  );
  const queuedSends = useSyncExternalStore(subscribeOutgoing, readOutgoing);
  const pendingEdit = useRef<
    ReturnType<typeof retryableSubmission<string>> | undefined
  >(undefined);
  const [selection, setSelection] = useState({ start: 0, end: 0 });
  const composerRef = useRef<ComponentRef<typeof TextInput>>(null);
  const [later, setLater] = useState<number | null>(null);
  useLayoutEffect(() => {
    if (!focused || !foreground || locked) setLater(null);
  }, [focused, foreground, locked]);
  const [visibility, setVisibility] = useState<{
    generation: string;
    ids: ReadonlySet<string>;
  }>();
  const visibleGeneration = snapshot?.generation;
  const visible =
    visibility && visibility.generation === visibleGeneration
      ? visibility.ids
      : noVisibleMessages;
  const [panel, setPanel] = useState<
    "search" | "edits" | "forward" | "poll" | "contact" | null
  >(initialPanel ?? null);
  const [searchQuery, setSearchQuery] = useState("");
  const searching = panel === "search";
  const closeSearch = useCallback(() => {
    Keyboard.dismiss();
    setPanel(null);
  }, []);
  useEffect(() => {
    if (!focused || !searching) return;
    const back = BackHandler.addEventListener("hardwareBackPress", () => {
      closeSearch();
      return true;
    });
    return () => back.remove();
  }, [closeSearch, focused, searching]);
  const [selectedId, setSelectedId] = useState<string>();
  const [forwardAttachment, setForwardAttachment] = useState<number>();
  const [jump, setJump] = useState<{ message: string } | { latest: true }>();
  const [highlight, setHighlight] = useState("");
  const [resolvedTarget, setResolvedTarget] = useState(false);
  const [pinOffset, setPinOffset] = useState(0);
  const reacting = useRef(new Set<string>());
  const chatRef = useRef<ChatHandle | null>(null);
  const listRef = useRef<LegendListRef>(null);
  const topClearance = chromeHeight + chromeOffset;
  const lastRead = useRef<string | undefined>(undefined);
  const draftWrites = useRef(Promise.resolve());
  const draftWriteRevision = useRef(0);
  const deferredDraft = useRef<{ text: string; target: string | null }>(
    undefined,
  );
  const invited = snapshot?.invited === true;
  const invitation = useMarmotInvitation(id, invited && !locked);
  const inviter = invitation?.inviter ?? undefined;
  const invitationPermission = inviter
    ? privacy.messagePermission(inviter)
    : undefined;
  const requestVisible =
    invitationPermission === "allow" || invitationPermission === "request";
  const canLoadEarlier = Boolean(
    snapshot?.hasMoreBefore && (!invited || requestVisible),
  );
  const peer = snapshot?.peer;
  const openingName = usePresentedName(
    !snapshot && !locked && openingPeer && !privacy.isBlocked(openingPeer)
      ? openingPeer
      : "",
  );
  const { name: peerName, photo: avatar } = usePresentedPerson(
    invited && !requestVisible ? "" : (peer ?? ""),
    snapshot?.title,
    !invited,
  );
  const groupAvatar = usePreparedGroupAvatar(
    !peer && !snapshot?.invited && snapshot?.image
      ? snapshot.avatarAsset
      : undefined,
    true,
    true,
  );
  const profileMorph = peer ? `person:${peer}` : `group:${id}`;
  const self = identity.publicKey;
  const blocked = Boolean(peer && privacy.isBlocked(peer));
  const title = invited
    ? (requestVisible && (peerName || invitation?.name)) ||
      t("messages:marmot.invitations")
    : peer
      ? peerName
      : snapshot?.title ||
        (snapshot?.authorityReady
          ? t("messages:marmot.group")
          : t("messages:marmot.chatTitle"));
  const rows = snapshot?.messages;
  const targetAvailable = Boolean(
    target &&
    !blocked &&
    !snapshot?.invited &&
    !chatPreferences.hidden(id).includes(target) &&
    rows?.some(
      (row) =>
        row.id === target &&
        !row.deleted &&
        !row.invalidationStatus &&
        !privacy.isBlocked(row.sender) &&
        (row.expiresAt == null || row.expiresAt * 1000 > Date.now()),
    ),
  );
  useEffect(() => {
    if (
      !target ||
      !snapshot?.authorityReady ||
      !targetAvailable ||
      resolvedTarget
    )
      return;
    setResolvedTarget(true);
    setJump({ message: target });
  }, [resolvedTarget, snapshot?.authorityReady, target, targetAvailable]);
  const people = snapshot?.identities;
  const { byKey: contacts } = useContactDirectory();
  const mentionRoster = useMentionMembers(
    id,
    Boolean(snapshot && !snapshot.invited && !peer && composerFocused),
  );
  const mentionNames = useMemo(() => {
    const names = new Map<string, string>(
      people?.map((person) => [
        toNpub(person.id),
        contacts.get(person.id)?.name || person.name,
      ]),
    );
    for (const member of mentionRoster.members ?? [])
      names.set(member.npub, member.label);
    return names;
  }, [contacts, mentionRoster.members, people]);
  const pins = useSyncExternalStore(chatPreferences.subscribe, () =>
    chatPreferences.pinned(id),
  );
  const hidden = useSyncExternalStore(chatPreferences.subscribe, () =>
    chatPreferences.hidden(id),
  );
  const listened = useSyncExternalStore(chatPreferences.subscribe, () =>
    chatPreferences.listened(id),
  );
  const blockState = privacy.blocks.snapshot();
  const presentation = useMemo(
    () =>
      createAttachmentPresentation(
        marmotMedia,
        downloads,
        (target) => {
          const [group, message, source, index] = target;
          const state = window?.getState();
          if (
            state?.status !== "ready" ||
            lock.getState().locked ||
            group !== id ||
            state.snapshot.invited ||
            !state.snapshot.canSend ||
            (state.snapshot.peer && privacy.isBlocked(state.snapshot.peer)) ||
            chatPreferences.hidden(group).includes(message)
          )
            return;
          const row = state.snapshot.messages.find(
            (row) =>
              row.id === message &&
              row.sourceId === source &&
              !row.deleted &&
              !row.invalidationStatus &&
              (row.expiresAt == null || row.expiresAt * 1_000 > Date.now()) &&
              !privacy.isBlocked(row.sender),
          );
          const asset =
            row &&
            acceptedAttachments(row).find((asset) => asset.index === index);
          if (!row || !asset) return;
          return {
            kind: "marmot",
            target,
            sender: row.sender,
            expiresAt: row.expiresAt == null ? null : row.expiresAt * 1000,
            name: asset.name,
            hash: asset.plaintextHash,
            type: asset.type,
            total: asset.size ?? null,
            voice: speechSource(group, row, asset, identity.publicKey),
          };
        },
        () => navigation.isFocused() && isForeground(),
      ),
    [
      chatPreferences,
      downloads,
      marmotMedia,
      id,
      identity.publicKey,
      lock,
      navigation,
      privacy,
      window,
    ],
  );
  useSyncExternalStore(
    presentation.subscribeAvailability,
    presentation.availabilityRevision,
  );
  useLayoutEffect(() => () => presentation.stop(), [presentation]);
  useLayoutEffect(() => {
    presentation.reconcile();
    for (const row of snapshot?.messages ?? [])
      if (row.deleted || row.invalidationStatus)
        downloads.invalidate(id, row.id);
  }, [blockState, downloads, hidden, id, locked, presentation, snapshot]);
  useEffect(() => {
    if (
      !focused ||
      !foreground ||
      locked ||
      blocked ||
      snapshot?.invited ||
      !snapshot?.canSend
    )
      return;
    void speech.reconcile();
    const recent = [...snapshot.messages]
      .sort((left, right) => right.sentAt - left.sentAt)
      .slice(0, 16);
    for (const row of recent) {
      if (row.sender !== self || hidden.includes(row.id)) continue;
      for (const item of acceptedAttachments(row)) {
        const source = speechSource(id, row, item, self);
        if (source) speech.outgoing(source, row.sentAt);
      }
    }
  }, [
    blocked,
    focused,
    foreground,
    hidden,
    id,
    locked,
    self,
    snapshot,
    speech,
  ]);
  const canPresentOpenLater = Boolean(
    foreground && !locked && snapshot?.canSend && !snapshot.invited && !blocked,
  );
  const openLater = useOpenLater(
    id,
    window,
    snapshot,
    { active: focused && canPresentOpenLater, canPresent: canPresentOpenLater },
    hidden,
    blockState,
    navigation.isFocused,
  );
  const messages = useMemo(() => {
    const blocked = (key: string) =>
      key !== self &&
      (blockState.status !== "ready" || blockState.keys.has(key));
    const omitted = new Set(hidden);
    const played = new Set(listened);
    const names = new Map(people?.map((person) => [person.id, person.name]));
    const loaded = new Map(rows?.map((row) => [row.id, row]));
    const nameFor = (key: string) => contacts.get(key)?.name || names.get(key);
    const user = (key: string) => ({ _id: key, name: nameFor(key) });
    const deletionLabel = (source: MarmotMessage["deletionSource"]) =>
      t(
        source === "admin"
          ? "messages:marmot.removedByAdmin"
          : "messages:marmot.removedMessage",
      );
    const prepared = (rows ?? [])
      .filter((row) => {
        if ((row.system || !blocked(row.sender)) && !omitted.has(row.id))
          return true;
        preparedMessages.delete(row);
        return false;
      })
      .map((row): ChatMessage => {
        const sender = nameFor(row.sender);
        const pinned = pins.includes(row.id);
        const unheard = !played.has(row.id);
        const subject = row.system?.subject ?? row.system?.actor;
        const eventName =
          row.system?.name ||
          (subject && !blocked(subject) && nameFor(subject));
        const quote =
          row.replyPreview ??
          (row.eventKind === timeLockKind && row.replyTo
            ? loaded.get(row.replyTo)
            : undefined);
        const visibleQuote =
          quote && !blocked(quote.sender) && !omitted.has(quote.id)
            ? quote
            : undefined;
        const missingQuote =
          !quote && row.replyTo && !omitted.has(row.replyTo)
            ? row.replyTo
            : undefined;
        const context = [
          self,
          sender,
          pinned,
          unheard,
          eventName,
          missingQuote,
          (row.system ||
            row.deleted ||
            row.sharedContact ||
            row.invalidationStatus ||
            missingQuote ||
            row.eventKind === 1068) &&
            t,
        ];
        // Quote plans are cached separately. Their labels and relative
        // timestamps are formatted against the current presentation.
        const prior = visibleQuote ? undefined : preparedMessages.get(row);
        if (prior?.context.every((value, index) => value === context[index]))
          return prior.message;
        const status = row.sender === self ? delivery(row) : undefined;
        const attachments = acceptedAttachments(row);
        const attachment =
          row.attachments.length === 1 ? attachments[0] : undefined;
        const outgoingId =
          row.sender === self && row.token
            ? outgoingMessages.echoId(row.token)
            : undefined;
        const message: ChatMessage = {
          _id: row.id,
          rowKey: outgoingId ? outgoingRowKey(outgoingId) : undefined,
          direction: row.sender === self ? "outgoing" : "incoming",
          createdAt: row.sentAt * 1_000,
          user: { _id: row.sender, name: sender },
          sharedContact: row.sharedContact,
          text: row.system
            ? [t(groupActivity(row.system.type)[1]), eventName]
                .filter(Boolean)
                .join(" · ")
            : row.deleted
              ? deletionLabel(row.deletionSource)
              : row.sharedContact
                ? t("messages:sharedContact")
                : row.invalidationStatus && contactIdentity(row.text)
                  ? t("messages:unavailable")
                  : row.eventKind === 1068 &&
                      (!row.poll || row.invalidationStatus)
                    ? t("messages:marmot.unsupportedPoll")
                    : row.poll
                      ? row.poll.question
                      : row.eventKind === timeLockKind ||
                          row.eventKind === locationKind
                        ? ""
                        : row.text,
          location:
            row.eventKind === locationKind && !row.deleted
              ? messageLocation(row)
              : undefined,
          plainText:
            (row.eventKind === 9 || row.eventKind === 1111) &&
            !row.system &&
            !row.poll &&
            !row.deleted &&
            !row.invalidationStatus &&
            !row.attachments.length &&
            plainMessageText(row.text, row.content),
          pending: status === "pending",
          sent: status === "published" || status === "received",
          isFailed: status === "failed",
          isEdited: row.edited,
          videoNote:
            !row.deleted &&
            !row.invalidationStatus &&
            attachment?.round === true,
          singleVisual:
            !row.deleted &&
            !row.invalidationStatus &&
            Boolean(
              attachment &&
              !attachment.round &&
              (attachment.type.startsWith("image/") ||
                videoFile(attachment.name, attachment.type)),
            ),
          isMediaUnread:
            row.sender !== self &&
            unheard &&
            attachments.some(
              (item) =>
                item.type.startsWith("audio/") ||
                item.round ||
                item.name === "video-note.mp4",
            ),
          isPinned: pinned,
          system: Boolean(row.system),
          replyMessage: visibleQuote
            ? {
                _id: visibleQuote.id,
                text: visibleQuote.deleted
                  ? deletionLabel(visibleQuote.deletionSource)
                  : visibleQuote.invalidationStatus
                    ? t("messages:unavailableQuote")
                    : visibleQuote.eventKind === timeLockKind
                      ? t("messages:lockedMessage")
                      : visibleQuote.sharedContact
                        ? t("messages:sharedContact")
                        : visibleQuote.content
                          ? quoteText(
                              visibleQuote.content,
                              visibleQuote.text,
                              mentionNames,
                            )
                          : visibleQuote.text,
                user: user(visibleQuote.sender),
              }
            : missingQuote
              ? {
                  _id: missingQuote,
                  text: t("messages:unavailableQuote"),
                  user: { _id: "" },
                }
              : undefined,
          reactions:
            row.deleted || row.invalidationStatus
              ? []
              : messageReactions(row.reactions, self),
          row,
        };
        if (!visibleQuote) preparedMessages.set(row, { context, message });
        return message;
      });
    const alreadyNewestFirst = prepared.every(
      (message, index) =>
        index === 0 ||
        Number(prepared[index - 1].createdAt) >= Number(message.createdAt),
    );
    const ordered = alreadyNewestFirst
      ? prepared
      : prepared.sort((a, b) => Number(b.createdAt) - Number(a.createdAt));
    return ordered;
  }, [
    rows,
    contacts,
    people,
    blockState,
    hidden,
    listened,
    mentionNames,
    outgoingMessages,
    pins,
    self,
    t,
  ]);
  const locallyInitiated = Boolean(
    peer &&
    rows?.some(
      (row) =>
        row.token &&
        row.sender === self &&
        (delivery(row) === "published" || delivery(row) === "received"),
    ),
  );
  const gallery = useMemo(
    () => conversationMedia(id, messages),
    [id, messages],
  );
  useEffect(() => {
    if (peer && locallyInitiated && !blocked)
      privacy.noteInitiatedMessage(peer);
  }, [peer, locallyInitiated, blocked, privacy]);
  const canPresentText = Boolean(
    snapshot &&
    !snapshot.invited &&
    focused &&
    foreground &&
    !blocked &&
    !locked,
  );
  const viewport = useRef<ReturnType<typeof marmotViewport.open>>(undefined);
  useLayoutEffect(() => {
    if (!canPresentText) return;
    const owner = marmotViewport.open(id, (message, key) => {
      const state = window?.getState();
      if (
        state?.status !== "ready" ||
        state.snapshot.invited ||
        !state.snapshot.participating ||
        !navigation.isFocused() ||
        !isForeground() ||
        !features.getSnapshot().enabled.chats ||
        (state.snapshot.peer && privacy.isBlocked(state.snapshot.peer)) ||
        chatPreferences.hidden(id).includes(message)
      )
        return false;
      return state.snapshot.messages.some(
        (row) =>
          row.id === message &&
          row.sharedContact === key &&
          !row.deleted &&
          !row.invalidationStatus &&
          (row.expiresAt == null || row.expiresAt * 1000 > Date.now()),
      );
    });
    viewport.current = owner;
    return () => {
      viewport.current = undefined;
      owner.close();
    };
  }, [
    canPresentText,
    id,
    marmotViewport,
    window,
    navigation,
    features,
    privacy,
    chatPreferences,
  ]);
  useLayoutEffect(() => {
    if (!canPresentText || !rows) return;
    viewport.current?.update(
      rows.filter((row) => visible.has(row.id) && !hidden.includes(row.id)),
    );
  }, [canPresentText, hidden, id, marmotViewport, rows, visible, window]);
  const visibleIds = useMemo(() => [...visible], [visible]);
  const translated = useMessageTranslations(
    messages,
    visibleIds,
    focused && !snapshot?.invited && !blocked,
  );

  const showError = (reason: unknown) =>
    dialog.show({ title: translateError(reason), tone: "error" });
  function moveTo(message: string, query = "") {
    if (hidden.includes(message)) return;
    setPanel(null);
    setHighlight(query);
    setJump({ message });
    if (!messages.some((row) => row._id === message)) {
      void window?.jump(message).catch((reason) => {
        setJump(undefined);
        showError(reason);
      });
    }
  }
  useEffect(() => {
    if (!jump || !focused || !foreground || locked) return;
    const latest = "latest" in jump;
    const target = latest ? messages[0]?._id : jump.message;
    if (!target || (!latest && !messages.some((row) => row._id === target)))
      return;
    const task = requestAnimationFrame(() => {
      if (!navigation.isFocused() || lock.getState().locked) return;
      chatRef.current?.scrollToMessage(
        target,
        latest ? { viewPosition: 1, animated: false } : { isHighlighted: true },
      );
      setJump(undefined);
    });
    return () => cancelAnimationFrame(task);
  }, [focused, foreground, jump, lock, locked, messages, navigation]);
  const canSend = Boolean(
    snapshot?.canSend &&
    snapshot.lifecycle !== "reinitialized" &&
    !blocked &&
    !snapshot.invited,
  );
  const canQueueText = Boolean(
    snapshot && !blocked && canQueueConversationText(snapshot),
  );
  const groupCalls = useGroupCallWindow(
    id,
    callsEnabled && keepChatWindow && !peer && canSend,
  );
  const savedText = snapshot?.draft?.text ?? "";
  const savedReply = snapshot?.draft?.replyTo ?? null;
  const savedTextQueued =
    composer === undefined &&
    outgoingMessages.hasSubmittedDraft(id, savedText, savedReply);
  const draftText = composer ?? (savedTextQueued ? "" : savedText);
  // Android permission dialogs and system pickers pause the activity. Keep
  // the open tray attached to this chat until it loses focus or locks.
  const attachmentsAvailable = canQueueText && !locked;
  const allowAttachmentTray = attachmentsAvailable && focused;
  useEffect(() => {
    if (panel === "contact" && (!allowAttachmentTray || !foreground))
      setPanel(null);
  }, [allowAttachmentTray, foreground, panel]);
  // Changing the recording controls on route blur replays the send/record morph.
  const composerAvailable = attachmentsAvailable && foreground;
  const canEditText = composerAvailable && focused;
  const groupCreatedAt = useMemo(
    () => chatPreferences.groupCreatedAt(id),
    [chatPreferences, id],
  );
  const showGroupCreation = Boolean(
    snapshot &&
    !snapshot.invited &&
    !peer &&
    !snapshot.hasMoreBefore &&
    groupCreatedAt,
  );
  const timeline = useMemo<ChatMessage[]>(() => {
    if (!showGroupCreation || !groupCreatedAt) return translated.displayed;
    return [
      ...translated.displayed,
      {
        _id: `group-created:${id}`,
        direction: "incoming",
        createdAt: groupCreatedAt * 1000,
        user: { _id: self },
        text: t("messages:marmot.eventGroupCreated"),
        system: true,
      },
    ];
  }, [groupCreatedAt, id, self, showGroupCreation, t, translated.displayed]);
  const visibleEchoes = useMemo(() => {
    const echoes = new Map<string, string | null>();
    for (const { row } of timeline) {
      if (row?.sender !== self || !row.token) continue;
      const status = delivery(row);
      if (status !== "failed")
        echoes.set(row.token, status === "pending" ? null : row.id);
    }
    return echoes;
  }, [self, timeline]);
  useEffect(() => {
    if (!blocked && !locked) outgoingMessages.reconcile(id, visibleEchoes);
  }, [blocked, id, locked, outgoingMessages, queuedSends, visibleEchoes]);
  const sourceUnavailable = (send: OutgoingMessage) =>
    send.failure === "refused" ||
    (send.request.kind === "contact" &&
      privacy.isBlocked(send.request.publicKey)) ||
    Boolean(send.sourcePeer && privacy.isBlocked(send.sourcePeer));
  const localSends =
    blocked || locked
      ? []
      : queuedSends.filter(
          (send) =>
            !visibleEchoes.has(send.token) &&
            (!send.peer || !privacy.isBlocked(send.peer)),
        );
  const hiddenEcho = ({ row }: ChatMessage) =>
    Boolean(
      row?.sender === self &&
      row.token &&
      row.invalidationStatus &&
      outgoingMessages.echoId(row.token) === "",
    );
  const currentTimeline = timeline.some(hiddenEcho)
    ? timeline.filter((message) => !hiddenEcho(message))
    : timeline;
  const byLocalId = new Map(
    localSends.map((send) => [outgoingRowKey(send.id), send]),
  );
  const byUploadId = new Map(
    queuedSends.flatMap((message): [string, InlineUpload][] => {
      if (locked || blocked || sourceUnavailable(message)) return [];
      const { request } = message;
      if (request.kind !== "media") return [];
      const files = request.files.map(({ file }, index) => ({
        file,
        imagePath: outgoingMessages.imagePreview(message.id, index),
      }));
      const kind =
        files.length === 1 && files[0]?.file.presentation === "voice"
          ? "voice"
          : "media";
      return [[outgoingRowKey(message.id), { message, files, kind }]];
    }),
  );
  const projected: ChatMessage[] = invited
    ? requestVisible
      ? messages.filter((item) => item.row && item.row.sender !== self)
      : []
    : !localSends.length
      ? currentTimeline
      : [
          ...localSends.map((send): ChatMessage => {
            const key = outgoingRowKey(send.id);
            const entry = byUploadId.get(key);
            const file =
              entry?.files.length === 1 ? entry.files[0].file : undefined;
            const round = file?.presentation === "round";
            const reply = send.request.reply;
            const unavailable = sourceUnavailable(send);
            return {
              _id: key,
              rowKey: key,
              direction: "outgoing",
              user: { _id: self },
              sharedContact:
                !unavailable && send.request.kind === "contact"
                  ? send.request.publicKey
                  : undefined,
              text:
                send.failure === "refused"
                  ? t("messages:audienceChanged")
                  : unavailable
                    ? t("messages:unavailable")
                    : send.request.kind === "contact"
                      ? t("messages:sharedContact")
                      : outgoingText(send),
              location:
                !unavailable && send.request.kind === "location"
                  ? (locationFromText(send.request.body) ?? undefined)
                  : undefined,
              createdAt: send.createdAt,
              plainText:
                !unavailable &&
                send.request.kind === "text" &&
                plainMessageText(send.request.text),
              pending: !unavailable && send.status !== "failed",
              isFailed: unavailable || send.status === "failed",
              replyMessage:
                !unavailable && reply && typeof reply !== "string"
                  ? {
                      _id: reply.id,
                      text: reply.text,
                      user: { _id: reply.author },
                    }
                  : undefined,
              openLaterPreview:
                !unavailable && send.request.kind === "later"
                  ? send.request.requestedAt
                  : undefined,
              videoNote: round,
              singleVisual: Boolean(
                file &&
                !round &&
                (file.type.startsWith("image/") ||
                  videoFile(file.name, file.type)),
              ),
            };
          }),
          ...currentTimeline.filter(
            ({ row }) =>
              !row?.token ||
              row.sender !== self ||
              !localSends.some((send) => send.token === row.token),
          ),
        ];
  const [displayed, showReaction] = useOptimistic(
    projected,
    (rows, action: { id: string; emoji: string; remove: boolean }) =>
      rows.map((message) =>
        message._id === action.id &&
        message.row &&
        !message.row.deleted &&
        !message.row.invalidationStatus
          ? {
              ...message,
              reactions: messageReactions(message.row.reactions, self, action),
            }
          : message,
      ),
  );
  // Media, polls and contacts bypass Chat Kit's text send handler. A newly
  // queued item should reveal itself even if an Android share was picked with
  // the keyboard open. The MDK echo, progress and retries are the same send.
  const previousOutbox = useRef(queuedSends);
  useLayoutEffect(() => {
    const previous = previousOutbox.current;
    previousOutbox.current = queuedSends;
    const newest = queuedSends[0];
    if (
      !newest ||
      !focused ||
      !foreground ||
      locked ||
      blocked ||
      previous.some((entry) => entry.id === newest.id) ||
      (newest.request.kind !== "media" &&
        newest.request.kind !== "contact" &&
        newest.request.kind !== "poll")
    )
      return;
    void listRef.current?.scrollToEnd({ animated: false });
  }, [blocked, focused, foreground, locked, queuedSends]);
  const initialMessage =
    target ?? (snapshot?.firstUnread ? undefined : opening.position?.id);
  const initialMessageIndex = initialMessage
    ? displayed.findIndex((row) => row._id === initialMessage)
    : -1;
  const rememberedScroll = opening.position?.scroll;
  const initialScrollOffset =
    !target &&
    initialMessageIndex >= 0 &&
    rememberedScroll &&
    rememberedScroll.generation === snapshot?.generation &&
    rememberedScroll.sequence === snapshot?.sequence
      ? rememberedScroll.y
      : undefined;
  const rememberScroll = useCallback(
    (event: NativeSyntheticEvent<NativeScrollEvent>) => {
      if (navigation.isFocused() && isForeground() && !lock.getState().locked)
        conversations.rememberOffset(
          id,
          target,
          event.nativeEvent.contentOffset.y,
        );
    },
    [conversations, id, lock, navigation, target],
  );
  const canSendFromWindow = (text = false) => {
    const state = conversations.get(id, target)?.window?.getState();
    return Boolean(
      state?.status === "ready" &&
      state.snapshot.lifecycle !== "reinitialized" &&
      features.getSnapshot().enabled.chats &&
      isCurrent() &&
      marmotSession.revision() === accountRevision &&
      (text
        ? canQueueConversationText(state.snapshot)
        : state.snapshot.canSend) &&
      !state.snapshot.invited &&
      navigation.isFocused() &&
      !lock.getState().locked &&
      !(state.snapshot.peer && privacy.isBlocked(state.snapshot.peer)),
    );
  };
  const canDispatch = () => isForeground() && canSendFromWindow();
  const canDispatchText = () => isForeground() && canSendFromWindow(true);
  function liveMessage(messageId: string) {
    const state = window?.getState();
    if (
      state?.status !== "ready" ||
      state.snapshot.invited ||
      chatPreferences.hidden(id).includes(messageId)
    )
      return;
    const row = state.snapshot.messages.find((item) => item.id === messageId);
    if (
      row &&
      !row.system &&
      !row.deleted &&
      !row.invalidationStatus &&
      !privacy.isBlocked(row.sender) &&
      (row.expiresAt == null || row.expiresAt * 1000 > Date.now())
    )
      return row;
  }
  function reactToMessage(message: ChatMessage, emoji: string) {
    if (!canDispatch() || reacting.current.has(message._id)) return;
    const row = liveMessage(message._id);
    if (!row) return;
    const remove = row.reactions.some(
      (item) => item.emoji === emoji && item.own,
    );
    reacting.current.add(row.id);
    startTransition(async () => {
      showReaction({ id: row.id, emoji, remove });
      try {
        await marmotChats.reactToMessage(id, row.id, emoji, remove);
      } catch (reason) {
        if (canDispatch()) showError(reason);
      } finally {
        reacting.current.delete(row.id);
      }
    });
  }
  const run = (fn: () => Promise<unknown>) => {
    if (canDispatch()) void fn().catch(showError);
  };
  async function recipients() {
    const members = peer
      ? [self, peer]
      : (await marmotChats.groupMemberIds([id]))[id];
    return recipientAccounts(self, members);
  }
  async function sendLocation(body: string) {
    const target = composerReply();
    const audience = await recipients();
    if (!canEnqueueText()) return;
    await outgoingMessages.enqueue(id, {
      kind: "location",
      body,
      recipients: audience,
      reply: target,
      peer: peer ?? undefined,
    });
  }

  function deletionTargets(ids: ReadonlySet<string>) {
    const state = window?.getState();
    if (
      !ids.size ||
      state?.status !== "ready" ||
      state.snapshot.invited ||
      !navigation.isFocused() ||
      !isForeground() ||
      lock.getState().locked
    )
      return;
    const hidden = chatPreferences.hidden(id);
    const targets = state.snapshot.messages.filter(
      (row) =>
        ids.has(row.id) &&
        !row.system &&
        !hidden.includes(row.id) &&
        (row.expiresAt == null || row.expiresAt * 1000 > Date.now()),
    );
    if (targets.length === ids.size) return targets;
  }

  function canDeleteForEveryone(row: MarmotMessage) {
    return (
      !row.deleted &&
      row.sender === self &&
      (delivery(row) === "published" || delivery(row) === "received")
    );
  }

  function requestDeletion(messageIds: readonly string[]) {
    const ids = new Set(messageIds);
    const targets = deletionTargets(ids);
    if (!targets) return;
    const actions: [DialogAction, ...DialogAction[]] = [
      { label: t("common:cancel"), tone: "cancel" },
      {
        label: t("messages:marmot.deleteForMe"),
        tone: "neutral",
        onSelect: () => {
          void (async () => {
            if (!deletionTargets(ids)) return;
            for (const messageId of ids) {
              if (marmotSession.revision() !== accountRevision) return;
              const row = deletionTargets(new Set([messageId]))?.[0];
              if (!row) continue;
              if (
                row.sender === self &&
                row.invalidationStatus === "local_publish_failed"
              ) {
                const outcome = await marmotChats.discardFailedSend(id, row.id);
                if (marmotSession.revision() !== accountRevision) return;
                if (outcome !== "discarded") continue;
              } else chatPreferences.hide(id, row.id);
              speech.invalidateMessage(id, row.id);
              downloads.invalidate(id, row.id);
              derivedText.remove(id, [row.id]);
            }
          })().catch(showError);
        },
      },
    ];
    if (canDispatch() && targets.every(canDeleteForEveryone))
      actions.push({
        label: t("messages:marmot.deleteForEveryone"),
        tone: "danger",
        onSelect: () =>
          run(async () => {
            const selected = deletionTargets(ids);
            if (!selected?.every(canDeleteForEveryone)) return;
            for (const row of selected) {
              if (!canDispatch()) return;
              const current = deletionTargets(new Set([row.id]))?.[0];
              if (!current || !canDeleteForEveryone(current)) continue;
              await marmotChats.deleteMessage(id, row.id);
              derivedText.remove(id, [row.id]);
              speech.invalidateMessage(id, row.id);
              downloads.invalidate(id, row.id);
            }
          }),
      });
    void dialog.show({
      title: t("chatKit:labels.actionDelete"),
      dismissible: false,
      actions,
    });
  }

  const writeDraft = useCallback(
    function persistDraft(text: string, target: string | null) {
      const revision = ++draftWriteRevision.current;
      const draft = { text, target };
      draftWrites.current = draftWrites.current
        .then(async () => {
          if (draftWriteRevision.current !== revision) return false;
          if (!isCurrent() || marmotSession.revision() !== accountRevision) {
            deferredDraft.current = draft;
            return false;
          }
          await marmotChats.saveDraft(id, text, target);
          return true;
        })
        .then((saved) => {
          if (!saved) return;
          if (draftWriteRevision.current === revision) {
            if (
              deferredDraft.current?.text === draft.text &&
              deferredDraft.current.target === draft.target
            )
              deferredDraft.current = undefined;
          }
        })
        .catch((reason: unknown) => {
          if (draftWriteRevision.current !== revision) return;
          if (!isCurrent() || marmotSession.revision() !== accountRevision) {
            deferredDraft.current = draft;
            return;
          }
          // Only session interruptions are replayed automatically. Re-queueing
          // a rejected write here opened a new dialog on every rerender.
          deferredDraft.current = undefined;
          void dialog.show({
            title: t("messages:updateError"),
            message: String(translateError(reason)),
            tone: "error",
            dismissible: false,
            actions: [
              {
                label: t("common:retry"),
                tone: "primary",
                onSelect: () => {
                  if (draftWriteRevision.current === revision)
                    persistDraft(draft.text, draft.target);
                },
              },
              { label: t("common:cancel"), tone: "cancel" },
            ],
          });
        });
    },
    [
      accountRevision,
      dialog,
      id,
      isCurrent,
      marmotSession,
      marmotChats,
      t,
      translateError,
    ],
  );
  function saveDraft(text: string, target: string | null) {
    setComposer(text);
    if (text.trim()) textDraftSubmitted.current = false;
    draftWriteRevision.current += 1;
    if (!canDispatchText()) {
      deferredDraft.current = { text, target };
      return;
    }
    deferredDraft.current = undefined;
    writeDraft(text, target);
  }
  useEffect(() => {
    if (!canEditText) return;
    const deferred = deferredDraft.current;
    if (!deferred) return;
    deferredDraft.current = undefined;
    writeDraft(deferred.text, deferred.target);
  }, [canEditText, snapshot?.generation, writeDraft]);
  function canEnqueueText() {
    if (
      !canEditText ||
      !isCurrent() ||
      !navigation.isFocused() ||
      !isForeground() ||
      lock.getState().locked ||
      (peer && privacy.isBlocked(peer))
    )
      return false;
    const current = conversations.get(id, target)?.window?.getState();
    return (
      current?.status !== "ready" || canQueueConversationText(current.snapshot)
    );
  }
  function composerReply() {
    return reply
      ? { id: reply._id, text: reply.text, author: String(reply.user._id) }
      : composer === undefined && !savedTextQueued
        ? savedReply
        : null;
  }
  function submitText(text: string) {
    if (!canEnqueueText() || textDraftSubmitted.current) return;
    try {
      void outgoingMessages.enqueue(id, {
        kind: "text",
        text,
        reply: composerReply(),
        peer: peer ?? undefined,
      });
      textDraftSubmitted.current = true;
      setReply(null);
      saveDraft("", null);
    } catch (reason) {
      showError(reason);
    }
  }
  function shareContact(publicKey: string) {
    if (
      !canEnqueueText() ||
      publicKey === self ||
      privacy.isBlocked(publicKey) ||
      !directory.get(publicKey)
    )
      return false;
    try {
      void outgoingMessages.enqueue(id, {
        kind: "contact",
        publicKey,
        reply: composerReply(),
        peer: peer ?? undefined,
      });
      setPanel(null);
      setReply(null);
      saveDraft(draftText, null);
      return true;
    } catch (reason) {
      showError(reason);
      return false;
    }
  }
  const onVisible = useCallback(
    ({
      viewableItems,
    }: {
      viewableItems: { item: ChatMessage; isViewable: boolean }[];
    }) => {
      if (!visibleGeneration || !isForeground() || lock.getState().locked)
        return;
      const next = new Set(
        viewableItems
          .filter(({ isViewable }) => isViewable)
          .map(({ item }) => item._id),
      );
      setVisibility((previous) =>
        previous?.generation === visibleGeneration &&
        next.size === previous.ids.size &&
        [...next].every((key) => previous.ids.has(key))
          ? previous
          : { generation: visibleGeneration, ids: next },
      );
    },
    [lock, visibleGeneration],
  );
  useEffect(() => {
    if (
      !focused ||
      !foreground ||
      locked ||
      snapshot?.invited ||
      blocked ||
      !navigation.isFocused() ||
      lock.getState().locked
    )
      return;
    const latest = messages.reduce<ChatMessage | undefined>(
      (selected, item) =>
        item.row &&
        visible.has(item._id) &&
        (!selected || Number(item.createdAt) > Number(selected.createdAt))
          ? item
          : selected,
      undefined,
    );
    if (!latest?.row) return;
    conversations.remember(
      id,
      target,
      latest === messages[0] && !snapshot?.hasMoreAfter
        ? undefined
        : latest._id,
    );
    if (latest._id === lastRead.current) return;
    lastRead.current = latest._id;
    void marmotChats.markRead(id, latest._id).catch(() => {
      if (lastRead.current === latest._id) lastRead.current = undefined;
    });
  }, [
    blocked,
    conversations,
    focused,
    foreground,
    id,
    lock,
    locked,
    marmotChats,
    messages,
    navigation,
    snapshot?.hasMoreAfter,
    snapshot?.invited,
    target,
    visible,
  ]);
  async function page(direction: "older" | "latest") {
    if (
      !window ||
      pagingWindow.current === window ||
      !navigation.isFocused() ||
      !isForeground() ||
      lock.getState().locked
    )
      return;
    pagingWindow.current = window;
    setFailedHistoryWindow(undefined);
    setPaging(true);
    try {
      const anchor = messages.find((item) => visible.has(item._id))?._id;
      if (
        direction === "older" &&
        anchor &&
        snapshot &&
        snapshot.messages.length >= 160
      )
        await window.anchor(anchor);
      await window.page(direction);
      if (direction === "latest") {
        conversations.remember(id, target);
        setJump({ latest: true });
      }
    } catch (reason) {
      if (direction === "older") setFailedHistoryWindow(window);
      showError(reason);
    } finally {
      if (pagingWindow.current === window) {
        pagingWindow.current = undefined;
        setPaging(false);
      }
    }
  }

  function cancelOutgoing(key: string) {
    void outgoingMessages.cancel(id, key).catch(showError);
  }

  function retryOutgoing(key: string) {
    try {
      outgoingMessages.retry(id, key);
    } catch (reason) {
      showError(reason);
    }
  }

  function outgoingStatusLabel(status: OutgoingMessage["status"]) {
    if (status === "preparing") return t("messages:messagePreparing");
    if (status === "queued") return t("messages:messageQueued");
    if (status === "uploading") return t("messages:messageUploading");
    return t("messages:messageSending");
  }

  function recordingPermission(title: string) {
    void dialog.show({
      title,
      actions: [
        { label: t("common:cancel"), tone: "cancel" },
        {
          label: t("common:openDeviceSettings"),
          tone: "primary",
          run: () => Linking.openSettings(),
        },
      ],
    });
  }
  function recordingTooShort(title: string) {
    if (!canRecord()) return;
    if (Platform.OS === "android") ToastAndroid.show(title, ToastAndroid.SHORT);
    else void dialog.show({ title });
  }
  function recordingFailed() {
    if (canRecord())
      void dialog.show({
        title: t("messages:voiceRecordingFailed"),
        tone: "error",
      });
  }

  async function sendMedia(files: MarmotUpload[], caption?: string) {
    if (!canEnqueueText() || !files.length) return false;
    const revision = draftWriteRevision.current;
    const currentReplyRevision = replyRevision.current;
    try {
      await outgoingMessages.enqueue(id, {
        kind: "media",
        files,
        caption: (caption ?? draftText).trim() || null,
        reply: composerReply(),
        peer: peer ?? undefined,
      });
      if (
        isCurrent() &&
        draftWriteRevision.current === revision &&
        replyRevision.current === currentReplyRevision
      ) {
        setReply(null);
        if (draftText || reply || savedReply) saveDraft("", null);
      }
      return true;
    } catch (reason) {
      if (
        isCurrent() &&
        navigation.isFocused() &&
        isForeground() &&
        !lock.getState().locked &&
        !(reason instanceof Error && reason.name === "AbortError")
      )
        showError(reason);
      return false;
    }
  }

  async function sendLater(time: number) {
    const text = draftText.trim();
    if (!canEnqueueText() || textDraftSubmitted.current || !text) return;
    const revision = draftWriteRevision.current;
    const target = composerReply();
    textDraftSubmitted.current = true;
    try {
      const audience = await recipients();
      if (!canEnqueueText() || draftWriteRevision.current !== revision) {
        textDraftSubmitted.current = false;
        return;
      }
      void outgoingMessages.enqueue(id, {
        kind: "later",
        recipients: audience,
        text,
        requestedAt: time,
        reply: target,
        peer: peer ?? undefined,
      });
      setLater(null);
      setReply(null);
      saveDraft("", null);
    } catch (reason) {
      textDraftSubmitted.current = false;
      if (canEnqueueText()) showError(reason);
    }
  }

  function openLaterPicker() {
    if (!isCurrent() || !canEnqueueText() || !draftText.trim()) return;
    Keyboard.dismiss();
    setLater(Date.now());
  }

  function openProfile() {
    if (!snapshot || snapshot.invited || !isCurrent() || lock.getState().locked)
      return;
    if (
      reopenClosingRoute?.(
        route.key,
        (candidate) =>
          candidate.name === (peer ? "person/[key]" : "chat/[key]") &&
          profileMorphParam(candidate.params) === profileMorph,
      )
    ) {
      tapFeedback();
      return;
    }
    if (!navigation.isFocused()) return;
    tapFeedback();
    if (peer) {
      router.push({
        pathname: "/person/[key]",
        params: { key: peer, profileMorph },
      });
      return;
    }
    const destination = conversationRoute(id, "details");
    router.push({
      ...destination,
      params: {
        ...destination.params,
        profileMorph,
      },
    });
  }

  const unavailableTarget =
    target && snapshot?.authorityReady && !targetAvailable && !resolvedTarget;
  // The shared chat/profile back button lives above the entire scene. An
  // inline attachment sheet owns navigation until it finishes closing.
  const trayOpen = useStore(attachmentTray, Boolean);
  const showHeader = Boolean(
    snapshot && !error && !unavailableTarget && !trayOpen,
  );
  const [profileLayout, setProfileLayout] = useState<LayoutRectangle>();
  const measureProfile = useCallback(
    ({ nativeEvent: { layout } }: LayoutChangeEvent) => {
      setProfileLayout((current) =>
        current?.x === layout.x &&
        current.y === layout.y &&
        current.width === layout.width &&
        current.height === layout.height
          ? current
          : layout,
      );
    },
    [],
  );
  useChatNavigation(
    useMemo(
      () =>
        showHeader
          ? {
              profile: profileMorph,
              onBack: searching ? closeSearch : goBack,
              revealMessage(message: string) {
                const state = window?.getState();
                if (
                  state?.status !== "ready" ||
                  state.snapshot.invited ||
                  chatPreferences.hidden(id).includes(message) ||
                  !state.snapshot.messages.some(
                    (row) =>
                      row.id === message &&
                      !row.deleted &&
                      !row.invalidationStatus &&
                      !privacy.isBlocked(row.sender) &&
                      (row.expiresAt == null ||
                        row.expiresAt * 1000 > Date.now()),
                  )
                )
                  return false;
                setPanel(null);
                setHighlight("");
                setJump({ message });
                return true;
              },
              topOffset: chromeOffset,
              tint: material.headerTint,
              profileLayout,
            }
          : undefined,
      [
        chromeOffset,
        chatPreferences,
        window,
        id,
        privacy,
        closeSearch,
        goBack,
        material.headerTint,
        profileLayout,
        profileMorph,
        searching,
        showHeader,
      ],
    ),
  );

  if (unavailableTarget)
    return (
      <Screen navigationHeader={<ScreenHeader title={title} onBack={goBack} />}>
        <Empty
          icon="chat"
          detail=""
          title={t("messages:sharedMedia.messageUnavailable")}
        />
      </Screen>
    );
  const pendingOnOpen =
    (!snapshot || error) &&
    focused &&
    foreground &&
    !locked &&
    privacy.blocks.ready() &&
    isCurrent()
      ? localSends
          .filter(
            (send) => send.status !== "failed" && !sourceUnavailable(send),
          )
          .map((send) => ({
            token: send.id,
            text: outgoingText(send) || t("messages:messagePending"),
          }))
      : undefined;
  if (error)
    return (
      <ChatOpening
        title={title}
        onBack={goBack}
        pending={pendingOnOpen}
        state={{
          kind: "unavailable",
          detail: translateError({ code: error }),
          retry,
        }}
      />
    );
  if (!snapshot)
    return (
      <ChatOpening
        title={title}
        onBack={goBack}
        state={{ kind: "opening", recipient: openingName }}
        pending={pendingOnOpen}
      />
    );

  const menu = [
    { id: "search", title: t("messages:marmot.searchConversation") },
    ...(pins.length
      ? [
          {
            id: "pins",
            title: t(
              pins.length === 1
                ? "messages:pinnedMessage"
                : "messages:pinnedMessages",
            ),
          },
        ]
      : []),
    ...(canQueueText
      ? [{ id: "poll", title: t("messages:marmot.newPoll") }]
      : []),
    ...(canEditText && draftText.trim()
      ? [{ id: "openLater", title: t("messages:openLater") }]
      : []),
  ];

  const pinPosition = pins.length ? pinOffset % pins.length : 0;
  const pin = pins[pins.length - 1 - pinPosition];
  const pinned = pin && messages.find((message) => message._id === pin);
  function selectMenuAction(action: string) {
    switch (action) {
      case "search":
        setSearchQuery("");
        setPanel("search");
        break;
      case "poll":
        if (canEnqueueText()) setPanel(action);
        break;
      case "pins": {
        if (!pins.length) break;
        if (pin) moveTo(pin);
        setPinOffset(pinPosition + 1);
        break;
      }
      case "openLater":
        openLaterPicker();
        break;
    }
  }

  const draftPresentation = projectMentions(draftText, mentionNames);
  const candidate =
    !peer && canSend && composerFocused && !searching
      ? mentionAt(draftPresentation.text, selection)
      : undefined;
  const mention =
    candidate &&
    !draftPresentation.mentions.some(
      (span) => span.start < candidate.end && candidate.start < span.end,
    )
      ? candidate
      : undefined;

  const toolsActive = focused && foreground && !locked && !blocked;
  const canForward = (message: ChatMessage) =>
    !message.isViewOnce &&
    !!message.row &&
    canForwardMessage(message.row) &&
    (!message.sharedContact || !privacy.isBlocked(message.sharedContact));
  function forward(message: ChatMessage, index?: number) {
    if (!toolsActive || !canDispatchText() || !canForward(message)) return;
    const live = liveMessage(message._id);
    if (
      !live ||
      !canForwardMessage(live) ||
      live.sourceId !== message.row?.sourceId
    )
      return;
    if (
      index != null &&
      !acceptedAttachments(live).some((item) => item.index === index)
    )
      return;
    setSelectedId(live.id);
    setForwardAttachment(index);
    setPanel("forward");
  }
  const selected =
    toolsActive && selectedId && !hidden.includes(selectedId)
      ? snapshot.messages.find(
          (row) =>
            row.id === selectedId &&
            !row.deleted &&
            !row.invalidationStatus &&
            !privacy.isBlocked(row.sender),
        )
      : undefined;
  const searchLabel = t("messages:marmot.searchConversation");

  const header = (
    <View
      pointerEvents="box-none"
      style={[styles.header, { direction: kit.rtl ? "rtl" : "ltr" }]}
    >
      <View pointerEvents="none" style={styles.headerBackSpace} />
      {searching ? (
        <View style={styles.headerIdentity}>
          <Search
            accessibilityLabel={searchLabel}
            placeholder={searchLabel}
            value={searchQuery}
            onChangeText={setSearchQuery}
            maxLength={128}
            autoFocus={panel === "search"}
          />
        </View>
      ) : (
        <>
          <GlassSurface
            preset="control"
            elevation="none"
            lensTint={material.headerTint}
            onLayout={measureProfile}
            style={[styles.headerCapsule, styles.headerIdentity]}
          >
            {snapshot.invited ? (
              <Ink
                kind="heading"
                numberOfLines={1}
                style={styles.invitationTitle}
              >
                {title}
              </Ink>
            ) : (
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={title}
                style={styles.profileLink}
                onPress={openProfile}
              >
                <ProfileElement profile={profileMorph} part="avatar">
                  <GlassAvatar
                    size="md"
                    name={title}
                    identityKey={peer ?? id}
                    src={peer ? avatar : groupAvatar}
                  />
                </ProfileElement>
                <ProfileElement
                  profile={profileMorph}
                  part="name"
                  style={styles.profileNameSlot}
                >
                  <Ink
                    kind="heading"
                    numberOfLines={1}
                    style={styles.profileName}
                  >
                    {title}
                  </Ink>
                </ProfileElement>
              </Pressable>
            )}
          </GlassSurface>
          {!snapshot.invited && (
            <GlassSurface
              preset="control"
              elevation="none"
              lensTint={material.headerTint}
              style={[styles.headerCapsule, styles.headerActions]}
            >
              {callsEnabled && peer && !blocked && (
                <IconButton
                  icon="phone"
                  label={t("messages:call")}
                  tone="plain"
                  onPress={() => {
                    if (!privacy.isBlocked(peer))
                      router.push({
                        pathname: "/call/[key]",
                        params: { key: peer },
                      });
                  }}
                />
              )}
              {callsEnabled && !peer && canSend && (
                <GroupCallHeaderButton
                  canDispatch={() => navigation.isFocused() && canDispatch()}
                />
              )}
              <ActionMenu
                label={t("messages:marmot.chatOptions")}
                actions={menu}
                onSelect={selectMenuAction}
              >
                <View style={styles.menuButton}>
                  <View style={styles.verticalMenu}>
                    <Icon name="more" color={kit.colors.text} />
                  </View>
                </View>
              </ActionMenu>
            </GlassSurface>
          )}
        </>
      )}
    </View>
  );

  const chrome = (
    <View
      pointerEvents={trayOpen ? "none" : "box-none"}
      accessibilityElementsHidden={trayOpen}
      importantForAccessibility={trayOpen ? "no-hide-descendants" : "auto"}
      onLayout={({ nativeEvent }) => setChromeHeight(nativeEvent.layout.height)}
      style={[
        styles.chrome,
        { top: safeTop + chromeOffset, left: safeLeft, right: safeRight },
      ]}
    >
      {chromeOffset > 0 && (
        <View
          pointerEvents="none"
          style={[
            StyleSheet.absoluteFill,
            { top: -chromeOffset, backgroundColor: kit.colors.background },
          ]}
        />
      )}
      {callsEnabled && !peer && !searching && canSend ? (
        <MarmotActiveCall
          group={id}
          discovery={groupCalls}
          members={mentionRoster.members}
          canStart
          header={header}
        />
      ) : (
        header
      )}
      {!snapshot.invited && (
        <>
          {!searching && !blocked && !locked && <HistoryNotice group={id} />}
          {!searching &&
            !blocked &&
            !locked &&
            snapshot.lifecycle === "reinitialized" && (
              <SuccessorNotice group={id} />
            )}
          {!searching && !blocked && !locked && pin && (
            <GlassSurface
              preset="control"
              elevation="none"
              lensTint={material.headerTint}
              style={[styles.pin, { direction: kit.rtl ? "rtl" : "ltr" }]}
            >
              <Pressable
                accessibilityRole="button"
                accessibilityHint={
                  pins.length > 1 ? t("messages:nextPinnedMessage") : undefined
                }
                onPress={() => selectMenuAction("pins")}
                style={styles.pinTarget}
              >
                <Icon name="pin" color={kit.colors.text} size={17} />
                <View style={styles.pinLabel}>
                  <Ink
                    kind="caption"
                    numberOfLines={1}
                    accessibilityLiveRegion="polite"
                  >
                    {pins.length > 1
                      ? t("messages:pinnedPosition", {
                          current: pinPosition + 1,
                          total: pins.length,
                        })
                      : t("messages:pinnedMessage")}
                  </Ink>
                  {pinned &&
                    !pinned.row?.deleted &&
                    !pinned.row?.invalidationStatus && (
                      <Ink numberOfLines={1} kind="caption" muted>
                        {pinned.text ||
                          (pinned.row?.eventKind === timeLockKind
                            ? t("messages:lockedMessage")
                            : pinned.location
                              ? t("messages:mediaLocation")
                              : t("messages:marmot.mediaAndFiles"))}
                      </Ink>
                    )}
                </View>
              </Pressable>
              <IconButton
                icon="unpin"
                label={t("messages:unpinMessage")}
                tone="plain"
                onPress={() => {
                  chatPreferences.setPin(id, pin, false);
                  setPinOffset(0);
                }}
              />
            </GlassSurface>
          )}
          {searching && toolsActive && (
            <ConversationSearch
              group={id}
              messages={snapshot.messages}
              query={searchQuery}
              onSelect={(message, term) => {
                Keyboard.dismiss();
                moveTo(message, term);
              }}
            />
          )}
          {panel === "edits" && selected && (
            <MessageEditHistory
              key={selected.id}
              group={id}
              message={selected.id}
              onClose={() => setPanel(null)}
            />
          )}
          {snapshot.hasMoreAfter && (
            <Action size="sm" onPress={() => void page("latest")}>
              {t("messages:latest")}
            </Action>
          )}
        </>
      )}
    </View>
  );

  const conversation = (
    <>
      {(!invited || requestVisible) && (
        <>
          <AttachmentTrayBoundary tray={attachmentTray}>
            <Chat<ChatMessage>
              {...kit}
              enableGestureHandlerRootView={false}
              enableKeyboardProvider={false}
              isConversationActive={keepChatWindow && !locked && foreground}
              labels={
                peer
                  ? kit.labels
                  : {
                      ...kit.labels,
                      emptyChatText: t("messages:marmot.emptyGroup"),
                    }
              }
              messages={displayed}
              isDayAnimationEnabled={false}
              chatRef={chatRef}
              messagesContainerRef={listRef}
              highlightText={highlight}
              user={{ _id: self }}
              mediaPlayback={{
                isAutoPlayNextEnabled: false,
                isRoundVideoAutoplayEnabled: false,
                isFloatingRoundNoteEnabled: false,
                isNowPlayingBarEnabled: false,
                onMediaRead: (message) =>
                  chatPreferences.markListened(id, String(message._id)),
              }}
              mediaTransfer={{
                onDownload: (message) =>
                  presentation.download(String(message._id), false),
                onCancel: (message) => {
                  const entry = byLocalId.get(String(message._id));
                  if (entry) cancelOutgoing(entry.id);
                  else presentation.cancel(String(message._id));
                },
              }}
              isGroupChat={!peer}
              renderAvatar={
                !peer && !invited
                  ? ({ currentMessage }) => (
                      <Avatar
                        publicKey={String(currentMessage.user._id)}
                        name={currentMessage.user.name ?? t("common:unknown")}
                        size="sm"
                      />
                    )
                  : undefined
              }
              forceRTL={kit.rtl}
              firstUnreadMessageId={snapshot.firstUnread ?? undefined}
              renderScrollToBottomUnreadCount={(count) => ({
                accessibilityLabel:
                  count > 0
                    ? `${t("messages:jumpToLatest")}, ${t("messages:unreadCount", { count })}`
                    : t("messages:jumpToLatest"),
                content: <CountBadge count={count} tone="accent" />,
              })}
              text={draftText}
              textInputRef={composerRef}
              textInputProps={{
                editable: canEditText,
                onFocus: () => setComposerFocused(true),
                onBlur: () => setComposerFocused(false),
                onSelectionChange: ({ nativeEvent }) =>
                  setSelection(nativeEvent.selection),
              }}
              renderComposer={(props) => {
                const presentation = projectMentions(
                  props.text ?? "",
                  mentionNames,
                );
                return (
                  <Composer
                    {...props}
                    text={presentation.text}
                    textInputProps={{
                      ...props.textInputProps,
                      onChangeText: (next) =>
                        props.textInputProps?.onChangeText?.(
                          editMentionText(presentation, next),
                        ),
                    }}
                  />
                );
              }}
              renderBubble={(props) => {
                const message = props.currentMessage;
                const row = message?.row;
                const pendingSend = message?.pending
                  ? byLocalId.get(message._id)
                  : undefined;
                const plain =
                  message?.plainText &&
                  !plugins.mayMatch(message.text) &&
                  !kit.rtl &&
                  !/[\p{Script=Hebrew}\p{Script=Arabic}]/u.test(message.text) &&
                  !message.sharedContact &&
                  !message.originalText &&
                  !message.isViewOnce;
                const overlayTime =
                  !locked &&
                  !blocked &&
                  message?.singleVisual &&
                  !message.isViewOnce &&
                  !message.text.trim();
                const groupedFiles =
                  !!row &&
                  row.attachments.length > 1 &&
                  acceptedAttachments(row).some(
                    (item) =>
                      !item.type.startsWith("image/") &&
                      !videoFile(item.name, item.type) &&
                      !audioFile(item.name, item.type),
                  );
                const MessageBubble =
                  toolsActive &&
                  !invited &&
                  row &&
                  (row.deleted ||
                    (message.plainText &&
                      !message.replyMessage &&
                      !message.originalText &&
                      !message.sharedContact &&
                      !message.isViewOnce &&
                      !plugins.mayMatch(message.text)))
                    ? TextActionBubble
                    : Bubble;
                const bubble = (
                  <MessageBubble
                    {...props}
                    isMessageGestureEnabled={
                      groupedFiles ? false : props.isMessageGestureEnabled
                    }
                    reactions={
                      row &&
                      !invited &&
                      !row.system &&
                      !row.deleted &&
                      !row.invalidationStatus
                        ? props.reactions
                        : undefined
                    }
                    renderMessageText={
                      plain ? undefined : props.renderMessageText
                    }
                    renderCustomView={
                      plain ? undefined : props.renderCustomView
                    }
                    messageTextProps={{
                      ...props.messageTextProps,
                      ...(plain && row?.content
                        ? { url: false, email: false, phone: false }
                        : {}),
                      linkProps,
                    }}
                    isCustomViewBottom={
                      message?.singleVisual
                        ? overlayTime
                        : props.isCustomViewBottom
                    }
                    formatTimeLabel={(item, label) => {
                      const time = item.isEdited
                        ? label.replace(
                            kit.labels.edited + " ",
                            kit.labels.edited + " · ",
                          )
                        : label;
                      const source = row?.historyImport;
                      if (!source) return time;
                      return t(
                        source === "backup"
                          ? "messages:marmot.fromBackup"
                          : "messages:marmot.fromLinkedDevice",
                        { time },
                      );
                    }}
                    mediaOverlay={
                      overlayTime
                        ? { background: <MediaTimestampBackground /> }
                        : undefined
                    }
                    renderTicks={
                      pendingSend
                        ? () => {
                            return (
                              <View
                                accessible
                                accessibilityLabel={outgoingStatusLabel(
                                  pendingSend.status,
                                )}
                                testID="message-status-pending"
                                style={styles.recipientConfirmation}
                              >
                                <Icon
                                  name="time"
                                  size={12}
                                  color={
                                    overlayTime
                                      ? kit.theme.colors?.mediaTimeText
                                      : kit.theme.colors?.outgoingMeta
                                  }
                                />
                              </View>
                            );
                          }
                        : row?.sender === self && delivery(row) === "received"
                          ? () => (
                              <View
                                accessible
                                accessibilityLabel={t(
                                  "messages:marmot.recipientConfirmed",
                                )}
                                style={styles.recipientConfirmation}
                              >
                                <Icon
                                  name="check"
                                  size={10}
                                  color={
                                    overlayTime
                                      ? kit.theme.colors?.mediaTimeText
                                      : kit.theme.colors?.outgoingMeta
                                  }
                                />
                              </View>
                            )
                          : props.renderTicks
                    }
                  />
                );
                return overlayTime ? (
                  <GlassBackdropProvider active={focused}>
                    {bubble}
                  </GlassBackdropProvider>
                ) : (
                  bubble
                );
              }}
              renderMessageText={(props) => {
                const { currentMessage } = props;
                if (
                  !invited &&
                  ((currentMessage.row?.poll &&
                    !currentMessage.row.deleted &&
                    !currentMessage.row.invalidationStatus) ||
                    byLocalId.get(currentMessage._id)?.request.kind === "poll")
                )
                  return null;
                if (
                  currentMessage.sharedContact &&
                  !invited &&
                  !locked &&
                  !blocked
                )
                  return null;
                const row = currentMessage.row;
                const pluginEmbeds =
                  row?.sourceId &&
                  !currentMessage.isViewOnce &&
                  !row.deleted &&
                  !row.invalidationStatus &&
                  (row.eventKind === 9 || row.eventKind === 1111) &&
                  !locked &&
                  !blocked &&
                  !snapshot?.invited &&
                  !privacy.isBlocked(row.sender) &&
                  (row.expiresAt == null ||
                    row.expiresAt * 1000 > Date.now()) &&
                  plugins.mayMatch(row.text) ? (
                    <PluginEmbeds
                      key={`${row.id}:${row.sourceId}`}
                      group={id}
                      message={row.id}
                      event={row.sourceId}
                      text={row.text}
                      content={row.content}
                      eligible={focused && foreground && visible.has(row.id)}
                    />
                  ) : null;
                const socialReference =
                  row?.sourceId &&
                  row.content &&
                  /nostr:/iu.test(row.text) &&
                  !currentMessage.isViewOnce &&
                  !row.deleted &&
                  !row.invalidationStatus &&
                  (row.eventKind === 9 || row.eventKind === 1111) &&
                  !locked &&
                  !blocked &&
                  !snapshot?.invited &&
                  !privacy.isBlocked(row.sender) &&
                  (row.expiresAt == null ||
                    row.expiresAt * 1000 > Date.now()) &&
                  focused &&
                  foreground &&
                  visible.has(row.id) ? (
                    <SocialReferencePreview
                      key={`${row.id}:${row.sourceId}:social-reference`}
                      content={row.content}
                    />
                  ) : null;
                return (
                  <>
                    <PreparedMessageText
                      {...props}
                      names={mentionNames}
                      content={
                        row?.text === currentMessage.text
                          ? row?.content
                          : undefined
                      }
                    />
                    {pluginEmbeds}
                    {socialReference}
                  </>
                );
              }}
              renderInputToolbar={(props) =>
                canQueueText ? (
                  <>
                    {mention && !props.editMessage && (
                      <MentionMember
                        roster={mentionRoster}
                        query={mention.query}
                        onSelect={(npub) => {
                          if (!canEnqueueText()) return;
                          const inserted = insertMention(
                            draftText,
                            {
                              start: mentionWireOffset(
                                draftPresentation,
                                mention.start,
                              ),
                              end: mentionWireOffset(
                                draftPresentation,
                                mention.end,
                              ),
                            },
                            npub,
                          );
                          const caret = projectMentions(
                            inserted.text.slice(0, inserted.caret),
                            mentionNames,
                          ).text.length;
                          setSelection({
                            start: caret,
                            end: caret,
                          });
                          saveDraft(inserted.text, reply?._id ?? null);
                          requestAnimationFrame(() =>
                            composerRef.current?.setSelection(caret, caret),
                          );
                        }}
                      />
                    )}
                    <InputToolbar
                      {...props}
                      containerStyle={[props.containerStyle, styles.toolbar]}
                      isAttachButtonAlwaysVisible
                      attachments={
                        props.editMessage ? false : props.attachments
                      }
                      renderSend={(sendProps) => {
                        if (props.editMessage)
                          return canSend ? <Send {...sendProps} /> : null;
                        return (
                          <SendMenu<ChatMessage>
                            {...sendProps}
                            onSend={(messages) => {
                              if (
                                canEnqueueText() &&
                                !textDraftSubmitted.current
                              )
                                sendProps.onSend?.(messages, true);
                            }}
                            onOpenLater={openLaterPicker}
                          />
                        );
                      }}
                    />
                  </>
                ) : invited ? null : (
                  <View style={styles.composeStatus}>
                    {blocked ? (
                      <Ink muted>
                        {t(
                          blockState.status === "ready"
                            ? "messages:marmot.blocked"
                            : "security:blockedUnavailable",
                        )}
                      </Ink>
                    ) : (
                      <Ink muted>{t("messages:marmot.readOnlyChat")}</Ink>
                    )}
                  </View>
                )
              }
              onDraftChange={(text) => {
                saveDraft(text, reply?._id ?? null);
              }}
              listProps={{
                // Attachment leases and playback state belong to the message that mounted the row.
                recycleItems: false,
                // Open cached conversations on the first commit. A saved or
                // unread anchor still needs the measured viewport.
                showImmediately:
                  opening.cached && !snapshot.firstUnread && !initialMessage,
                onStartReachedThreshold: 1.5,
                onViewableItemsChanged: onVisible,
                onScrollEndDrag: rememberScroll,
                onMomentumScrollEnd: rememberScroll,
                dataKey: snapshot.generation,
                onReady: () => {
                  if (readyGeneration.current === snapshot.generation) return;
                  readyGeneration.current = snapshot.generation;
                  messagingMetric("conversation list ready", {
                    cached: opening.cached,
                    ms: performance.now() - opening.at,
                  });
                },
                // A measured header lets Legend List preserve the visible rows
                // as the floating controls change height, including during paging.
                estimatedHeaderSize: topClearance,
                ListHeaderComponent: (
                  <View style={{ paddingTop: topClearance }}>
                    {canLoadEarlier && historyFailed && (
                      <Action size="sm" onPress={() => void page("older")}>
                        {t("common:retry")}
                      </Action>
                    )}
                  </View>
                ),
                // The send queue inserts a measured outgoing bubble before
                // native delivery. Follow its final size in the same layout
                // pass instead of animating a second scroll on receipt.
                ...(displayed[0]?.direction === "outgoing" &&
                  (displayed[0].row?.attachments.length ||
                    byUploadId.has(String(displayed[0].rowKey))) && {
                    maintainScrollAtEnd: {
                      animated: false,
                      on: {
                        dataChange: true,
                        itemLayout: true,
                        footerLayout: true,
                        layout: false,
                      },
                    },
                  }),
                ...(initialScrollOffset !== undefined
                  ? {
                      initialScrollAtEnd: false,
                      initialScrollOffset,
                    }
                  : initialMessageIndex >= 0 && {
                      initialScrollAtEnd: false,
                      initialScrollIndex: {
                        // Chat Kit presents the inverted message data in reverse order.
                        index: displayed.length - 1 - initialMessageIndex,
                        viewPosition: 0.5,
                      },
                    }),
              }}
              attachments={{
                isEnabled: attachmentsAvailable,
                isGalleryGridEnabled: false,
                renderAttachmentMenu: (props) => (
                  <AttachmentTrayTrigger
                    {...props}
                    allowed={allowAttachmentTray}
                    tray={attachmentTray}
                  />
                ),
                onPick: (attachments, { caption }) => {
                  try {
                    const files: MarmotUpload[] = [];
                    for (const item of attachments) {
                      if (item.type === "location") {
                        if (canEnqueueText())
                          void sendLocation(locationText(item)).catch(
                            showError,
                          );
                      } else if (item.type === "file") {
                        files.push(
                          localAttachmentUpload(
                            item.uri,
                            item.name,
                            item.mimeType,
                            "file",
                          ),
                        );
                      } else {
                        const file = localAttachmentUpload(
                          item.uri,
                          item.fileName,
                          item.mimeType,
                          item.type,
                        );
                        const { width, height } = item;
                        if (
                          width &&
                          height &&
                          Number.isSafeInteger(width) &&
                          Number.isSafeInteger(height) &&
                          width > 0 &&
                          height > 0
                        )
                          file.dimensions = `${width}x${height}`;
                        files.push(file);
                      }
                    }
                    void sendMedia(files, caption);
                  } catch {
                    dialog.show({
                      title: t("messages:mediaPrepareFailed"),
                      tone: "error",
                    });
                  }
                  return null;
                },
              }}
              loadEarlierMessagesProps={{
                isAvailable: canLoadEarlier,
                isLoading: paging,
                isInfiniteScrollEnabled: Boolean(
                  window && focused && foreground && !locked && !historyFailed,
                ),
                onPress: () => void page("older"),
              }}
              onSend={
                canEditText
                  ? (batch) => {
                      for (const item of batch) {
                        if (item.audio || item.video) {
                          void submitRecording(
                            item,
                            Paths.cache.uri,
                            async (file) => {
                              await sendMedia([file], item.text);
                            },
                            (path) =>
                              removeMediaFile(new File("file://" + path)),
                          ).catch(recordingFailed);
                        } else if (item.text.trim()) {
                          submitText(item.text.trim());
                        }
                      }
                    }
                  : undefined
              }
              onEditMessage={
                canSend
                  ? (row, text) => {
                      if (!canDispatch()) return false;
                      if (
                        row.row?.token &&
                        [9, 1111].includes(row.row.eventKind) &&
                        ["pending", "failed"].includes(delivery(row.row))
                      ) {
                        const key = `${row.row.token}\n${text}`;
                        const request = retryableSubmission(
                          pendingEdit.current,
                          key,
                          randomUUID,
                        );
                        pendingEdit.current = request;
                        run(async () => {
                          await marmotChats.editLocalMessageWithClientToken(
                            id,
                            row.row!.token!,
                            text,
                            request.value,
                          );
                          if (pendingEdit.current === request)
                            pendingEdit.current = undefined;
                        });
                      } else
                        run(() => marmotChats.editMessage(id, row._id, text));
                    }
                  : undefined
              }
              onDeleteMessages={(messages) =>
                requestDeletion(messages.map((message) => message._id))
              }
              onPinMessage={(message) => {
                if (!toolsActive || !liveMessage(message._id)) return;
                chatPreferences.setPin(
                  id,
                  message._id,
                  !chatPreferences.pinned(id).includes(message._id),
                );
                setPinOffset(0);
              }}
              onForwardMessage={(message) => forward(message)}
              renderSelectionBar={({ messages, actions, ...bar }) => (
                <SelectionBar
                  {...bar}
                  actions={actions.filter(
                    ({ key }) =>
                      key !== "forward" ||
                      (messages.length > 0 && messages.every(canForward)),
                  )}
                />
              )}
              messageActions={(message, defaults) => {
                const outgoing = byLocalId.get(message._id);
                if (outgoing) {
                  const copy = defaults.filter(
                    ({ key }) =>
                      key === "copy" &&
                      outgoing.request.kind === "text" &&
                      !sourceUnavailable(outgoing),
                  );
                  if (outgoing.status === "accepted") return copy;
                  return [
                    ...copy,
                    ...defaults.filter(
                      ({ key }) =>
                        key === "retry" &&
                        outgoing.status === "failed" &&
                        !sourceUnavailable(outgoing),
                    ),
                    {
                      key: "cancelOutgoing",
                      label: t("messages:cancelOutgoing"),
                      icon: ({ color, size }) => (
                        <Icon name="trash" color={color} size={size} />
                      ),
                      destructive: true,
                      onPress: () => cancelOutgoing(outgoing.id),
                    },
                  ];
                }
                const row = message.row;
                if (message.openLaterPreview !== undefined)
                  return defaults.filter(({ key }) => key === "retry");
                if (invited || !row || row.system) return [];
                if (row.deleted)
                  return [
                    {
                      key: "delete",
                      label: t("messages:marmot.deleteForMe"),
                      icon: ({ color, size }) => (
                        <Icon name="trash" color={color} size={size} />
                      ),
                      destructive: true,
                      onPress: () => requestDeletion([row.id]),
                    },
                  ];
                const forwardable = canForward(message);
                const textEditable =
                  (row.eventKind === 9 || row.eventKind === 1111) &&
                  !row.sharedContact &&
                  !row.attachments.length;
                const actions = defaults.filter(
                  (action) =>
                    (action.key !== "forward" || forwardable) &&
                    (action.key !== "copy" || !row.sharedContact) &&
                    (action.key !== "edit" || textEditable) &&
                    action.key !== "delete",
                );
                if (
                  row.sourceId &&
                  !message.isViewOnce &&
                  toolsActive &&
                  !row.invalidationStatus
                ) {
                  for (const item of acceptedAttachments(row)) {
                    // Chat Kit also builds the menu while rendering bubbles.
                    // Read the local projection here and check focus on use.
                    const source = presentation.sourceFor([
                      id,
                      row.id,
                      row.sourceId,
                      item.index,
                    ]);
                    if (!source) continue;
                    const suffix =
                      row.attachments.length > 1 ? ` · ${item.name}` : "";
                    const cached = presentation.hasLocalFile(source.target);
                    if (cached) {
                      for (const action of ["save", "share"] as const) {
                        if (item.voice && action === "share") continue;
                        actions.push({
                          key: `${action}:${item.index}`,
                          label:
                            t(
                              action === "save"
                                ? "messages:mediaSave"
                                : "messages:mediaShare",
                            ) + suffix,
                          icon: ({ color, size }) => (
                            <Icon
                              name={action === "save" ? "download" : "share"}
                              color={color}
                              size={size}
                            />
                          ),
                          onPress: () =>
                            void exportMarmotAttachment(
                              presentation,
                              source.target,
                              action,
                              approveHandoff,
                            ).catch(() =>
                              dialog.show({
                                title: t("messages:mediaOpenFailed"),
                                tone: "error",
                              }),
                            ),
                        });
                      }
                    }
                    if (!audioFile(item.name, item.type)) continue;
                    const whenAuthorized = (action: () => void) => () => {
                      if (presentation.authorize(source.target)) action();
                    };
                    const track = audioTrackForMessage(
                      source,
                      item,
                      message,
                      title,
                      t("messages:voiceMessage"),
                    );
                    if (!track.voice)
                      actions.push({
                        key: `play:${item.index}`,
                        label:
                          t(cached ? "audio:playNow" : "audio:download") +
                          suffix,
                        icon: ({ color, size }) => (
                          <Icon
                            name={cached ? "play" : "download"}
                            color={color}
                            size={size}
                          />
                        ),
                        onPress: whenAuthorized(
                          () => void openAudio(track, "internal", !cached),
                        ),
                      });
                    actions.push(
                      {
                        key: `next:${item.index}`,
                        label: t("audio:playNext") + suffix,
                        icon: ({ color, size }) => (
                          <Icon name="skipNext" color={color} size={size} />
                        ),
                        onPress: whenAuthorized(() => queueAudio(track, true)),
                      },
                      {
                        key: `queue:${item.index}`,
                        label: t("audio:addQueue") + suffix,
                        icon: ({ color, size }) => (
                          <Icon name="addToQueue" color={color} size={size} />
                        ),
                        onPress: whenAuthorized(() => queueAudio(track)),
                      },
                    );
                    if (!track.voice && cached)
                      actions.push({
                        key: `external:${item.index}`,
                        label: t("audio:external") + suffix,
                        icon: ({ color, size }) => (
                          <Icon name="openExternal" color={color} size={size} />
                        ),
                        onPress: whenAuthorized(
                          () => void openAudio(track, "external"),
                        ),
                      });
                  }
                }
                if (row.edited)
                  actions.push({
                    key: "editHistory",
                    label: t("messages:editHistory"),
                    icon: ({ color, size }) => (
                      <Icon name="history" color={color} size={size} />
                    ),
                    onPress() {
                      setSelectedId(row.id);
                      setPanel("edits");
                    },
                  });
                if (canSend && !peer && row.sender !== self)
                  actions.push({
                    key: "report",
                    label: t("messages:marmot.reportMessage"),
                    icon: ({ color, size }) => (
                      <Icon name="report" color={color} size={size} />
                    ),
                    onPress: () =>
                      void dialog.show({
                        title: t("messages:marmot.reportMessage"),
                        message: t("messages:marmot.reportVisibility"),
                        dismissible: false,
                        actions: [
                          { label: t("common:cancel"), tone: "cancel" },
                          {
                            label: t("messages:marmot.reportSpam"),
                            tone: "primary",
                            onSelect: () =>
                              run(() =>
                                marmotChats.reportMessage(id, row.id, "spam"),
                              ),
                          },
                          {
                            label: t("messages:marmot.reportOther"),
                            tone: "neutral",
                            onSelect: () =>
                              run(() =>
                                marmotChats.reportMessage(id, row.id, "other"),
                              ),
                          },
                        ],
                      }),
                  });
                actions.push({
                  key: "delete",
                  label: t("chatKit:labels.actionDelete"),
                  icon: ({ color, size }) => (
                    <Icon name="trash" color={color} size={size} />
                  ),
                  destructive: true,
                  onPress: () => requestDeletion([row.id]),
                });
                return actions;
              }}
              onRetryMessage={
                canEditText
                  ? (message) => {
                      const send = byLocalId.get(message._id);
                      if (send) {
                        if (
                          send.status === "failed" &&
                          !sourceUnavailable(send)
                        )
                          retryOutgoing(send.id);
                      } else if (canSend)
                        run(() => marmotChats.retryConversation(id));
                    }
                  : undefined
              }
              reply={{
                isEnabled: canSend,
                message: reply,
                onReply: (message) => {
                  replyRevision.current += 1;
                  setReply(
                    message?.row?.eventKind === timeLockKind
                      ? { ...message, text: t("messages:lockedMessage") }
                      : message,
                  );
                },
                onClear: () => {
                  replyRevision.current += 1;
                  setReply(null);
                },
                onPress: (target) => moveTo(String(target._id)),
              }}
              reactions={{
                isEnabled: canSend,
                getUser: noReactionAvatar,
                onReactionPress: reactToMessage,
              }}
              renderCustomView={({
                currentMessage,
                mediaOverlay,
                messageActions,
              }) => {
                const timestampBackdrop = Boolean(mediaOverlay);
                const entry =
                  currentMessage &&
                  !currentMessage.row?.sourceId &&
                  !currentMessage.row?.invalidationStatus
                    ? byUploadId.get(
                        String(currentMessage.rowKey ?? currentMessage._id),
                      )
                    : undefined;
                const progress =
                  entry?.message.status === "accepted"
                    ? 1
                    : (entry?.message.progress ?? 0);
                if (currentMessage && entry?.kind === "voice") {
                  const file = entry.files[0]?.file;
                  return (
                    <VoiceUploadAttachment
                      duration={
                        file?.duration ? Number(file.duration) : undefined
                      }
                      waveform={file?.waveform
                        ?.split(",")
                        .map((sample) => Number(sample) / 31)}
                      progress={progress}
                      label={outgoingStatusLabel(entry.message.status)}
                      retry={
                        entry.message.status === "failed"
                          ? () => retryOutgoing(entry.message.id)
                          : undefined
                      }
                    />
                  );
                }
                const row = currentMessage?.row;
                if (!currentMessage || row?.deleted) return null;
                if (
                  currentMessage.sharedContact &&
                  !invited &&
                  !locked &&
                  !blocked
                )
                  return (
                    <ContactCard
                      key={currentMessage.sharedContact}
                      group={id}
                      message={currentMessage._id}
                      publicKey={currentMessage.sharedContact}
                      rtl={kit.rtl}
                      outgoing={currentMessage.user._id === self}
                      authorizeQueued={
                        row
                          ? undefined
                          : () =>
                              canDispatchText() &&
                              outgoingMessages
                                .get(id)
                                .some(
                                  (send) =>
                                    outgoingRowKey(send.id) ===
                                      currentMessage._id &&
                                    send.request.kind === "contact" &&
                                    send.request.publicKey ===
                                      currentMessage.sharedContact &&
                                    !sourceUnavailable(send),
                                )
                      }
                    />
                  );
                if (invited) {
                  const files = row && acceptedAttachments(row);
                  return files?.length ? (
                    <View style={styles.uploadStatus}>
                      <Ink kind="caption">
                        {files
                          .map((file) => {
                            if (file.type.startsWith("image/"))
                              return t("messages:chatPreview.photo");
                            if (videoFile(file.name, file.type))
                              return t("messages:chatPreview.video");
                            if (audioFile(file.name, file.type))
                              return t("messages:chatPreview.audio");
                            return t("messages:chatPreview.file");
                          })
                          .join("\n")}
                      </Ink>
                    </View>
                  ) : null;
                }
                if (currentMessage.openLaterPreview !== undefined)
                  return (
                    <MarmotLocked
                      state={{
                        kind: "locked",
                        requestedAt: currentMessage.openLaterPreview,
                      }}
                      rtl={kit.rtl}
                      outgoing
                    />
                  );
                const attachmentUpload = entry
                  ? {
                      id: currentMessage._id,
                      files: entry.files,
                      retry:
                        entry.message.status === "failed"
                          ? () => retryOutgoing(entry.message.id)
                          : undefined,
                      progress:
                        entry.message.status === "uploading"
                          ? progress
                          : undefined,
                    }
                  : undefined;
                const failedVoice =
                  row?.invalidationStatus &&
                  row.sender === self &&
                  acceptedAttachments(row).find((item) => item.voice);
                if (failedVoice)
                  return (
                    <VoiceUploadAttachment
                      duration={failedVoice.duration ?? undefined}
                      waveform={failedVoice.waveform ?? undefined}
                      progress={0}
                      retry={() => run(() => marmotChats.retryConversation(id))}
                    />
                  );
                const queued = byLocalId.get(currentMessage._id)?.request;
                if (
                  (row?.poll && !row.invalidationStatus) ||
                  queued?.kind === "poll"
                )
                  return (
                    <MarmotPoll
                      group={id}
                      row={row}
                      queued={queued?.kind === "poll" ? queued : undefined}
                      available={toolsActive && canSend}
                      canSend={() =>
                        !!row && !!liveMessage(row.id) && canDispatch()
                      }
                    />
                  );
                if (row?.eventKind === timeLockKind)
                  return (
                    <MarmotLocked
                      state={
                        row.invalidationStatus ||
                        (row.expiresAt != null &&
                          row.expiresAt * 1000 <= Date.now())
                          ? undefined
                          : openLater.states?.get(row.id)
                      }
                      retry={() => openLater.retry(row.id)}
                      rtl={kit.rtl}
                      outgoing={row.sender === self}
                    />
                  );
                if (attachmentUpload || row?.attachments.length)
                  return !locked && !blocked ? (
                    <MarmotAttachments
                      group={id}
                      conversation={title}
                      row={row}
                      upload={attachmentUpload}
                      message={currentMessage}
                      presentation={presentation}
                      gallery={gallery}
                      onForward={
                        canForward(currentMessage)
                          ? (index) => forward(currentMessage, index)
                          : undefined
                      }
                      messageActions={() =>
                        typeof messageActions === "function"
                          ? messageActions(currentMessage)
                          : (messageActions ?? [])
                      }
                      foreground={focused && foreground}
                      visible={
                        row !== undefined &&
                        focused &&
                        foreground &&
                        visible.has(row.id)
                      }
                      timestampBackdrop={timestampBackdrop}
                    />
                  ) : null;
                return row &&
                  (row.eventKind === 9 || row.eventKind === 1111) ? (
                  <>
                    {!row.invalidationStatus &&
                      !locked &&
                      !blocked &&
                      !privacy.isBlocked(row.sender) && (
                        <MarmotLink
                          group={id}
                          id={row.id}
                          body={row.text}
                          author={row.sender}
                          eligible={
                            focused && foreground && visible.has(row.id)
                          }
                          isFocused={navigation.isFocused}
                        />
                      )}
                    {currentMessage.originalText && (
                      <Action
                        size="sm"
                        variant="ghost"
                        onPress={() => translated.toggleOriginal(row.id)}
                      >
                        {t(
                          currentMessage.text === currentMessage.originalText
                            ? "translation:showTranslation"
                            : "translation:showOriginal",
                        )}
                      </Action>
                    )}
                  </>
                ) : null;
              }}
              onRecordingTakeChange={recordingChanged}
              audioRecording={{
                isEnabled: composerAvailable,
                isViewOnceEnabled: false,
                canUseAudioSession: canRecord,
                canReleaseAudioSession: audioSessionAvailable,
                recordingFileName: () => voiceClipName(randomUUID()),
                onPermissionDenied: () =>
                  recordingPermission(t("messages:voiceMicrophone")),
                onTooShort: () =>
                  recordingTooShort(t("messages:voiceTooShort")),
                onError: recordingFailed,
                onAudioSessionChange: recordingSessionChanged,
              }}
              videoRecording={{
                isEnabled: composerAvailable,
                isViewOnceEnabled: false,
                canUseCapture: canRecord,
                onPermissionDenied: () =>
                  recordingPermission(t("messages:mediaCameraPermission")),
                onTooShort: () =>
                  recordingTooShort(t("messages:mediaVideoTooShort")),
                onError: recordingFailed,
                targetResolution: roundNoteResolution,
                targetBitRate: 2_000_000,
              }}
            />
          </AttachmentTrayBoundary>
          {panel === "poll" && canQueueText && (
            <MarmotPollComposer
              group={id}
              peer={peer ?? undefined}
              cancel={() => setPanel(null)}
              reply={composerReply()}
              sent={() => {
                setPanel(null);
                if (composerReply()) {
                  setReply(null);
                  saveDraft(draftText, null);
                }
              }}
              available={toolsActive && canEditText}
              canSend={canEnqueueText}
            />
          )}
          {canEditText && (
            <OpenLaterTray
              openedAt={later}
              onCancel={() => setLater(null)}
              onSend={(time) => void sendLater(time)}
            />
          )}
        </>
      )}
      {invited && (
        <>
          {!requestVisible && <View style={styles.chat} />}
          <MarmotInvitationActions
            id={id}
            inviter={inviter}
            direct={Boolean(peer)}
          />
        </>
      )}
    </>
  );

  return (
    <View style={[styles.screen, { backgroundColor: kit.colors.background }]}>
      <GlassBackdropTarget>
        <ConversationBackdrop
          material={material}
          contours={messageStyle.contours && !kit.reducedTransparency}
        />
        <ScreenInsets edges={["top", "left", "right"]} style={styles.screen}>
          {conversation}
        </ScreenInsets>
      </GlassBackdropTarget>
      {chrome}
      {panel === "forward" && selected && canForwardMessage(selected) && (
        <ForwardMessage
          key={selected.id}
          group={id}
          row={selected}
          onlyAttachment={forwardAttachment}
          canDispatch={() => {
            if (!canDispatchText()) return false;
            const live = liveMessage(selected.id);
            return (
              !!live &&
              canForwardMessage(live) &&
              live.text === selected.text &&
              live.sourceId === selected.sourceId
            );
          }}
          onClose={() => setPanel(null)}
        />
      )}
      {allowAttachmentTray && (
        <AttachmentTray
          tray={attachmentTray}
          onMedia={sendMedia}
          draft={draftText}
          onContact={() => {
            if (canEnqueueText()) setPanel("contact");
          }}
        />
      )}
      <GlassSheet
        title={t("messages:shareContact")}
        open={allowAttachmentTray && foreground && panel === "contact"}
        onOpenChange={(open) => {
          if (!open)
            setPanel((current) => (current === "contact" ? null : current));
        }}
      >
        {allowAttachmentTray && foreground && panel === "contact" && (
          <ContactPicker onPick={shareContact} />
        )}
      </GlassSheet>
    </View>
  );
}

function useMarmotInvitation(id: string, enabled: boolean) {
  const { identity, isCurrent, lock, marmotChats } = useLocal();
  const [loaded, setLoaded] = useState<{
    group: string;
    account: string;
    preview: MarmotGroupInvitation;
  }>();
  useEffect(() => {
    if (!enabled) return;
    let active = true;
    void marmotChats
      .groupInvitation(id)
      .then((preview) => {
        if (active && isCurrent() && !lock.getState().locked)
          setLoaded({ group: id, account: identity.publicKey, preview });
      })
      .catch(() => undefined);
    return () => {
      active = false;
    };
  }, [enabled, id, identity.publicKey, isCurrent, lock, marmotChats]);
  return enabled &&
    loaded?.group === id &&
    loaded.account === identity.publicKey
    ? loaded.preview
    : undefined;
}

function MarmotInvitationActions({
  id,
  inviter,
  direct,
}: {
  id: string;
  inviter: string | undefined;
  direct: boolean;
}) {
  const { t } = useTranslation(namespaces);
  const dialog = useDialog();
  const navigation = useNavigation();
  const { privacy, isCurrent, lock, marmotChats } = useLocal();
  const translateError = useMarmotError();
  const [busy, setBusy] = useState(false);
  const responding = useRef(false);
  const permission = inviter ? privacy.messagePermission(inviter) : undefined;
  const allowed = permission === "allow" || permission === "request";

  async function respond(accept: boolean) {
    const canRespond = () =>
      isCurrent() &&
      navigation.isFocused() &&
      isForeground() &&
      !lock.getState().locked;
    if (responding.current || !inviter || !canRespond()) return;
    responding.current = true;
    setBusy(true);
    try {
      const latest = await marmotChats.groupInvitation(id);
      if (!canRespond()) return;
      if (latest.inviter !== inviter) {
        dialog.show({ title: t("messages:marmot.inviteGone"), tone: "error" });
        return;
      }
      if (accept) {
        const permission = privacy.messagePermission(inviter);
        if (permission !== "allow" && permission !== "request") return;
      } else {
        await privacy.blocks.block(inviter);
        if (!canRespond()) return;
      }
      await marmotChats.respondToInvitation(id, accept);
      if (!isCurrent()) return;
      if (accept && direct) privacy.approveInvitation(inviter);
      if (!accept && navigation.isFocused()) router.back();
    } catch (reason) {
      if (canRespond())
        dialog.show({ title: translateError(reason), tone: "error" });
    } finally {
      responding.current = false;
      setBusy(false);
    }
  }

  return (
    <View style={styles.invitation}>
      <Action
        style={styles.invitationAction}
        disabled={busy || !allowed}
        onPress={() => void respond(true)}
      >
        {t("security:acceptRequest")}
      </Action>
      <Action
        style={styles.invitationAction}
        variant="ghost"
        disabled={busy || !inviter || !privacy.blocks.ready()}
        onPress={() => void respond(false)}
      >
        {t("security:block")}
      </Action>
    </View>
  );
}

const styles = StyleSheet.create({
  recipientConfirmation: {
    borderRadius: 6,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: "#E5EBFF",
  },
  pin: {
    marginHorizontal: space.sm,
    marginBottom: space.xs,
    flexDirection: "row",
    alignItems: "center",
    borderRadius: radius.control,
  },
  pinTarget: {
    minHeight: 44,
    flex: 1,
    flexDirection: "row",
    alignItems: "center",
    gap: space.sm,
    paddingStart: space.md,
    paddingVertical: space.xs,
  },
  pinLabel: { flex: 1, minWidth: 0 },
  uploadStatus: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    paddingHorizontal: space.md,
  },
  screen: { flex: 1 },
  // Chat Kit mirrors its rows and the slide-to-cancel gesture via forceRTL.
  toolbar: { direction: "ltr" },
  chrome: { position: "absolute", zIndex: 1 },
  composeStatus: { alignItems: "center", padding: space.lg },
  header: {
    flexDirection: "row",
    alignItems: "center",
    gap: space.xs + 2,
    zIndex: 1,
    marginHorizontal: space.sm,
    marginTop: space.xs,
    marginBottom: space.sm,
  },
  headerCapsule: { minHeight: 44, borderRadius: radius.round },
  headerBackSpace: { width: backButtonSize, height: backButtonSize },
  headerIdentity: { flex: 1, minWidth: 0, justifyContent: "center" },
  profileLink: {
    flexDirection: "row",
    alignItems: "center",
    minHeight: 44,
    gap: space.sm,
    paddingStart: 2,
    paddingEnd: space.md,
  },
  profileNameSlot: { flexShrink: 1, minWidth: 0 },
  profileName: { fontSize: 16 },
  invitationTitle: { paddingHorizontal: space.md, fontSize: 16 },
  headerActions: { flexDirection: "row", alignItems: "center" },
  menuButton: {
    width: 44,
    height: 44,
    alignItems: "center",
    justifyContent: "center",
  },
  verticalMenu: { transform: [{ rotate: "90deg" }] },
  chat: { flex: 1 },
  invitation: { flexDirection: "row", padding: space.md, gap: space.sm },
  invitationAction: { flex: 1 },
});
