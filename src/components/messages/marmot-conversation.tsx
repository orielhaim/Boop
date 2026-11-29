import {
  acceptedAttachments,
  delivery,
} from "@/core/marmot/message-projection";
import { quoteText } from "@/core/marmot/message-content";
import { PreparedMessageText } from "./prepared-message-text";
import {
  AttachmentTray,
  AttachmentTrayBoundary,
  AttachmentTrayTrigger,
  createAttachmentTray,
} from "./attachment-tray";
import { useContacts } from "@/db/contacts";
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
} from "@kesha-antonov/react-native-chat";
import { randomUUID } from "expo-crypto";
import { File } from "expo-file-system";
import { Image } from "expo-image";
import { LinearGradient } from "expo-linear-gradient";
import { router, useIsFocused, useNavigation, useRoute } from "expo-router";
import { useBlankStackStore } from "react-native-screen-transitions";
import {
  type ComponentRef,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { useTranslation } from "react-i18next";
import {
  AppState,
  BackHandler,
  Image as BackgroundImage,
  Keyboard,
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
import { LoadingStatus } from "@/components/ui/loading-status";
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
import { usePresentedPerson } from "@/components/people/use-person";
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
  encryptTimeLock,
  timeLockKind,
} from "@/core/messaging/special-messages/timelock";
import { createAttachmentPresentation } from "@/core/marmot/attachment-presentation";
import { retryableSubmission } from "@/core/marmot/retryable-submission";
import { speechSource } from "@/core/speech/service";
import {
  marmot,
  type MarmotGroupInvitation,
  type MarmotMessage,
  type MarmotUpload,
} from "@/core/marmot/native";
import {
  createAttachmentUploadQueue,
  localAttachmentUpload,
  pendingMediaDraft,
  waitForAttachmentForeground,
} from "@/core/marmot/media-send";
import { marmotErrorCode } from "@/core/marmot/errors";
import { sendMarmotAttachment } from "@/core/marmot/send-attachment";
import { videoFile } from "@/core/video/types";
import { localMediaUri } from "@/core/media/open-local-attachment";
import { BlossomError } from "@/core/media/blossom";
import {
  openLaterDraftKey,
  readOpenLaterSubmission,
  removeOpenedMessage,
  removeOpenLaterSubmission,
  saveOpenLaterSubmission,
} from "@/db/open-later";
import { namespaces } from "@/i18n";
import { useChatPresentation, useLocal } from "@/services/local-context";
import { radius, space } from "@/theme";
import { conversationMaterials, useChatAppearance } from "./appearance";
import { GroupCallHeaderButton, MarmotActiveCall } from "./marmot-active-call";
import {
  audioTrackForMessage,
  conversationMedia,
  MarmotAttachments,
  exportMarmotAttachment,
  type PendingVideoFile,
  MediaTimestampBackground,
} from "./marmot-attachments";
import { useMarmotError } from "./use-marmot-error";
import { conversationRoute } from "./marmot-inbox";
import { MarmotLocked } from "./marmot-locked";
import { useOpenLater } from "./use-open-later";
import { MarmotLink } from "./marmot-link";
import { PluginEmbeds } from "@/components/plugins/embeds";
import {
  contactKind,
  parseContactMessage,
} from "@/core/messaging/special-messages/contact";
import {
  reduceRichPolls,
  richPollKind,
} from "@/core/messaging/special-messages/poll";
import {
  reduceSharedTimers,
  sharedTimerKind,
} from "@/core/messaging/special-messages/shared-timer";
import {
  reduceTaskLists,
  taskListKind,
} from "@/core/messaging/special-messages/task-list";
import { MarmotContactCard, MarmotContactComposer } from "./marmot-contact";
import {
  ConversationSearch,
  ForwardMessage,
  MentionMember,
  MessageEditHistory,
} from "./marmot-message-tools";
import {
  MarmotPoll,
  MarmotPollComposer,
  MarmotRichPoll,
} from "./marmot-poll";
import {
  MarmotSharedTimer,
  MarmotSharedTimerComposer,
} from "./marmot-shared-timer";
import { MarmotTaskList, MarmotTaskListComposer } from "./marmot-task-list";
import { useConversationWindow, useGroupCallWindow } from "./marmot-window";
import { OpenLaterTray } from "./open-later-tray";
import { SendMenu } from "./send-menu";
import { useMessageTranslations } from "./use-message-translations";
import { usePreparedGroupAvatar } from "./use-prepared-group-avatar";
import { useMentionMembers } from "./use-mention-members";

const locationKind = 24883;
function subscribeForeground(listener: () => void) {
  const subscription = AppState.addEventListener("change", listener);
  return () => subscription.remove();
}
const isForeground = () => AppState.currentState === "active";
const noVisibleMessages: ReadonlySet<string> = new Set();

export function OpenMarmotDirect({ peer }: { peer: string }) {
  const { t } = useTranslation(namespaces);
  const { marmotSession, identity, privacy, lock } = useLocal();
  const focused = useIsFocused();
  const foreground = useSyncExternalStore(subscribeForeground, isForeground);
  useSyncExternalStore(privacy.subscribe, privacy.revision);
  const [retry, setRetry] = useState(0);
  const [error, setError] = useState<{ reason: unknown }>();
  const translateError = useMarmotError();
  const allowed = peer !== identity.publicKey && !privacy.isBlocked(peer);
  useEffect(() => {
    if (!allowed || !focused || !foreground) return;
    let active = true;
    void marmotSession
      .ready()
      .then(() => {
        if (
          !active ||
          !isForeground() ||
          lock.getState().locked ||
          privacy.isBlocked(peer)
        )
          return undefined;
        return marmot.startDirect(peer);
      })
      .then((group) => {
        if (active && group) router.replace(conversationRoute(group));
      })
      .catch((reason) => {
        if (active) setError({ reason });
      });
    return () => {
      active = false;
    };
  }, [allowed, focused, foreground, lock, marmotSession, peer, privacy, retry]);
  const title = allowed
    ? t("messages:marmot.newDirect")
    : t("messages:unavailable");
  return (
    <Screen navigationHeader={<ScreenHeader title={title} />}>
      <Empty
        detail=""
        icon="chat"
        title={
          error
            ? translateError(error.reason)
            : allowed
              ? t("common:checking")
              : title
        }
      >
        {error && (
          <Action
            onPress={() => {
              setError(undefined);
              setRetry((value) => value + 1);
            }}
          >
            {t("common:retry")}
          </Action>
        )}
      </Empty>
    </Screen>
  );
}

type ChatMessage = IMessage & {
  _id: string;
  row?: MarmotMessage;
  direction: "incoming" | "outgoing";
  originalText?: string;
  singleVisual?: boolean;
  openLaterPreview?: number;
};

type OpenLaterSend = {
  token: string;
  draftKey: string;
  requestedAt: number;
  createdAt: number;
  replyMessage: ChatMessage["replyMessage"];
  failed?: true;
};

function openLaterRowKey(token: string) {
  return `open-later:${token}`;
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

type AttachmentRequest = Pick<
  Parameters<typeof sendMarmotAttachment>[0],
  "caption" | "reply" | "token"
>;

type VoiceSend = AttachmentRequest & {
  createdAt: number;
  duration?: number;
  waveform?: number[];
  file?: MarmotUpload;
  sizes?: readonly number[];
  messageId?: string;
  failure?: string;
  phase: "queued" | "uploading" | "accepted" | "failed";
};

type VideoSend = Omit<VoiceSend, "file" | "duration" | "waveform" | "sizes"> &
  (
    | {
        source: "files";
        files: (PendingVideoFile & { file: MarmotUpload })[];
        sizes?: readonly number[];
      }
    | { source: "draft"; files: PendingVideoFile[]; sizes: readonly number[] }
  );

type InlineUpload =
  | { kind: "voice"; message: VoiceSend }
  | { kind: "video"; message: VideoSend }
  | {
      kind: "file";
      message: Omit<VoiceSend, "file" | "duration" | "waveform" | "sizes"> & {
        files: MarmotUpload[];
      };
    };

function uploadRowId(entry: InlineUpload) {
  return `${entry.kind}-upload:${entry.message.token}`;
}

function updateUpload(
  entry: InlineUpload,
  patch: Partial<Pick<VoiceSend, "messageId" | "phase" | "failure">>,
): InlineUpload {
  if (entry.kind === "voice")
    return { kind: "voice", message: { ...entry.message, ...patch } };
  if (entry.kind === "file")
    return { kind: "file", message: { ...entry.message, ...patch } };
  return { kind: "video", message: { ...entry.message, ...patch } };
}

type MarmotConversationScreenProps = {
  id: string;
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
  initialPanel,
  messageTarget,
}: MarmotConversationScreenProps) {
  const { t } = useTranslation(namespaces);
  const dialog = useDialog();
  const navigation = useNavigation();
  const {
    identity,
    privacy,
    mediaSdk,
    lock,
    marmotViewport,
    chatPreferences,
    db,
    marmotSession,
    conversations,
    speech,
    audio,
    calling,
    downloads,
    isCurrent,
  } = useLocal();
  const { open: openAudio, queue: queueAudio } = useAudioActions();
  const recordingOwner = useRef(Symbol("chat recording")).current;
  const audioSessionOwner = useRef(Symbol("recorder audio session")).current;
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
  const dismiss = useBlankStackStore((stack) => stack.requestDismiss);
  const returnsToTabs = useBlankStackStore((stack) => {
    const index = stack.routes.findIndex(({ key }) => key === route.key);
    return stack.routes[index - 1]?.name === "(tabs)";
  });
  const goBack = useCallback(() => {
    if (!navigation.isFocused()) return;
    if (returnsToTabs && dismiss?.({ route, immediate: true })) return;
    if (router.canGoBack()) router.back();
    else router.replace("/");
  }, [dismiss, navigation, returnsToTabs, route]);
  const reopenClosingRoute = useBlankStackStore(
    (stack) => stack.reopenClosingRoute,
  );
  const subscribeNavigation = useCallback(
    (notify: () => void) => navigation.addListener("state", notify),
    [navigation],
  );
  const keepChatWindow = useSyncExternalStore(subscribeNavigation, () => {
    const state = navigation.getState();
    return state ? conversationWindowActive(state, route.key, id) : focused;
  });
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
  const material = conversationMaterials[kit.colorScheme];
  const translateError = useMarmotError();
  const [reply, setReply] = useState<ChatMessage | null>(null);
  const [paging, setPaging] = useState(false);
  const pagingWindow = useRef<typeof window>(undefined);
  const [busy, setBusy] = useState(false);
  const [uploadProgress, setUploadProgress] = useState<number>();
  const [inlineSends, setInlineSends] = useState<InlineUpload[]>([]);
  const [activeUpload, setActiveUpload] = useState<string>();
  const [attachmentQueue] = useState(createAttachmentUploadQueue);
  const [attachmentTray] = useState(createAttachmentTray);
  const [openedAt] = useState(Date.now);
  useEffect(() => {
    const cancel = attachmentQueue.cancelAll;
    const unsubscribeBlur = navigation.addListener("blur", cancel);
    const unsubscribe = lock.subscribe(() => {
      if (lock.getState().locked) cancel();
    });
    return () => {
      unsubscribe();
      unsubscribeBlur();
      cancel();
    };
  }, [attachmentQueue, id, lock, navigation]);
  const [composer, setComposer] = useState<string>();
  const [composerFocused, setComposerFocused] = useState(false);
  const [textSending, setTextSending] = useState(false);
  const textSendingRef = useRef(false);
  const composerValue = useRef("");
  const textSubmission = useRef<
    | {
        text: string;
        reply: string | null;
        token: string;
      }
    | undefined
  >(undefined);
  const specialSubmission = useRef<
    ReturnType<typeof retryableSubmission<string>> | undefined
  >(undefined);
  const pendingEdit = useRef<
    ReturnType<typeof retryableSubmission<string>> | undefined
  >(undefined);
  const [selection, setSelection] = useState({ start: 0, end: 0 });
  const composerRef = useRef<ComponentRef<typeof TextInput>>(null);
  const [later, setLater] = useState<number | null>(null);
  const [laterRetryAt, setLaterRetryAt] = useState<number>();
  const [laterSends, setLaterSends] = useState<readonly OpenLaterSend[]>([]);
  const laterSending = useRef(false);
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
    "search" | "edits" | "forward" | "poll" | "tasklist" | "contact" | "timer" | null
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
  const [selected, setSelected] = useState<MarmotMessage>();
  const [jump, setJump] = useState<{ message: string } | { latest: true }>();
  const [highlight, setHighlight] = useState("");
  const [resolvedTarget, setResolvedTarget] = useState(false);
  const [pinOffset, setPinOffset] = useState(0);
  const chatRef = useRef<ChatHandle | null>(null);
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
  const peer = snapshot?.peer;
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
      : snapshot?.title || t("messages:marmot.group");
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
  const contacts = useContacts();
  const mentionRoster = useMentionMembers(
    id,
    Boolean(snapshot && !snapshot.invited && !peer && composerFocused),
  );
  const mentionNames = useMemo(() => {
    const names = new Map<string, string>(
      people?.map((person) => [toNpub(person.id), person.name]),
    );
    for (const member of mentionRoster.members ?? [])
      names.set(member.npub, member.label);
    for (const contact of contacts)
      if (contact.name && names.has(toNpub(contact.publicKey)))
        names.set(toNpub(contact.publicKey), contact.name);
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
        marmot,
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
    window,
    snapshot,
    { active: focused && canPresentOpenLater, canPresent: canPresentOpenLater },
    hidden,
    blockState,
    navigation.isFocused,
  );
  const richPollState = useMemo(
    () => reduceRichPolls(rows ?? [], self),
    [rows, self],
  );
  const taskListState = useMemo(() => reduceTaskLists(rows ?? []), [rows]);
  const sharedTimerState = useMemo(
    () => reduceSharedTimers(rows ?? [], self),
    [rows, self],
  );
  const specialHidden = useMemo(() => {
    const hiddenIds = new Set(richPollState.hiddenMessageIds);
    for (const hiddenId of taskListState.hiddenMessageIds) {
      hiddenIds.add(hiddenId);
    }
    for (const hiddenId of sharedTimerState.hiddenMessageIds) {
      hiddenIds.add(hiddenId);
    }
    return hiddenIds;
  }, [
    richPollState.hiddenMessageIds,
    sharedTimerState.hiddenMessageIds,
    taskListState.hiddenMessageIds,
  ]);
  const messages = useMemo(() => {
    const blocked = (key: string) =>
      key !== self &&
      (blockState.status !== "ready" || blockState.keys.has(key));
    const omitted = new Set(hidden);
    const played = new Set(listened);
    const names = new Map(people?.map((person) => [person.id, person.name]));
    const loaded = new Map(rows?.map((row) => [row.id, row]));
    for (const contact of contacts)
      if (contact.name) names.set(contact.publicKey, contact.name);
    const user = (key: string) => ({ _id: key, name: names.get(key) });
    const deletionLabel = (source: MarmotMessage["deletionSource"]) =>
      t(
        source === "admin"
          ? "messages:marmot.removedByAdmin"
          : "messages:marmot.removedMessage",
      );
    const prepared = (rows ?? [])
      .filter((row) => {
        if (
          (row.system || !blocked(row.sender)) &&
          !omitted.has(row.id) &&
          !specialHidden.has(row.id)
        )
          return true;
        preparedMessages.delete(row);
        return false;
      })
      .map((row): ChatMessage => {
        const sender = names.get(row.sender);
        const pinned = pins.includes(row.id);
        const unheard = !played.has(row.id);
        const subject = row.system?.subject ?? row.system?.actor;
        const eventName =
          row.system?.name ||
          (subject && !blocked(subject) && names.get(subject));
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
          (row.system || row.deleted || missingQuote) && t,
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
        const mediaKind = attachments.some((item) =>
          videoFile(item.name, item.type),
        )
          ? "video"
          : attachment?.voice
            ? "voice"
            : attachments.some((item) => audioFile(item.name, item.type))
              ? "file"
              : undefined;
        const outgoingMediaKey =
          row.sender === self && row.token && mediaKind
            ? `${mediaKind}-upload:${row.token}`
            : undefined;
        const message: ChatMessage = {
          _id: row.id,
          rowKey:
            row.eventKind === timeLockKind && row.sender === self && row.token
              ? openLaterRowKey(row.token)
              : outgoingMediaKey,
          direction: row.sender === self ? "outgoing" : "incoming",
          createdAt: row.sentAt * 1_000,
          user: { _id: row.sender, name: sender },
          text: row.system
            ? [t(groupActivity(row.system.type)[1]), eventName]
                .filter(Boolean)
                .join(" · ")
            : row.deleted
              ? deletionLabel(row.deletionSource)
              : row.eventKind === timeLockKind ||
                  row.eventKind === locationKind ||
                  row.eventKind === richPollKind ||
                  row.eventKind === taskListKind ||
                  row.eventKind === contactKind ||
                  row.eventKind === sharedTimerKind ||
                  row.poll
                ? ""
                : row.text,
          location:
            row.eventKind === locationKind && !row.deleted
              ? messageLocation(row)
              : undefined,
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
          reactions: row.reactions.map((reaction) => ({
            emoji: reaction.emoji,
            userIds:
              reaction.own && !reaction.users.includes(self)
                ? [...reaction.users, self]
                : reaction.users,
          })),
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
  useLayoutEffect(() => {
    if (!snapshot || snapshot.invited || !focused || !foreground || blocked)
      return;
    return marmotViewport.update(
      id,
      snapshot.messages.filter(
        (row) => visible.has(row.id) && !hidden.includes(row.id),
      ),
    );
  }, [
    id,
    snapshot,
    focused,
    foreground,
    blocked,
    visible,
    hidden,
    marmotViewport,
  ]);
  const visibleIds = useMemo(() => [...visible], [visible]);
  const translated = useMessageTranslations(
    messages,
    visibleIds,
    kit.locale,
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
  const canSend = Boolean(snapshot?.canSend && !blocked && !snapshot.invited);
  const groupCalls = useGroupCallWindow(id, keepChatWindow && !peer && canSend);
  const pendingMedia = pendingMediaDraft(snapshot?.draft);
  const canCompose = canSend && !pendingMedia && !textSending;
  const canAttach = canSend && !textSending;
  const recoveredVoice: VoiceSend | undefined =
    pendingMedia?.kind === "ready" && pendingMedia.voice
      ? {
          token: pendingMedia.token,
          createdAt: openedAt,
          caption: snapshot?.draft?.text ?? null,
          reply: snapshot?.draft?.replyTo ?? null,
          duration: pendingMedia.voice.duration ?? undefined,
          waveform: pendingMedia.voice.waveform,
          sizes: pendingMedia.sizes,
          phase: "failed",
        }
      : undefined;
  const recoveredVideo: VideoSend | undefined =
    pendingMedia?.kind === "ready" && pendingMedia.videoFiles
      ? {
          source: "draft",
          token: pendingMedia.token,
          createdAt: openedAt,
          caption: snapshot?.draft?.text ?? null,
          reply: snapshot?.draft?.replyTo ?? null,
          files: pendingMedia.videoFiles.map((file) => ({ file })),
          sizes: pendingMedia.sizes,
          phase: "failed",
        }
      : undefined;
  const outstanding = inlineSends.filter(
    ({ message }) =>
      !rows?.some(
        (row) =>
          row.sender === self &&
          (row.token === message.token || row.id === message.messageId),
      ),
  );
  if (outstanding.length !== inlineSends.length) setInlineSends(outstanding);
  const sends = new Map(
    outstanding.map((entry) => [entry.message.token, entry]),
  );
  if (recoveredVoice && !sends.has(recoveredVoice.token))
    sends.set(recoveredVoice.token, { kind: "voice", message: recoveredVoice });
  if (recoveredVideo && !sends.has(recoveredVideo.token))
    sends.set(recoveredVideo.token, { kind: "video", message: recoveredVideo });
  const byUploadId = new Map(
    [...sends.values()].map((entry) => [uploadRowId(entry), entry]),
  );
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
  const localLaterSends = laterSends.filter(
    ({ token }) =>
      !rows?.some((row) => row.sender === self && row.token === token),
  );
  if (localLaterSends.length !== laterSends.length)
    setLaterSends(localLaterSends);
  const withOpenLater: ChatMessage[] = localLaterSends.length
    ? [
        ...localLaterSends.map((send): ChatMessage => ({
          _id: openLaterRowKey(send.token),
          rowKey: openLaterRowKey(send.token),
          user: { _id: self },
          text: "",
          createdAt: send.createdAt,
          direction: "outgoing",
          pending: !send.failed,
          isFailed: Boolean(send.failed),
          openLaterPreview: send.requestedAt,
          replyMessage: send.replyMessage,
        })),
        ...timeline,
      ]
    : timeline;
  const displayed: ChatMessage[] = invited
    ? requestVisible
      ? messages.filter((item) => item.row && item.row.sender !== self)
      : []
    : byUploadId.size
      ? [
          ...[...byUploadId]
            .map(([_id, entry]): ChatMessage => {
              const { message } = entry;
              const round =
                entry.kind === "video" &&
                entry.message.files.length === 1 &&
                entry.message.files[0]?.file.presentation === "round";
              return {
                _id,
                rowKey: _id,
                user: { _id: self },
                text: message.caption ?? "",
                createdAt: message.createdAt,
                direction: "outgoing",
                pending: message.phase !== "failed",
                isFailed: message.phase === "failed",
                videoNote: round,
                singleVisual:
                  entry.kind === "video" &&
                  entry.message.files.length === 1 &&
                  !round,
              };
            })
            .sort(
              (left, right) => Number(right.createdAt) - Number(left.createdAt),
            ),
          ...withOpenLater,
        ]
      : withOpenLater;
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
  const canSendFromWindow = () => {
    const state = window?.getState();
    return Boolean(
      state?.status === "ready" &&
      isCurrent() &&
      state.snapshot.canSend &&
      !state.snapshot.invited &&
      navigation.isFocused() &&
      !lock.getState().locked &&
      !(state.snapshot.peer && privacy.isBlocked(state.snapshot.peer)),
    );
  };
  const canDispatch = () => isForeground() && canSendFromWindow();
  const run = (fn: () => Promise<unknown>) => {
    if (canDispatch()) void fn().catch(showError);
  };
  function sendSpecial(
    kind: 24881 | 24883 | 24884 | 24885 | 24886 | 24887 | 24888,
    body: string,
    target: string | null,
  ) {
    const key = JSON.stringify([kind, body, target]);
    const request = retryableSubmission(
      specialSubmission.current,
      key,
      randomUUID,
    );
    specialSubmission.current = request;
    return marmot
      .sendSpecial(id, kind, body, target, request.value)
      .then((result) => {
        if (specialSubmission.current === request)
          specialSubmission.current = undefined;
        return result;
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
        !row.deleted &&
        !row.system &&
        !hidden.includes(row.id) &&
        (row.expiresAt == null || row.expiresAt * 1000 > Date.now()),
    );
    if (targets.length === ids.size) return targets;
  }

  function canDeleteForEveryone(row: MarmotMessage) {
    return (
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
                const outcome = await marmot.discardFailedSend(id, row.id);
                if (marmotSession.revision() !== accountRevision) return;
                if (outcome !== "discarded") continue;
              } else chatPreferences.hide(id, row.id);
              speech.invalidateMessage(id, row.id);
              downloads.invalidate(id, row.id);
              if (row.eventKind === timeLockKind)
                removeOpenedMessage(db, row.id);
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
              await marmot.deleteMessage(id, row.id);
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
      if (!text && textSubmission.current) return;
      const revision = ++draftWriteRevision.current;
      const draft = { text, target };
      draftWrites.current = draftWrites.current
        .then(async () => {
          if (draftWriteRevision.current !== revision) return false;
          if (!isCurrent() || marmotSession.revision() !== accountRevision) {
            deferredDraft.current = draft;
            return false;
          }
          await marmot.saveDraft(id, text, target);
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
          deferredDraft.current = draft;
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
    [accountRevision, dialog, id, isCurrent, marmotSession, t, translateError],
  );
  function saveDraft(text: string, target: string | null) {
    setComposer(text);
    composerValue.current = text;
    draftWriteRevision.current += 1;
    if (!canDispatch()) {
      deferredDraft.current = { text, target };
      return;
    }
    if (pendingMedia) {
      deferredDraft.current = { text, target };
      return;
    }
    deferredDraft.current = undefined;
    writeDraft(text, target);
  }
  useEffect(() => {
    if (!canCompose || !focused || !foreground || locked) return;
    const deferred = deferredDraft.current;
    if (!deferred) return;
    deferredDraft.current = undefined;
    writeDraft(deferred.text, deferred.target);
  }, [canCompose, focused, foreground, locked, writeDraft]);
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
    void marmot.markRead(id, latest._id).catch(() => {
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
      showError(reason);
    } finally {
      if (pagingWindow.current === window) {
        pagingWindow.current = undefined;
        setPaging(false);
      }
    }
  }

  function submitAttachment(
    request: AttachmentRequest,
    source: (
      signal: AbortSignal,
    ) => Promise<Parameters<typeof sendMarmotAttachment>[0]["source"]>,
    inline?: InlineUpload,
  ) {
    if (!canSendFromWindow() || attachmentQueue.has(request.token)) return;
    if (inline) {
      setInlineSends((current) => [
        ...current.filter(({ message }) => message.token !== request.token),
        updateUpload(inline, { phase: "queued", failure: undefined }),
      ]);
    }
    function updateInline(
      patch: Partial<Pick<VoiceSend, "messageId" | "phase" | "failure">>,
    ) {
      if (!inline) return;
      setInlineSends((current) =>
        current.map((entry) =>
          entry.message.token === request.token
            ? updateUpload(entry, patch)
            : entry,
        ),
      );
    }
    let messageId: string | undefined;
    let failure: string | undefined;
    void attachmentQueue
      .enqueue(request.token, async (signal) => {
        await waitForAttachmentForeground(
          { get: isForeground, subscribe: subscribeForeground },
          signal,
        );
        signal.throwIfAborted();
        if (!canDispatch()) return;
        const unsubscribe = subscribeForeground(() => {
          if (!isForeground()) attachmentQueue.cancelAll();
        });
        setActiveUpload(request.token);
        updateInline({ phase: "uploading" });
        try {
          const prepared = await source(signal);
          if (!canDispatch() || signal.aborted) return;
          const accepted = await sendMarmotAttachment({
            sdk: mediaSdk,
            group: id,
            ...request,
            source: prepared,
            allowed: canDispatch,
            progress: setUploadProgress,
            mirrorFailed: () =>
              dialog.show({
                title: t("messages:mediaMirrorFailed"),
                tone: "error",
              }),
            signal,
          });
          messageId = accepted?.id;
        } finally {
          unsubscribe();
          setActiveUpload(undefined);
          setUploadProgress(undefined);
        }
      })
      .catch((reason: unknown) => {
        if (reason instanceof Error && reason.name === "AbortError") return;
        const code = marmotErrorCode(reason);
        failure =
          reason instanceof BlossomError
            ? t(`settings:mediaFailure_${reason.code}`)
            : code === "MediaNotConfigured"
              ? t("messages:marmot.mediaUnavailableForChat")
              : code === "InvalidMediaPath" ||
                  (reason instanceof Error &&
                    reason.message === "InvalidMediaPath")
                ? t("messages:mediaPrepareFailed")
                : t("messages:mediaUploadFailed");
        if (!inline && canDispatch())
          dialog.show({ title: failure, tone: "error" });
      })
      .finally(() => {
        updateInline({
          messageId,
          failure,
          phase: messageId === undefined ? "failed" : "accepted",
        });
      });
  }

  function submitVoice(message: VoiceSend) {
    const { file, sizes } = message;
    const inline = { kind: "voice", message } as const;
    if (sizes)
      submitAttachment(message, async () => ({ kind: "draft", sizes }), inline);
    else if (file)
      submitAttachment(
        message,
        async () => ({ kind: "files", files: [file], saveDraft: false }),
        inline,
      );
  }

  function discardInlineUpload(token: string) {
    if (busy || attachmentQueue.has(token) || !canDispatch()) return;
    setBusy(true);
    void (async () => {
      if (pendingMedia?.kind === "ready" && pendingMedia.token === token)
        await marmot.discardMediaDraft(id);
      setInlineSends((current) =>
        current.filter(({ message }) => message.token !== token),
      );
    })()
      .catch(showError)
      .finally(() => setBusy(false));
  }

  function sendMedia(files: MarmotUpload[], caption?: string) {
    if (!canAttach || !canSendFromWindow() || !files.length) return;
    const request = {
      caption:
        caption?.trim() || (composer ?? snapshot?.draft?.text)?.trim() || null,
      reply: reply?._id ?? snapshot?.draft?.replyTo ?? null,
      token: randomUUID(),
    };
    if (files.some((file) => videoFile(file.name, file.type))) {
      submitVideo({
        ...request,
        source: "files",
        createdAt: Date.now(),
        files: files.map((file) => ({ file })),
        phase: "uploading",
      });
    } else {
      submitFiles(request, files, {
        kind: "file",
        message: { ...request, files, createdAt: Date.now(), phase: "queued" },
      });
    }
    if (!pendingMedia) {
      setComposer("");
      setReply(null);
      saveDraft("", null);
    }
  }

  function submitVideo(message: VideoSend) {
    const inline = { kind: "video", message } as const;
    const { sizes } = message;
    if (sizes)
      submitAttachment(message, async () => ({ kind: "draft", sizes }), inline);
    else if (message.source === "files")
      submitFiles(
        message,
        message.files.map(({ file }) => file),
        inline,
      );
  }

  function retryUpload(entry: InlineUpload) {
    if (entry.kind === "voice") submitVoice(entry.message);
    else if (entry.kind === "video") submitVideo(entry.message);
    else submitFiles(entry.message, entry.message.files, entry);
  }

  function submitFiles(
    request: AttachmentRequest,
    files: MarmotUpload[],
    inline: Extract<InlineUpload, { kind: "file" | "video" }>,
  ) {
    submitAttachment(
      request,
      async (signal) => {
        const prepared = await Promise.all(
          files.map(async (file, index) => {
            signal.throwIfAborted();
            const video = videoFile(file.name, file.type);
            const audio = file.type.startsWith("audio/");
            const imageFile = file.type.startsWith("image/");
            if (!video && !audio && !imageFile) return file;
            let poster: File | undefined;
            let prepared = file;
            try {
              if (
                video ||
                (audio && !file.duration) ||
                (imageFile && !file.dimensions)
              ) {
                const info = await marmot.inspectMediaFile(
                  file.path,
                  imageFile,
                  video && !file.thumbhash,
                );
                if (info.path) poster = new File(localMediaUri(info.path));
                prepared = {
                  ...file,
                  dimensions: file.dimensions ?? info.dimensions ?? undefined,
                  duration:
                    file.duration ??
                    (info.duration == null ? undefined : String(info.duration)),
                };
              }
              signal.throwIfAborted();
              if (file.thumbhash || (!imageFile && !poster)) return prepared;
              const image = await Image.loadAsync(
                poster?.uri ?? localMediaUri(file.path),
                {
                  maxWidth: 144,
                  maxHeight: 144,
                },
              );
              signal.throwIfAborted();
              if (inline.kind === "video" && video)
                setInlineSends((current) =>
                  current.map((entry) =>
                    entry.kind === "video" &&
                    entry.message.source === "files" &&
                    entry.message.token === request.token
                      ? {
                          kind: "video",
                          message: {
                            ...entry.message,
                            files: entry.message.files.map((file, i) =>
                              i === index
                                ? { file: prepared, poster: image }
                                : file,
                            ),
                          },
                        }
                      : entry,
                  ),
                );
              return {
                ...prepared,
                thumbhash: await Image.generateThumbhashAsync(image),
              };
            } catch {
              signal.throwIfAborted();
              return prepared;
            } finally {
              try {
                poster?.delete();
              } catch {
                /* The OS can reclaim cache files. */
              }
            }
          }),
        );
        return { kind: "files", files: prepared, saveDraft: false };
      },
      inline,
    );
  }

  async function sendLater(time: number, retry?: OpenLaterSend) {
    const draft = composer ?? snapshot?.draft?.text ?? "";
    const text = draft.trim();
    if (
      !isCurrent() ||
      !canDispatch() ||
      !canCompose ||
      !text ||
      busy ||
      laterSending.current
    )
      return;
    const previousReply = reply;
    const target = previousReply?._id ?? snapshot?.draft?.replyTo ?? null;
    const draftKey = openLaterDraftKey(text, target);
    if (retry && retry.draftKey !== draftKey) return;
    const saved = readOpenLaterSubmission(db, id, draftKey);
    const token = saved?.token ?? retry?.token ?? randomUUID();
    const requestedAt = saved?.time ?? time;
    const pending: OpenLaterSend = {
      token,
      requestedAt,
      draftKey,
      createdAt: retry?.createdAt ?? Date.now(),
      replyMessage: previousReply
        ? {
            _id: previousReply._id,
            user: previousReply.user,
            text: previousReply.text,
          }
        : undefined,
    };
    const revision = draftWriteRevision.current;
    const writes = draftWrites.current;
    laterSending.current = true;
    setBusy(true);
    setLater(null);
    setComposer("");
    composerValue.current = "";
    setReply(null);
    setLaterSends((sends) => [
      pending,
      ...sends.filter(
        (send) =>
          send.token !== token && !(send.failed && send.draftKey === draftKey),
      ),
    ]);
    let accepted = false;
    try {
      // Let the pending bubble and tray exit reach the screen before local encryption.
      await new Promise<void>((resolve) => {
        requestAnimationFrame(() => requestAnimationFrame(() => resolve()));
      });
      await writes;
      if (!isCurrent() || !canDispatch())
        throw new Error("conversation-unavailable");
      const body =
        saved?.body ?? JSON.stringify(await encryptTimeLock(text, requestedAt));
      if (!isCurrent() || !canDispatch())
        throw new Error("conversation-unavailable");
      if (!saved) {
        saveOpenLaterSubmission(db, id, {
          draftKey,
          time: requestedAt,
          body,
          token,
        });
      }
      await marmot.sendSpecial(id, timeLockKind, body, target, token);
      accepted = true;
      if (!isCurrent()) return;
      if (draftWriteRevision.current === revision) {
        saveDraft("", null);
        await draftWrites.current;
      }
      if (isCurrent() && !deferredDraft.current)
        removeOpenLaterSubmission(db, id, token);
    } catch {
      if (!isCurrent() || accepted) return;
      setLaterSends((sends) =>
        sends.map((send) =>
          send.token === token ? { ...send, failed: true } : send,
        ),
      );
      if (draftWriteRevision.current === revision) {
        setComposer(draft);
        composerValue.current = draft;
        setReply(previousReply);
      }
    } finally {
      laterSending.current = false;
      setBusy(false);
    }
  }

  function openLaterPicker() {
    if (
      !isCurrent() ||
      !canDispatch() ||
      !canCompose ||
      busy ||
      !draftText.trim()
    )
      return;
    Keyboard.dismiss();
    setLaterRetryAt(
      readOpenLaterSubmission(
        db,
        id,
        openLaterDraftKey(
          draftText.trim(),
          reply?._id ?? snapshot?.draft?.replyTo ?? null,
        ),
      )?.time,
    );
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
    (error && target) ||
    (target && snapshot?.authorityReady && !targetAvailable && !resolvedTarget);
  const showHeader = Boolean(snapshot && !error && !unavailableTarget);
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
              topOffset: chromeOffset,
              tint: material.headerTint,
              profileLayout,
            }
          : undefined,
      [
        chromeOffset,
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
  if (error)
    return (
      <Screen navigationHeader={<ScreenHeader title={title} onBack={goBack} />}>
        <Empty detail="" icon="chat" title={t("messages:marmot.accountError")}>
          <Action onPress={retry}>{t("common:retry")}</Action>
        </Empty>
      </Screen>
    );
  if (!snapshot)
    return (
      <Screen
        scroll={false}
        navigationHeader={<ScreenHeader title={title} onBack={goBack} />}
      >
        <View style={styles.syncing}>
          <LoadingStatus label={t("messages:marmot.openingChat")} />
        </View>
      </Screen>
    );

  const menu = [
    { id: "search", title: t("messages:marmot.searchConversation") },
    ...(!snapshot.invited && canSend
      ? [{ id: "shared-media", title: t("messages:sharedMedia.title") }]
      : []),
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
    ...(canSend
      ? [
          { id: "poll", title: t("messages:marmot.newPoll") },
          { id: "tasklist", title: t("messages:marmot.newTaskList") },
          { id: "contact", title: t("messages:marmot.shareContact") },
          { id: "timer", title: t("messages:marmot.newSharedTimer") },
        ]
      : []),
    ...(canCompose && (composer ?? snapshot.draft?.text)?.trim()
      ? [{ id: "openLater", title: t("messages:openLater") }]
      : []),
  ];

  function selectMenuAction(action: string) {
    switch (action) {
      case "shared-media":
        router.push({
          pathname: "/shared-media",
          params: { group: id, scope: peer ? "direct" : "group" },
        });
        break;
      case "search":
        setSearchQuery("");
        setPanel("search");
        break;
      case "poll":
      case "tasklist":
      case "contact":
      case "timer":
        if (canDispatch()) setPanel(action);
        break;
      case "pins": {
        if (!pins.length) break;
        const position = pinOffset % pins.length;
        const message = pins[position];
        if (message) moveTo(message);
        setPinOffset(position + 1);
        break;
      }
      case "openLater":
        openLaterPicker();
        break;
    }
  }

  const draftText = composer ?? snapshot.draft?.text ?? "";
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
              {peer && !blocked && (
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
              {!peer && canSend && (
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
      pointerEvents="box-none"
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
      {!peer && !searching && canSend ? (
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
          {activeUpload &&
            uploadProgress !== undefined &&
            !sends.has(activeUpload) &&
            !rows?.some(
              (row) => row.sender === self && row.token === activeUpload,
            ) && (
              <View style={styles.uploadStatus}>
                <Ink kind="caption">
                  {t("messages:mediaUploadProgress", {
                    percent: Math.floor(uploadProgress * 100),
                  })}
                </Ink>
                <Action
                  size="sm"
                  onPress={() => {
                    attachmentQueue.cancel(activeUpload);
                  }}
                >
                  {t("common:cancel")}
                </Action>
              </View>
            )}
          {!activeUpload &&
            pendingMedia &&
            !recoveredVoice &&
            (pendingMedia.kind !== "ready" || !sends.has(pendingMedia.token)) &&
            canSend && (
              <View style={styles.uploadStatus}>
                <Ink kind="caption">
                  {t(
                    pendingMedia.kind === "ready"
                      ? "messages:mediaReadyToResume"
                      : "messages:mediaDraftIncomplete",
                  )}
                </Ink>
                {pendingMedia.kind === "ready" && (
                  <Action
                    size="sm"
                    disabled={busy}
                    onPress={() =>
                      submitAttachment(
                        {
                          caption: snapshot.draft?.text ?? null,
                          reply: snapshot.draft?.replyTo ?? null,
                          token: pendingMedia.token,
                        },
                        async () => ({
                          kind: "draft",
                          sizes: pendingMedia.sizes,
                        }),
                      )
                    }
                  >
                    {t("common:retry")}
                  </Action>
                )}
                <Action
                  size="sm"
                  disabled={busy}
                  onPress={() => {
                    if (!canDispatch()) return;
                    setBusy(true);
                    void marmot
                      .discardMediaDraft(id)
                      .catch(showError)
                      .finally(() => setBusy(false));
                  }}
                >
                  {t("messages:mediaDiscardDraft")}
                </Action>
              </View>
            )}
          {searching && (
            <ConversationSearch
              group={id}
              query={searchQuery}
              onSelect={(message, term) => {
                Keyboard.dismiss();
                moveTo(message, term);
              }}
            />
          )}
          {panel === "edits" && selected && (
            <MessageEditHistory
              group={id}
              message={selected.id}
              onClose={() => setPanel(null)}
            />
          )}
          {panel === "forward" && selected && (
            <ForwardMessage
              group={id}
              row={selected}
              canDispatch={canDispatch}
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
                  const entry = byUploadId.get(String(message._id));
                  if (entry) attachmentQueue.cancel(entry.message.token);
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
              renderPageDownUnreadCount={(count, control) => ({
                accessibilityLabel:
                  count > 0
                    ? `${t("messages:jumpToLatest")}, ${t("messages:unreadCount", { count })}`
                    : t("messages:jumpToLatest"),
                content: (
                  <CountBadge count={count} tone="accent">
                    {control}
                  </CountBadge>
                ),
              })}
              initialText={snapshot.draft?.text}
              text={composer}
              textInputRef={composerRef}
              textInputProps={{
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
                const overlayTime =
                  !locked &&
                  !blocked &&
                  message?.singleVisual &&
                  !message.isViewOnce &&
                  !message.text.trim();
                const bubble = (
                  <Bubble
                    {...props}
                    isCustomViewBottom={overlayTime || props.isCustomViewBottom}
                    mediaTimestampBackground={
                      overlayTime ? <MediaTimestampBackground /> : undefined
                    }
                    renderTicks={
                      row?.sender === self && delivery(row) === "received"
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
                  row.text.length <= 16_384 &&
                  row.text.toLowerCase().includes("magnet:?") ? (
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
                  </>
                );
              }}
              renderInputToolbar={(props) =>
                canSend ? (
                  <>
                    {mention && !props.editMessage && (
                      <MentionMember
                        roster={mentionRoster}
                        query={mention.query}
                        onSelect={(npub) => {
                          if (!canDispatch()) return;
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
                      renderSend={
                        props.editMessage ||
                        !canCompose ||
                        !focused ||
                        !foreground ||
                        locked
                          ? props.renderSend
                          : (sendProps) => (
                              <SendMenu
                                {...sendProps}
                                onOpenLater={openLaterPicker}
                              />
                            )
                      }
                    />
                  </>
                ) : blocked && !invited ? (
                  <Ink>
                    {t(
                      blockState.status === "ready"
                        ? "messages:marmot.blocked"
                        : "security:blockedUnavailable",
                    )}
                  </Ink>
                ) : null
              }
              onDraftChange={(text) => {
                saveDraft(text, reply?._id ?? null);
              }}
              listProps={{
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
                // Chat Kit lays out the timeline oldest first, so this space
                // scrolls away at the top without shrinking the viewport.
                contentContainerStyle: {
                  paddingTop: chromeHeight + chromeOffset,
                },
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
                isEnabled: canAttach,
                isGalleryGridEnabled: false,
                renderAttachmentMenu: (props) => (
                  <AttachmentTrayTrigger
                    {...props}
                    allowed={focused && !locked && canAttach}
                    tray={attachmentTray}
                  />
                ),
                onPick: (attachments, { caption }) => {
                  try {
                    const files: MarmotUpload[] = [];
                    for (const item of attachments) {
                      if (item.type === "location") {
                        run(() =>
                          sendSpecial(
                            locationKind,
                            locationText(item),
                            reply?._id ?? null,
                          ),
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
                    sendMedia(files, caption);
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
                isAvailable:
                  snapshot.hasMoreBefore && (!invited || requestVisible),
                isLoading: paging,
                isInfiniteScrollEnabled: focused && foreground && !locked,
                onPress: () => void page("older"),
              }}
              onSend={
                canSend
                  ? (batch) => {
                      for (const item of batch) {
                        if (item.audio || item.video) {
                          if (!canAttach) continue;
                          try {
                            const file = item.audio
                              ? localAttachmentUpload(
                                  item.audio,
                                  "voice.m4a",
                                  "audio/mp4",
                                  "file",
                                )
                              : localAttachmentUpload(
                                  item.video ?? "",
                                  item.videoNote
                                    ? "video-note.mp4"
                                    : "video.mp4",
                                  "video/mp4",
                                  "video",
                                );
                            file.presentation = item.audio
                              ? "voice"
                              : item.videoNote
                                ? "round"
                                : undefined;
                            if (item.duration && Number.isFinite(item.duration))
                              file.duration = String(item.duration);
                            if (item.waveform?.length) {
                              const waveform = item.waveform;
                              const count = Math.min(waveform.length, 48);
                              file.waveform = Array.from(
                                { length: count },
                                (_, index) => {
                                  const level =
                                    waveform[
                                      Math.floor(
                                        (index * waveform.length) / count,
                                      )
                                    ] ?? 0;
                                  return Math.round(
                                    Math.max(0, Math.min(1, level)) * 31,
                                  );
                                },
                              ).join(",");
                            }
                            if (item.audio) {
                              if (!canDispatch()) continue;
                              submitVoice({
                                token: randomUUID(),
                                caption:
                                  item.text?.trim() ||
                                  (composer ?? snapshot.draft?.text)?.trim() ||
                                  null,
                                reply:
                                  reply?._id ?? snapshot.draft?.replyTo ?? null,
                                createdAt: Date.now(),
                                duration: item.duration,
                                waveform: item.waveform,
                                file,
                                phase: "uploading",
                              });
                              if (!pendingMedia) {
                                setComposer("");
                                setReply(null);
                                saveDraft("", null);
                              }
                            } else sendMedia([file], item.text);
                          } catch (reason) {
                            showError(reason);
                          }
                        } else if (item.text.trim()) {
                          const text = item.text.trim();
                          const target = reply?._id ?? null;
                          if (!canDispatch() || textSendingRef.current)
                            continue;
                          const current = textSubmission.current;
                          const request =
                            current?.text === text && current.reply === target
                              ? current
                              : { text, reply: target, token: randomUUID() };
                          textSubmission.current = request;
                          textSendingRef.current = true;
                          setComposer(text);
                          composerValue.current = text;
                          setTextSending(true);
                          void (async () => {
                            try {
                              await draftWrites.current;
                              if (!canDispatch()) return;
                              await marmot.sendDraftText(
                                id,
                                text,
                                request.token,
                                target,
                              );
                              if (textSubmission.current === request)
                                textSubmission.current = undefined;
                              if (composerValue.current === text) {
                                setComposer("");
                                composerValue.current = "";
                                setReply(null);
                              }
                            } catch (reason) {
                              if (
                                marmotErrorCode(reason) ===
                                  "MessageSendNotAccepted" &&
                                textSubmission.current === request
                              )
                                textSubmission.current = undefined;
                              if (composerValue.current === text)
                                setComposer(text);
                              showError(reason);
                            } finally {
                              textSendingRef.current = false;
                              setTextSending(false);
                            }
                          })();
                        }
                      }
                    }
                  : undefined
              }
              onEditMessage={
                canSend
                  ? (row, text) => {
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
                          await marmot.editLocalMessageWithClientToken(
                            id,
                            row.row!.token!,
                            text,
                            request.value,
                          );
                          if (pendingEdit.current === request)
                            pendingEdit.current = undefined;
                        });
                      } else run(() => marmot.editMessage(id, row._id, text));
                    }
                  : undefined
              }
              onDeleteMessages={(messages) =>
                requestDeletion(messages.map((message) => message._id))
              }
              onPinMessage={(message) => {
                if (
                  message.row &&
                  !message.row.deleted &&
                  !message.row.system
                ) {
                  chatPreferences.setPin(id, message._id, !message.isPinned);
                }
              }}
              onForwardMessage={(message) => {
                setSelected(message.row);
                setPanel("forward");
              }}
              messageActions={(message, defaults) => {
                const entry = byUploadId.get(message._id);
                if (entry?.message.phase === "failed")
                  return [
                    ...defaults.filter(({ key }) => key === "retry"),
                    {
                      key: "discardUpload",
                      label: t("messages:mediaDiscardDraft"),
                      icon: ({ color, size }) => (
                        <Icon name="trash" color={color} size={size} />
                      ),
                      destructive: true,
                      onPress: () => discardInlineUpload(entry.message.token),
                    },
                  ];
                const row = message.row;
                if (message.openLaterPreview !== undefined)
                  return defaults.filter(({ key }) => key === "retry");
                if (invited || !row || row.deleted || row.system) return [];
                const forwardable = [9, 1111, locationKind].includes(
                  row.eventKind,
                );
                const textEditable =
                  (row.eventKind === 9 || row.eventKind === 1111) &&
                  !row.attachments.length;
                const actions = defaults.filter(
                  (action) =>
                    (action.key !== "forward" || forwardable) &&
                    (action.key !== "edit" || textEditable) &&
                    action.key !== "delete",
                );
                if (row.sourceId && !message.isViewOnce) {
                  for (const item of acceptedAttachments(row)) {
                    const source = presentation.authorize([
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
                              item,
                              action,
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
                        onPress: () =>
                          void openAudio(track, "internal", !cached),
                      });
                    actions.push(
                      {
                        key: `next:${item.index}`,
                        label: t("audio:playNext") + suffix,
                        icon: ({ color, size }) => (
                          <Icon name="skipNext" color={color} size={size} />
                        ),
                        onPress: () => queueAudio(track, true),
                      },
                      {
                        key: `queue:${item.index}`,
                        label: t("audio:addQueue") + suffix,
                        icon: ({ color, size }) => (
                          <Icon name="addToQueue" color={color} size={size} />
                        ),
                        onPress: () => queueAudio(track),
                      },
                    );
                    if (!track.voice && cached)
                      actions.push({
                        key: `external:${item.index}`,
                        label: t("audio:external") + suffix,
                        icon: ({ color, size }) => (
                          <Icon name="openExternal" color={color} size={size} />
                        ),
                        onPress: () => void openAudio(track, "external"),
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
                      setSelected(row);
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
                                marmot.reportMessage(id, row.id, "spam"),
                              ),
                          },
                          {
                            label: t("messages:marmot.reportOther"),
                            tone: "neutral",
                            onSelect: () =>
                              run(() =>
                                marmot.reportMessage(id, row.id, "other"),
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
                canSend
                  ? (message) => {
                      const laterSend = localLaterSends.find(
                        (send) =>
                          send.failed &&
                          message._id === openLaterRowKey(send.token),
                      );
                      const entry = byUploadId.get(message._id);
                      if (laterSend)
                        void sendLater(laterSend.requestedAt, laterSend);
                      else if (entry?.message.phase === "failed")
                        retryUpload(entry);
                      else run(() => marmot.retryConversation(id));
                    }
                  : undefined
              }
              reply={{
                isEnabled: canSend,
                message: reply,
                onReply: (message) =>
                  setReply(
                    message?.row?.eventKind === timeLockKind
                      ? { ...message, text: t("messages:lockedMessage") }
                      : message,
                  ),
                onClear: () => setReply(null),
                onPress: (target) => moveTo(String(target._id)),
              }}
              reactions={{
                isEnabled: canSend,
                renderReactions: ({
                  message,
                  onReactionPress,
                  containerStyle,
                  reactionStyle,
                  reactionActiveStyle,
                  reactionCountStyle,
                  reactionTextStyle,
                }) => (
                  <View style={[styles.reactionCounts, containerStyle]}>
                    {message.row?.reactions.map(({ emoji, count, own }) => (
                      <Pressable
                        key={emoji}
                        style={[
                          styles.reactionCount,
                          reactionStyle,
                          own && reactionActiveStyle,
                        ]}
                        accessibilityRole="button"
                        accessibilityState={{
                          selected: own,
                          disabled: !onReactionPress,
                        }}
                        disabled={!onReactionPress}
                        onPress={() => onReactionPress?.(emoji)}
                      >
                        <Ink style={reactionTextStyle}>{emoji}</Ink>
                        <Ink style={reactionCountStyle}>{count}</Ink>
                      </Pressable>
                    ))}
                  </View>
                ),
                onReactionPress: (row, emoji) => {
                  const own = row.row?.reactions.some(
                    (reaction) => reaction.emoji === emoji && reaction.own,
                  );
                  run(() =>
                    marmot.reactToMessage(id, row._id, emoji, Boolean(own)),
                  );
                },
              }}
              renderCustomView={({
                currentMessage,
                mediaTimestampBackground,
              }) => {
                const timestampBackdrop = Boolean(mediaTimestampBackground);
                const entry =
                  currentMessage && byUploadId.get(currentMessage._id);
                const progress =
                  entry?.message.phase === "accepted"
                    ? 1
                    : entry?.message.token === activeUpload
                      ? (uploadProgress ?? 0)
                      : 0;
                if (currentMessage && entry?.kind === "voice") {
                  const voice = entry.message;
                  return (
                    <VoiceUploadAttachment
                      message={currentMessage}
                      duration={voice.duration}
                      waveform={voice.waveform}
                      progress={progress}
                      retry={
                        voice.phase === "failed"
                          ? () => submitVoice(voice)
                          : undefined
                      }
                    />
                  );
                }
                const row = currentMessage?.row;
                if (!currentMessage || row?.deleted) return null;
                if (invited) {
                  const files = row && acceptedAttachments(row);
                  return files?.length ? (
                    <View style={styles.uploadStatus}>
                      <Ink kind="caption">
                        {files.map((file) => file.name).join("\n")}
                      </Ink>
                    </View>
                  ) : null;
                }
                const inlineAudio =
                  entry?.kind === "file" &&
                  entry.message.files.some((file) =>
                    audioFile(file.name, file.type),
                  );
                if (entry?.kind === "file" && !inlineAudio)
                  return (
                    <View>
                      <View style={styles.uploadStatus}>
                        <Ink kind="caption">
                          {entry.message.files
                            .map((file) => file.name)
                            .join("\n")}
                        </Ink>
                        {entry.message.phase === "failed" ? (
                          <Action size="sm" onPress={() => retryUpload(entry)}>
                            {t("common:retry")}
                          </Action>
                        ) : entry.message.token === activeUpload &&
                          uploadProgress !== undefined ? (
                          <Ink kind="caption">
                            {t("messages:mediaUploadProgress", {
                              percent: Math.floor(progress * 100),
                            })}
                          </Ink>
                        ) : null}
                      </View>
                      {entry.message.failure && (
                        <Ink kind="caption" style={styles.uploadFailure}>
                          {entry.message.failure}
                        </Ink>
                      )}
                    </View>
                  );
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
                const attachmentUpload =
                  entry && (entry.kind === "video" || inlineAudio)
                    ? {
                        id: currentMessage._id,
                        files:
                          entry.kind === "video"
                            ? entry.message.files
                            : entry.kind === "file"
                              ? entry.message.files.map((file) => ({ file }))
                              : [],
                        retry:
                          entry.message.phase === "failed"
                            ? () => retryUpload(entry)
                            : undefined,
                        progress:
                          entry.message.phase === "failed"
                            ? undefined
                            : progress,
                      }
                    : undefined;
                const failedVoice =
                  row?.invalidationStatus &&
                  row.sender === self &&
                  acceptedAttachments(row).find((item) => item.voice);
                if (failedVoice)
                  return (
                    <VoiceUploadAttachment
                      message={currentMessage}
                      duration={failedVoice.duration ?? undefined}
                      waveform={failedVoice.waveform ?? undefined}
                      progress={0}
                      retry={() => run(() => marmot.retryConversation(id))}
                    />
                  );
                if (row?.poll)
                  return (
                    <MarmotPoll group={id} row={row} canSend={canDispatch} />
                  );
                const richPoll = row ? richPollState.polls.get(row.id) : undefined;
                if (richPoll)
                  return (
                    <MarmotRichPoll
                      poll={richPoll}
                      selfKey={self}
                      names={mentionNames}
                      canSend={canDispatch}
                      onSendSpecial={(body, replyTo) =>
                        sendSpecial(richPollKind, body, replyTo)
                      }
                    />
                  );
                const taskList = row ? taskListState.lists.get(row.id) : undefined;
                if (taskList)
                  return (
                    <MarmotTaskList
                      list={taskList}
                      selfKey={self}
                      canSend={canDispatch}
                      onSendSpecial={(body, replyTo) =>
                        sendSpecial(taskListKind, body, replyTo)
                      }
                    />
                  );
                if (row?.eventKind === contactKind && !row.deleted) {
                  const contact = parseContactMessage(row.text);
                  if (contact) return <MarmotContactCard contact={contact} />;
                }
                const sharedTimer = row
                  ? sharedTimerState.timers.get(row.id)
                  : undefined;
                if (sharedTimer)
                  return (
                    <MarmotSharedTimer
                      timer={sharedTimer}
                      names={mentionNames}
                      canSend={canDispatch}
                      onSendSpecial={(body, replyTo) =>
                        sendSpecial(sharedTimerKind, body, replyTo)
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
              audioRecording={{
                isEnabled: canAttach,
                isViewOnceEnabled: false,
                canUseAudioSession: () => {
                  const call = calling.store.getState().call;
                  return !call || call.phase === "ended";
                },
                canReleaseAudioSession: () => {
                  const call = calling.store.getState().call;
                  return !call || call.phase === "ended";
                },
                onAudioSessionChange: (active) =>
                  audio.recording(active, audioSessionOwner),
                onActiveChange: recordingChanged,
              }}
              videoRecording={{
                isEnabled: canAttach,
                isViewOnceEnabled: false,
              }}
            />
          </AttachmentTrayBoundary>
          {focused && !locked && canAttach && (
            <AttachmentTray
              tray={attachmentTray}
              onQuickAction={(action) => {
                if (canDispatch()) setPanel(action);
              }}
            />
          )}
          {panel === "poll" && canSend && (
            <MarmotPollComposer
              cancel={() => setPanel(null)}
              canSend={canDispatch}
              onSend={(body) => sendSpecial(richPollKind, body, null)}
            />
          )}
          {panel === "tasklist" && canSend && (
            <MarmotTaskListComposer
              cancel={() => setPanel(null)}
              canSend={canDispatch}
              onSend={(body) => sendSpecial(taskListKind, body, null)}
            />
          )}
          {panel === "contact" && canSend && (
            <MarmotContactComposer
              cancel={() => setPanel(null)}
              canSend={canDispatch}
              onSend={(body) => sendSpecial(contactKind, body, null)}
            />
          )}
          {panel === "timer" && canSend && (
            <MarmotSharedTimerComposer
              cancel={() => setPanel(null)}
              canSend={canDispatch}
              onSend={(body) => sendSpecial(sharedTimerKind, body, null)}
            />
          )}
          {focused && foreground && !locked && canSend && (
            <OpenLaterTray
              openedAt={later}
              onCancel={() => setLater(null)}
              onSend={(time) => void sendLater(time)}
              retryAt={laterRetryAt}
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
        <LinearGradient
          pointerEvents="none"
          colors={material.canvas}
          start={{ x: 0.15, y: 0 }}
          end={{ x: 0.85, y: 1 }}
          style={StyleSheet.absoluteFill}
        />
        {!kit.reducedTransparency && (
          <BackgroundImage
            accessible={false}
            source={require("../../../assets/images/chat-contours.png")}
            resizeMode="cover"
            style={[
              StyleSheet.absoluteFill,
              styles.contours,
              { tintColor: material.contours },
            ]}
          />
        )}
        <ScreenInsets edges={["top", "left", "right"]} style={styles.screen}>
          {conversation}
        </ScreenInsets>
      </GlassBackdropTarget>
      {chrome}
    </View>
  );
}

function useMarmotInvitation(id: string, enabled: boolean) {
  const { identity, isCurrent, lock } = useLocal();
  const [loaded, setLoaded] = useState<{
    group: string;
    account: string;
    preview: MarmotGroupInvitation;
  }>();
  useEffect(() => {
    if (!enabled) return;
    let active = true;
    void marmot
      .groupInvitation(id)
      .then((preview) => {
        if (active && isCurrent() && !lock.getState().locked)
          setLoaded({ group: id, account: identity.publicKey, preview });
      })
      .catch(() => undefined);
    return () => {
      active = false;
    };
  }, [enabled, id, identity.publicKey, isCurrent, lock]);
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
  const { privacy, isCurrent, lock } = useLocal();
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
      const latest = await marmot.groupInvitation(id);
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
      await marmot.respondToInvitation(id, accept);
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
  reactionCounts: { flexDirection: "row", flexWrap: "wrap", gap: space.xs },
  reactionCount: { flexDirection: "row", alignItems: "center", gap: space.xs },
  uploadStatus: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    paddingHorizontal: space.md,
  },
  uploadFailure: { marginHorizontal: space.md, marginBottom: space.xs },
  screen: { flex: 1 },
  chrome: { position: "absolute", zIndex: 1 },
  syncing: { flex: 1, justifyContent: "center" },
  contours: { width: "100%", height: "100%", opacity: 0.25 },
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
