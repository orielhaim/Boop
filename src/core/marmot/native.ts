import { externalTreeInvite } from "./external-tree";
import { handoff, retainedAttachment } from "./attachment-verification";
import {
  marmotRelayHealthSchema,
  marmotRelayRepairProposalSchema,
  marmotRelayRepairOutcomeSchema,
} from "./relay-contract";
import type { ConversationIds } from "./conversation-ids";
import {
  accountDevicesReadinessSchema,
  closedChatSchema,
  accountRecoveryStatusSchema,
  chatHistoryImportSchema,
  compromiseWarningSchema,
  deviceLinkActivitySchema,
  deviceLinkSnapshotSchema,
  deviceSecurityStatusSchema,
  peerPqKeyAlertSchema,
  linkedDeviceSchema,
  unrecognizedSignInSchema,
  type DeviceSlot,
} from "./device-contract";
import { randomUUID } from "expo-crypto";
import { requireNativeModule } from "expo-modules-core";
import { z } from "zod";
import {
  mergeRows,
  type WindowDelta,
  windowDelta,
  windowRevision,
} from "./window-projection";
import { acceptedAttachment, message } from "./message-projection";
import { contactText } from "./contact-share";
import {
  locationKind,
  timeLockKind,
} from "../messaging/special-messages/kinds";
import { chatPreview } from "./chat-preview";
import { invitationReport, memberOutcome } from "./invite-delivery";
import {
  nativeSendStatus,
  submissionTags,
  outgoingReplyId,
  type OutgoingRecord,
} from "./outgoing-types";

export type MarmotRelays = {
  general: readonly string[];
  inbox: readonly string[];
  discovery: readonly string[];
};

const setupDestinations = z.array(
  z.object({
    endpoint: z.string().min(1),
    declared: z.boolean(),
    selected: z.boolean(),
    publicIndexer: z.boolean(),
  }),
);

const sharedMediaRow = z.object({
  group: z.string(),
  groupLabel: z.string().nullish(),
  peer: z.string().nullish(),
  message: z.string(),
  source: z.string(),
  sender: z.string(),
  at: z.number().nonnegative(),
  expiresAt: z.number().nullish(),
  caption: z.string(),
  category: z.enum(["image", "video", "audio", "file"]),
  local: retainedAttachment.nullable(),
  item: acceptedAttachment,
});
const sharedMediaPage = z.object({
  rows: z.array(sharedMediaRow),
  next: z.string().nullable(),
  baseline: z.string().nullable(),
  restart: z.boolean(),
});
export type SharedMediaRow = z.infer<typeof sharedMediaRow>;
export type SharedMediaPage = z.infer<typeof sharedMediaPage>;
export type SharedMediaQuery = {
  group?: string;
  sender?: string;
  after?: number;
  before?: number;
  caption?: string;
};

const accountRelayLists = z.object({
  general: z.array(z.string()),
  write: z.array(z.string()),
  inbox: z.array(z.string()),
  bootstrap: z.array(z.string()),
  allowed: z.array(z.string()),
  retiredHosts: z.array(z.string()),
});
export type MarmotRelayLists = z.infer<typeof accountRelayLists>;

const relayLiveness = z.object({
  url: z.string(),
  status: z.enum(["unknown", "connecting", "connected", "offline"]),
  lastError: z.string().nullish(),
  lastAttempt: z.number().nullish(),
});
export type MarmotRelayLiveness = z.infer<typeof relayLiveness>;

const avatarAsset = z.object({
  target: z.string(),
  reference: z.string().nullish(),
  revision: windowRevision.shape.sequence,
  availability: z.enum(["missing", "ready", "stale", "invalidated"]),
});
export type MarmotAvatarAsset = z.infer<typeof avatarAsset>;

const chatMute = z.object({
  muted: z.boolean(),
  mutedUntilMs: z.number().int().nonnegative().nullish(),
});

const chatRow = z.object({
  id: z.string(),
  title: z.string().nullish(),
  peer: z.string().nullish(),
  image: z.string().nullish(),
  avatarAsset: avatarAsset.nullish(),
  kind: z.enum(["unknown", "direct", "group"]),
  lifecycle: z.string(),
  membership: z.string(),
  invited: z.boolean(),
  pinned: z.boolean(),
  ...chatMute.shape,
  archived: z.boolean(),
  unread: z.number().nonnegative(),
  mentioned: z.boolean(),
  manualUnread: z.boolean(),
  updatedAt: z.number().nonnegative(),
  previewSelection: z.enum(["draft", "message", "invitation", "empty"]),
  preview: chatPreview.nullish(),
  draft: z.string().nullish(),
});

const chatListMetadata = windowRevision.extend({ kind: z.literal("chatList") });
const chatListSnapshot = chatListMetadata.extend({
  rows: z.array(chatRow).max(200),
});
const attentionSnapshot = windowRevision.extend({
  kind: z.literal("attention"),
  count: z.number().nullish(),
});
const groupMembership = z.enum(["member", "left", "removed", "device_removed"]);
const groupLifecycle = z.enum([
  "stable",
  "pending_publish",
  "merging",
  "recovering",
  "unrecoverable",
  "disbanded",
  "reinitialized",
]);
const groupEncryptionStatus = z.enum([
  "unavailable",
  "classical",
  "post_quantum",
]);
const reinitSuccessorStatus = z.enum(["awaiting", "not_received", "dismissed"]);
const groupMember = z.object({
  id: z.string(),
  npub: z.string(),
  name: z.string().nullish(),
  self: z.boolean(),
  admin: z.boolean(),
  devices: z.number().int().nonnegative(),
});
const groupAccess = z.object({
  id: z.string().min(1),
  membership: groupMembership,
  lifecycle: groupLifecycle,
  pendingInvitation: z.boolean(),
  pendingLeave: z.boolean(),
  unrecoverable: z.boolean(),
  disbanding: z.boolean(),
  encryptionStatus: groupEncryptionStatus,
  reinitialized: z.boolean(),
  successorStatus: reinitSuccessorStatus.nullish(),
  kind: chatRow.shape.kind.nullish(),
  members: z.array(z.string()),
});
const groupInvitation = z.object({
  inviter: z.string().nullish(),
  name: z.string(),
  memberCount: z.number().int().nonnegative(),
  members: z.array(groupMember.pick({ id: true, npub: true, name: true })),
});
const groupDiagnostics = z.object({
  commit: z.enum(["sending", "stuck"]).nullish(),
  automaticRecoveryFailed: z.boolean(),
  historyIncomplete: z.boolean(),
  backupCatalogued: z.boolean(),
  rejoinOffers: z.array(
    z.object({ welcome: z.string(), inviter: z.string(), token: z.string() }),
  ),
});
const groupRosterSnapshot = windowRevision.extend({
  kind: z.literal("groupRoster"),
  details: z.object({
    revision: windowRevision.shape.sequence,
    membership: groupMembership,
    lifecycle: groupLifecycle,
    members: z.array(groupMember),
  }),
});
const groupDetails = z.object({
  avatarAsset: avatarAsset.nullish(),
  id: z.string(),
  name: z.string(),
  description: z.string(),
  image: z.string().nullish(),
  mediaV2: z.boolean(),
  mediaEndpoints: z.array(z.string()),
  unrecoverable: z.boolean(),
  convergenceParked: z.boolean(),
  disbanding: z.boolean(),
  encryptionStatus: groupEncryptionStatus,
  reinitialized: z.boolean(),
  successorStatus: reinitSuccessorStatus.nullish(),
  epoch: windowRevision.shape.sequence,
  relays: z.array(z.string()),
  membership: groupMembership,
  pendingInvitation: z.boolean(),
  kind: chatRow.shape.kind.nullish(),
  pendingLeave: z.boolean(),
  leaveBlocked: z.boolean(),
  createdAt: z.number().nullish(),
  ...chatMute.shape,
  notificationMode: z
    .enum(["all", "direct_mentions_only"])
    .transform((value) =>
      value === "all" ? ("all" as const) : ("mentions" as const),
    ),
  archived: z.boolean(),
  canEdit: z.boolean(),
  lifecycle: groupLifecycle,
  canStepDown: z.boolean(),
  canInvite: z.boolean(),
  canLeave: z.boolean(),
  canCancelLeave: z.boolean(),
  canDisband: z.boolean(),
  canEnableDisbanding: z.boolean(),
  hasDisbandingBlockers: z.boolean(),
  ownAccountBlocksDisbanding: z.boolean(),
  disbandingBlockers: z.array(z.string().regex(/^[a-f0-9]{64}$/)),
  members: z.array(
    groupMember.extend({
      canPromote: z.boolean(),
      canRemove: z.boolean(),
      canDemote: z.boolean(),
    }),
  ),
});
const groupStateSnapshot = windowRevision.extend({
  kind: z.literal("groupState"),
  details: groupDetails,
});
const groupCallSnapshot = windowRevision.extend({
  kind: z.literal("groupCall"),
  announcements: z
    .array(
      z.object({
        text: z.string(),
        sender: z.string(),
        sentAt: z.number(),
        invalidated: z.boolean(),
      }),
    )
    .max(64),
});
const conversationMetadata = windowRevision.extend({
  kind: z.literal("conversation"),
  title: z.string().nullish(),
  peer: z.string().nullish(),
  image: z.string().nullish(),
  avatarAsset: avatarAsset.nullish(),
  lifecycle: z.string(),
  memberCount: z.number().nullish(),
  invited: z.boolean(),
  authorityReady: z.boolean(),
  participating: z.boolean(),
  canSend: z.boolean(),
  firstUnread: z.string().nullish(),
  atTail: z.boolean(),
  draft: z
    .object({
      text: z.string(),
      replyTo: z.string().nullish(),
    })
    .nullish(),
  identities: z.array(
    z.object({
      id: z.string(),
      name: z.string(),
      avatarAsset: avatarAsset.nullish(),
    }),
  ),
});
const conversationSnapshot = conversationMetadata.extend({
  messages: z.array(message).max(200),
});

const readiness = z.enum([
  "initializing",
  "local_ready",
  "publishing",
  "network_ready",
  "recovery_required",
]);
const accountKey = z.string().regex(/^[0-9a-f]{64}$/);
const account = z.object({
  key: accountKey,
  readiness,
  signedOut: z.boolean(),
  unlinked: z.boolean(),
});
const signOutFailure = z.object({ eventId: z.string(), reason: z.string() });
const accountCleanup = z.object({
  completed: z.boolean(),
  reason: z.string().nullable(),
});
const signOutOutcome = z.object({
  keyPackagesDeleted: z.number().int().nonnegative(),
  keyPackageFailures: z.array(signOutFailure),
  localCleanup: accountCleanup,
});
const wipeOutcome = z.object({
  groupsLeft: z.number().int().nonnegative(),
  groupLeaveFailures: z.array(
    z.object({ groupId: z.string(), reason: z.string() }),
  ),
  keyPackagesDeleted: z.number().int().nonnegative(),
  keyPackageFailures: z.array(signOutFailure),
  localCleanup: accountCleanup,
  localAccountRemoved: z.boolean(),
  groupsLeftToSiblings: z.number().int().nonnegative(),
  siblingsNotReached: z.boolean(),
  socialCleanup: accountCleanup,
});
const onboardingStep = z.enum([
  "profile",
  "follows",
  "relays",
  "inbox_relays",
  "single_device",
  "key_package",
]);
const onboardingDeviceNotice = z.object({
  discovery: z.enum(["none_found", "other_installation_possible", "unknown"]),
  complete: z.boolean(),
});
const onboardingSnapshot = z.object({
  ready: z.boolean(),
  revision: z.string().regex(/^\d+$/),
  epoch: z.string().nullish(),
  proposal: z
    .object({
      read: z.array(z.string()),
      write: z.array(z.string()),
      inconclusive: z.boolean(),
    })
    .nullish(),
  deviceNotice: onboardingDeviceNotice.nullish(),
  steps: z.array(
    z.object({
      step: onboardingStep,
      issues: z.array(z.string()),
      actions: z.array(z.string()),
      status: z.enum([
        "pending",
        "checking",
        "passed",
        "needs_input",
        "retryable_failure",
        "waiting_for_signer",
        "skipped",
      ]),
    }),
  ),
});
export type MarmotAccount = z.infer<typeof account>;
export type SignOutOutcome = z.infer<typeof signOutOutcome>;
export type WipeOutcome = z.infer<typeof wipeOutcome>;
export type MarmotOnboarding = z.infer<typeof onboardingSnapshot>;
export type OnboardingDeviceNotice = z.infer<typeof onboardingDeviceNotice>;
export type OnboardingAction =
  | { action: "read" | "run" | "recover" | "cancel" | "cancelRepair" }
  | {
      action: "retry" | "skip" | "propose";
      step: z.infer<typeof onboardingStep>;
    }
  | { action: "approve" | "acknowledge"; displayed: MarmotOnboarding };
export type IdentityInput =
  { name: string; about: string } | { importToken: string };

const backupState = z.object({
  enabled: z.boolean(),
  thisDeviceWrites: z.boolean(),
  phase: z.enum([
    "idle",
    "discovering",
    "restoring",
    "complete",
    "partial",
    "unavailable",
    "cancelled",
  ]),
  operation: z.string().nullish(),
  imported: z.number().int().nonnegative(),
  failed: z.number().int().nonnegative(),
  skipped: z.number().int().nonnegative(),
});
const recoveryPosition = z.number().int().min(1).max(24);
const recoveryWords = z.object({
  words: z.array(z.string().min(1)).length(24),
  positions: z
    .tuple([recoveryPosition, recoveryPosition])
    .refine(([first, second]) => first < second),
});
export type MarmotBackupState = z.infer<typeof backupState>;
export type MarmotRecoveryWords = z.infer<typeof recoveryWords>;
const groupDisposition = z.enum([
  "published",
  "accepted_pending",
  "completion_unknown",
]);
const groupInviteResult = z.object({
  planned: z.boolean(),
  members: z.array(memberOutcome),
  disposition: groupDisposition.nullish(),
});
const groupCreation = z.object({
  groupId: z.string().nullish(),
  createdAt: z.number().int().nonnegative().nullish(),
  members: z.array(memberOutcome),
});
const searchResult = z.object({
  id: z.string(),
  sender: z.string(),
  text: z.string(),
  sentAt: z.number(),
  expiresAt: z.number().nonnegative().nullish(),
});
const searchPage = z.object({
  rows: searchResult.array().max(40),
  next: z
    .object({ at: z.number().int().nonnegative(), id: z.string().min(1) })
    .nullable(),
});
const voiceNote = z.object({
  target: z.tuple([
    z.string(),
    z.string(),
    z.string(),
    z.number().int().nonnegative(),
  ]),
  hash: z.string().nullable(),
  sender: z.string(),
  incoming: z.boolean(),
  duration: z.number().positive().nullable(),
  expiresAt: z.number().nullable(),
  sentAt: z.number().nonnegative(),
});
const voiceNotePage = z.object({
  rows: voiceNote.array().max(24),
  next: z.string().nullish(),
});
export type MarmotVoiceNotePage = z.infer<typeof voiceNotePage>;
const editHistory = z.object({
  more: z.boolean(),
  versions: z
    .array(z.object({ id: z.string(), text: z.string(), at: z.number() }))
    .max(25),
});
export type MarmotSearchResult = z.infer<typeof searchResult>;
export type MarmotEditHistory = z.infer<typeof editHistory>;

export type MarmotChatRow = z.infer<typeof chatRow>;
export type MarmotMessage = z.infer<typeof message>;
export type MarmotChatList = z.infer<typeof chatListSnapshot>;
export type MarmotConversation = z.infer<typeof conversationSnapshot>;
export type MarmotReadiness = z.infer<typeof readiness>;
export type MarmotChatView = "chats" | "unread" | "archived" | "left";
export type MarmotGroupDetails = z.infer<typeof groupDetails>;
export type MarmotGroupInvitation = z.infer<typeof groupInvitation>;
export type MarmotGroupDiagnostics = z.infer<typeof groupDiagnostics>;
export type MarmotGroupDisposition = z.infer<typeof groupDisposition>;
export type MarmotMemberOutcome = z.infer<typeof memberOutcome>;
type MemberAction = "promote" | "demote" | "remove" | "stepDown";
type MembershipAction =
  "leave" | "cancelLeave" | "deleteLocal" | "disband" | "enableDisbanding";
export type MarmotUpload = {
  path: string;
  name: string;
  type: string;
  dimensions?: string;
  thumbhash?: string;
  duration?: string;
  waveform?: string;
  presentation?: "voice" | "round" | "spoiler";
};
const optionalText = z
  .string()
  .nullish()
  .transform((value) => value ?? undefined);
const publicProfile = z.object({
  key: accountKey,
  name: optionalText,
  displayName: optionalText,
  about: optionalText,
  picture: optionalText,
  banner: optionalText,
  nip05: optionalText,
  lud16: optionalText,
  website: optionalText,
  bot: z.boolean(),
});
export type MarmotPublicProfile = z.output<typeof publicProfile>;
export type MarmotProfileEdits = Partial<
  Record<
    | "display_name"
    | "name"
    | "about"
    | "picture"
    | "banner"
    | "nip05"
    | "lud16"
    | "website",
    string
  >
>;

const directoryResult = z.object({
  key: accountKey,
  profile: publicProfile.nullish(),
});
const blockListSnapshot = z.object({
  revision: z.string().regex(/^\d+$/),
  keys: accountKey.array(),
});

type Events = {
  onboardingProgress: (event: { id: string; step: string }) => void;
  accountEvent: (event: unknown) => void;
  memoryPressure: () => void;
  blockedUsers: (event: { id: string; rows: unknown }) => void;
  backupRestore: (event: { id: string; rows: unknown }) => void;
  relayLiveness: (event: { id: string; rows: unknown }) => void;
  directorySearchResults: (event: { id: string; rows: unknown }) => void;
  attachmentProgress: (event: {
    transfer: string;
    received: number;
    total?: number | null;
    state: string;
  }) => void;
  windowChanged: (event: {
    id: string;
    snapshot?: unknown;
    delta?: unknown;
  }) => void;
  windowClosed: (event: { id: string; code: string }) => void;
};

type Bridge = {
  addListener<Event extends keyof Events>(
    name: Event,
    listener: Events[Event],
  ): { remove(): void };
  listAccounts(
    general: readonly string[],
    discovery: readonly string[],
    mediaOrigin: string | null,
  ): Promise<unknown>;
  prepareIdentityImport(
    token: string,
    input: string,
    password: string,
  ): Promise<string>;
  discardIdentityImport(token: string): Promise<void>;
  accountSetupDestinations(
    token: string | null,
    declared: readonly string[],
    selected: readonly string[],
    selectedOnly: boolean,
  ): Promise<unknown>;
  installAccount(
    token: string | null,
    name: string | null,
    about: string | null,
    general: readonly string[],
    inbox: readonly string[],
    discovery: readonly string[],
    selectedRelaysOnly: boolean,
  ): Promise<unknown>;
  accountOnboarding(
    key: string,
    action: string,
    step: string | null,
    revision: string | null,
    epoch: string | null,
    progressId: string | null,
  ): Promise<unknown>;
  selectSigner(key: string): Promise<unknown>;
  releaseSignerAccount(key: string): Promise<void>;
  accountNetworkReady(key: string): Promise<boolean>;
  requestAvatarAssets(owner: string, targets: string[]): Promise<unknown>;
  readAvatarAssets(owner: string, references: string[]): Promise<unknown>;
  clearMarmotAvatarCache(owner: string): Promise<void>;
  readProfiles(owner: string, keys: string[]): Promise<unknown>;
  refreshProfiles(
    owner: string,
    keys: string[],
    hints: readonly string[],
  ): Promise<unknown>;
  updatePublicProfile(owner: string, fields: MarmotProfileEdits): Promise<void>;
  cachedDirectorySearch(owner: string, query: string): Promise<unknown>;
  prepareObservation(id: string, accountScoped: boolean): boolean;
  searchDirectory(owner: string, id: string, query: string): Promise<void>;
  cancelObservation(id: string): void;
  removeAccount(key: string): Promise<void>;
  retrySocialCleanup(key: string): Promise<void>;
  signInAccount(key: string): Promise<void>;
  signOutAccount(key: string, deleteKeyPackages: boolean): Promise<unknown>;
  signOutAndWipeAccount(key: string): Promise<unknown>;
  resumeAccountSetup(): Promise<void>;
  openAccount(
    key: string,
    general: readonly string[],
    discovery: readonly string[],
    mediaOrigin: string | null,
    chatRead: readonly string[] | null,
  ): Promise<unknown>;
  signNostrEvent(key: string, event: string): Promise<string>;
  nostrCipher(
    key: string,
    peer: string,
    value: string,
    nip44: boolean,
    encrypt: boolean,
  ): Promise<string>;
  exportIdentity(key: string, password: string | null): Promise<string>;
  shutdownRuntime(): Promise<void>;
  closeAccount(owner: string, pauseMessaging: boolean): Promise<void>;
  catchUp(owner: string): Promise<void>;
  nextRetentionSweepDue(owner: string, nowMs: number): Promise<unknown>;
  sweepExpiredRetention(owner: string, nowMs: number): Promise<void>;
  notifyConnectivityRestored(owner: string): Promise<void>;
  accountRelayLists(key: string): Promise<unknown>;
  accountRelayHealth(key: string, check: boolean): Promise<unknown>;
  accountSelectedRelaysOnly(key: string): Promise<boolean>;
  setAccountSelectedRelaysOnly(key: string, selected: boolean): Promise<void>;
  dismissRelayWarning(
    key: string,
    kind: string,
    fingerprint: string,
  ): Promise<unknown>;
  clearDismissedRelayWarnings(key: string): Promise<unknown>;
  proposeRelayRepair(key: string): Promise<unknown>;
  applyRelayRepair(key: string, proposalId: string): Promise<unknown>;
  refreshAccountRelayLists(key: string, urls: readonly string[]): Promise<void>;
  classifyRelays(key: string, urls: readonly string[]): Promise<unknown>;
  setAccountRelays(
    key: string,
    inbox: boolean,
    urls: readonly string[],
    bootstrap: readonly string[],
  ): Promise<void>;
  reconnectMarmotRelay(owner: string, url: string): Promise<void>;
  watchRelayLiveness(key: string, id: string): Promise<void>;
  watchBackupRestore(owner: string, id: string): Promise<void>;
  backupState(owner: string): Promise<unknown>;
  beginBackup(owner: string): Promise<unknown>;
  backupAction(
    owner: string,
    action: "cancel" | "confirm" | "disable" | "restore" | "cancelRestore",
    words: string[],
  ): Promise<void>;
  backupConditions(
    owner: string,
    wifi: boolean,
    charging: boolean,
  ): Promise<void>;
  backupNow(owner: string): Promise<string>;
  conversationSuccessors(owner: string): Promise<unknown>;
  openChatList(
    owner: string,
    id: string,
    view: MarmotChatView,
    invitations: boolean,
    search: string | null,
  ): Promise<unknown>;
  openAttention(owner: string, id: string): Promise<unknown>;
  openGroupState(
    owner: string,
    id: string,
    group: string,
    roster: boolean,
  ): Promise<unknown>;
  openGroupCall(owner: string, id: string, group: string): Promise<unknown>;
  openConversation(
    owner: string,
    id: string,
    group: string,
    target: string | null,
    speculative: boolean,
  ): Promise<unknown>;
  beginConversationOpen?(owner: string, id: string): Promise<void>;
  cancelConversationOpen?(id: string): Promise<void>;
  finishConversationOpen?(id: string): Promise<void>;
  observeWindow(id: string): Promise<void>;
  closeWindow(id: string): Promise<void>;
  windowSnapshot(id: string): Promise<unknown>;
  pageWindow(
    id: string,
    generation: string,
    sequence: string,
    direction: string,
  ): Promise<unknown>;
  anchorWindow(
    id: string,
    generation: string,
    sequence: string,
    target: string,
  ): Promise<unknown>;
  jumpToMessage(
    id: string,
    generation: string,
    sequence: string,
    target: string,
  ): Promise<unknown>;
  startDirect(account: string, peer: string): Promise<string>;
  prewarmInvitees(owner: string, members: string[]): Promise<void>;
  createGroup(
    owner: string,
    name: string,
    description: string | null,
    members: string[],
    image: string | null,
    admins: string[],
  ): Promise<unknown>;
  respondToInvitation(
    owner: string,
    group: string,
    accept: boolean,
  ): Promise<void>;
  groupAccess(
    owner: string,
    group: string,
    includeMembers: boolean,
  ): Promise<unknown>;
  dismissReinitSuccessorNotice(owner: string, group: string): Promise<void>;
  groupInvitation(
    owner: string,
    group: string,
    preview: boolean,
  ): Promise<unknown>;
  groupDiagnostics(owner: string, group: string): Promise<unknown>;
  groupMemberIds(owner: string, groups: string[]): Promise<unknown>;
  viewGroupImage(owner: string, group: string, hash: string): Promise<string>;
  updateGroupImage(
    owner: string,
    group: string,
    path: string | null,
  ): Promise<unknown>;
  updateGroupMedia(
    owner: string,
    group: string,
    origins: string[],
  ): Promise<unknown>;
  existingDirectConversation(
    owner: string,
    peer: string,
  ): Promise<string | null>;
  sharedMediaPage(
    owner: string,
    group: string | null,
    sender: string | null,
    after: number | null,
    before: number | null,
    caption: string | null,
    cursor: string | null,
    baseline: string | null,
  ): Promise<unknown>;
  sharedMediaChanges(owner: string, baseline: string): Promise<unknown>;
  sharedMediaRelease(handle: string): Promise<void>;
  searchConversation(
    owner: string,
    group: string,
    text: string,
    before: number | null,
    id: string | null,
  ): Promise<unknown>;
  releaseAttachmentHistoryCursor(token: string): Promise<void>;
  editHistory(
    owner: string,
    group: string,
    message: string,
    before: number | null,
    id: string | null,
  ): Promise<unknown>;
  updateGroup(
    owner: string,
    group: string,
    name: string | null,
    description: string | null,
  ): Promise<unknown>;
  respondToRejoin(
    owner: string,
    welcome: string,
    token: string | null,
  ): Promise<void>;
  inviteMembers(
    key: string,
    group: string,
    members: string[],
    admins: string[],
  ): Promise<unknown>;
  invitationReport(key: string, group: string): Promise<unknown>;
  dismissExpiredInvitation(key: string, id: string): Promise<void>;
  changeMember(
    owner: string,
    group: string,
    member: string,
    action: MemberAction,
  ): Promise<unknown>;
  changeMembership(
    owner: string,
    group: string,
    action: MembershipAction,
  ): Promise<unknown>;
  queuedSendStatus(
    account: string,
    group: string,
    token: string,
  ): Promise<unknown>;
  sendQueuedText(
    account: string,
    group: string,
    text: string,
    token: string,
    reply: string | null,
    tags: string[][],
  ): Promise<string>;
  sendQueuedSpecial(
    account: string,
    group: string,
    kind: number,
    body: string,
    tags: string[][],
    recipients: string[],
    token: string,
  ): Promise<string>;
  sendQueuedPoll(
    account: string,
    group: string,
    question: string,
    options: string[],
    multiple: boolean,
    expiresAt: number | null,
    token: string,
    tags: string[][],
  ): Promise<string>;
  stageOutgoingFile(
    account: string,
    path: string,
    destination: string,
    key: string,
    transfer: string,
  ): Promise<number>;
  sendQueuedMedia(
    account: string,
    group: string,
    files: Record<string, string>[],
    caption: string | null,
    token: string,
    servers: string[],
    mirror: boolean,
    tags: string[][],
  ): Promise<string>;
  saveDraft(
    account: string,
    group: string,
    text: string,
    reply: string | null,
  ): Promise<void>;
  announceGroupCall(owner: string, group: string, body: string): Promise<void>;
  cancelUpload(token: string): Promise<boolean>;
  audioMetadata(path: string): Promise<unknown>;
  inspectMediaFile(
    path: string,
    image: boolean,
    poster: boolean,
  ): Promise<unknown>;
  registerAttachmentTransfer(transfer: string): void;
  interruptAttachmentTransfer(transfer: string): Promise<void>;
  downloadAttachment(
    owner: string,
    group: string,
    id: string,
    source: string,
    index: number,
    transfer: string,
  ): Promise<string>;
  attachmentTransferState(
    owner: string,
    group: string,
    id: string,
    source: string,
    index: number,
  ): Promise<string | null>;
  controlAttachment(
    owner: string,
    group: string,
    id: string,
    source: string,
    index: number,
    action: "cancel" | "remove",
  ): Promise<boolean>;
  openAttachment(
    owner: string,
    group: string,
    id: string,
    source: string,
    index: number,
  ): Promise<unknown>;
  releaseAttachment(owner: string, lease: string): Promise<void>;
  handoffAttachment(
    lease: string,
    share: boolean,
    excludeBoop: boolean,
  ): Promise<void>;
  storageUsage(owner: string): Promise<number>;
  clearDownloads(owner: string): Promise<void>;
  retainedAttachment(
    owner: string,
    group: string,
    id: string,
    source: string,
    index: number,
  ): Promise<unknown>;
  recentVoiceNotes(
    sender: string,
    since: number,
    onlyOutgoing: boolean,
    cursor: string | null,
  ): Promise<unknown>;
  editMessage(
    owner: string,
    group: string,
    id: string,
    content: string,
  ): Promise<void>;
  editLocalMessageWithClientToken(
    owner: string,
    group: string,
    originalToken: string,
    content: string,
    editToken: string,
  ): Promise<string>;
  deleteMessage(owner: string, group: string, id: string): Promise<void>;
  discardFailedSend(owner: string, group: string, id: string): Promise<unknown>;
  reportMessage(
    owner: string,
    group: string,
    id: string,
    spam: boolean,
  ): Promise<void>;
  reactToMessage(
    owner: string,
    group: string,
    id: string,
    emoji: string,
    remove: boolean,
  ): Promise<void>;
  markRead(owner: string, group: string, id: string): Promise<void>;
  setArchived(owner: string, group: string, archived: boolean): Promise<void>;
  setPinned(owner: string, groups: string[], pinned: boolean): Promise<void>;
  reorderPinnedChats(owner: string, visibleOrder: string[]): Promise<void>;
  setChatMuted(
    owner: string,
    group: string,
    until: number | null,
  ): Promise<void>;
  clearChatMuted(owner: string, group: string): Promise<void>;
  setChatNotificationMode(
    owner: string,
    group: string,
    mode: "all" | "mentions",
  ): Promise<void>;
  pendingExternalTreeInvites(owner: string): Promise<unknown>;
  acceptExternalTreeInvite(owner: string, deliveryId: string): Promise<unknown>;
  declineExternalTreeInvite(
    owner: string,
    deliveryId: string,
  ): Promise<boolean>;
  watchBlockedUsers(owner: string, id: string): Promise<void>;
  setBlocked(owner: string, key: string, blocked: boolean): Promise<unknown>;
  retryConversation(owner: string, group: string): Promise<void>;
  vote(
    owner: string,
    group: string,
    id: string,
    choice: string[],
  ): Promise<void>;
  startAccountEvents(subscriptionId: string, account: string): Promise<void>;
  stopAccountEvents(subscriptionId: string): Promise<void>;
  linkedDevices(account: string): Promise<unknown>;
  accountIsUnlinked(account: string): Promise<boolean>;
  accountRecoveryStatus(account: string): Promise<unknown>;
  dismissHistoryNotice(account: string, id: string): Promise<boolean>;
  deviceLinkSnapshot(account: string): Promise<unknown>;
  deviceLinkActivity(account: string): Promise<unknown>;
  deviceSecurityStatus(account: string): Promise<unknown>;
  peerPqKeyAlerts(account: string): Promise<unknown>;
  confirmPeerPqKey(
    account: string,
    peer: string,
    observedHash: string,
  ): Promise<void>;
  dismissPeerPqKeyAlert(
    account: string,
    peer: string,
    observedHash: string | null,
  ): Promise<void>;
  startDeviceLink(account: string): Promise<unknown>;
  cancelDeviceLink(account: string): Promise<unknown>;
  confirmDeviceLinkMatch(account: string, code: string[]): Promise<unknown>;
  reportDeviceLinkMismatch(account: string, code: string[]): Promise<unknown>;
  linkDevice(
    account: string,
    prompt: string,
    code: string[],
    label: string,
    allChats: boolean,
    history: boolean,
  ): Promise<unknown>;
  declineDeviceLink(account: string, prompt: string): Promise<unknown>;
  reportDeviceLinkPromptMismatch(
    account: string,
    prompt: string,
    code: string[],
  ): Promise<unknown>;
  renameLinkedDevice(
    account: string,
    slot: DeviceSlot,
    label: string,
  ): Promise<void>;
  updateLinkedDeviceSettings(
    account: string,
    slot: DeviceSlot,
    allChats: boolean | null,
    history: boolean | null,
    keep: boolean | null,
  ): Promise<void>;
  removeLinkedDevice(account: string, slot: DeviceSlot): Promise<void>;
  unrecognizedSignIns(account: string): Promise<unknown>;
  checkSignIns(account: string): Promise<unknown>;
  answerSignIn(
    account: string,
    slot: DeviceSlot,
    response: SignInResponse,
  ): Promise<void>;
  compromiseWarning(account: string): Promise<unknown>;
  dismissCompromiseWarning(account: string): Promise<void>;
  startFresh(account: string): Promise<void>;
  startedFresh(account: string): Promise<boolean>;
  chatHistoryImports(account: string): Promise<unknown>;
  keyPackageRefreshOverdue(account: string): Promise<boolean>;
  removedDeviceLeftoverChats(account: string): Promise<number>;
  chatsClosedToLinkedDevices(account: string): Promise<unknown>;
  resetDeviceGroupForRepair(account: string): Promise<unknown>;
  rotateKeyPackage(account: string): Promise<void>;
  dismissDeviceGroupMoveSibling(
    account: string,
    move: string,
    slot: DeviceSlot,
  ): Promise<unknown>;
  accountDevicesActivation(account: string, group: string): Promise<unknown>;
  enableAccountDevices(account: string, group: string): Promise<void>;
};

type Revision = z.infer<typeof windowRevision>;
type WindowState<S> =
  { status: "ready"; snapshot: S } | { status: "closed"; code: string };

export type MarmotWindow<S, Direction> = {
  getState(): WindowState<S>;
  subscribe(listener: () => void): () => void;
  refresh(): void;
  page(direction: Direction): Promise<void>;
  anchor(target: string): Promise<void>;
  jump(target: string): Promise<void>;
  close(): Promise<void>;
};

const native = () => requireNativeModule<Bridge>("BoopMarmot");

export const marmotDirectory = {
  async read(owner: string, keys: string[]) {
    return publicProfile
      .array()
      .parse(await native().readProfiles(owner, keys));
  },
  async refresh(owner: string, keys: string[], hints: readonly string[] = []) {
    return publicProfile
      .array()
      .parse(await native().refreshProfiles(owner, keys, hints));
  },
  update(owner: string, edits: MarmotProfileEdits) {
    return native().updatePublicProfile(owner, edits);
  },
  async searchCached(owner: string, query: string) {
    return directoryResult
      .array()
      .parse(await native().cachedDirectorySearch(owner, query));
  },
  async search(
    owner: string,
    id: string,
    query: string,
    signal: AbortSignal,
    receive: (rows: z.infer<typeof directoryResult>[]) => void,
  ) {
    if (signal.aborted) return;
    const { close, completed } = observeRows(
      "directorySearchResults",
      id,
      (bridge) => bridge.searchDirectory(owner, id, query),
      directoryResult.array(),
      receive,
    );
    signal.addEventListener("abort", close, { once: true });
    if (signal.aborted) close();
    try {
      await completed;
    } finally {
      signal.removeEventListener("abort", close);
    }
  },
};

const retentionDue = z.object({ dueAtMs: z.number().nonnegative().nullable() });

export const marmotRelays = {
  async health(key: string, check = false) {
    return marmotRelayHealthSchema.parse(
      await native().accountRelayHealth(key, check),
    );
  },
  selectedOnly: (key: string) => native().accountSelectedRelaysOnly(key),
  setSelectedOnly: (key: string, selected: boolean) =>
    native().setAccountSelectedRelaysOnly(key, selected),
  async dismiss(key: string, kind: string, fingerprint: string) {
    return marmotRelayHealthSchema.parse(
      await native().dismissRelayWarning(key, kind, fingerprint),
    );
  },
  async clearDismissed(key: string) {
    return marmotRelayHealthSchema.parse(
      await native().clearDismissedRelayWarnings(key),
    );
  },
  async proposeRepair(key: string) {
    return marmotRelayRepairProposalSchema.parse(
      await native().proposeRelayRepair(key),
    );
  },
  async applyRepair(key: string, proposalId: string) {
    return marmotRelayRepairOutcomeSchema.parse(
      await native().applyRelayRepair(key, proposalId),
    );
  },
  refresh: (key: string, urls: readonly string[]) =>
    native().refreshAccountRelayLists(key, urls),
  async read(key: string) {
    return accountRelayLists.parse(await native().accountRelayLists(key));
  },
  async classify(key: string, urls: readonly string[]) {
    return z
      .array(z.enum(["allowed", "retired", "unsafe", "invalid"]))
      .parse(await native().classifyRelays(key, urls));
  },
  set(
    key: string,
    list: "general" | "inbox",
    urls: readonly string[],
    bootstrap: readonly string[],
  ) {
    return native().setAccountRelays(key, list === "inbox", urls, bootstrap);
  },
  reconnect: (owner: string, url: string) =>
    native().reconnectMarmotRelay(owner, url),
  observe: (
    key: string,
    receive: (rows: MarmotRelayLiveness[]) => void,
    ended: () => void,
  ) =>
    observeAccount("relayLiveness", key, relayLiveness.array(), receive, ended),
};

export const marmotBlocks = {
  observe: (
    owner: string,
    receive: (snapshot: z.infer<typeof blockListSnapshot>) => void,
    ended: (error: unknown) => void,
  ) => observeAccount("blockedUsers", owner, blockListSnapshot, receive, ended),
  async set(owner: string, key: string, blocked: boolean) {
    return blockListSnapshot.parse(
      await native().setBlocked(owner, key, blocked),
    );
  },
};

type ObservationEvent =
  "directorySearchResults" | "relayLiveness" | "blockedUsers" | "backupRestore";

function observeRows<T>(
  event: ObservationEvent,
  id: string,
  watch: (bridge: Bridge) => Promise<void>,
  schema: z.ZodType<T>,
  receive: (rows: T) => void,
) {
  const bridge = native();
  if (
    !bridge.prepareObservation(
      id,
      event === "blockedUsers" || event === "backupRestore",
    )
  )
    throw new Error("AccountBusy");
  let closed = false;
  let listener: ReturnType<Bridge["addListener"]> | undefined;
  let fail: (error: unknown) => void = () => {};
  function close() {
    if (closed) return;
    closed = true;
    listener?.remove();
    bridge.cancelObservation(id);
  }
  const invalid = new Promise<never>((_, reject) => {
    fail = reject;
  });
  try {
    listener = bridge.addListener(event, (update) => {
      if (closed || update.id !== id) return;
      const parsed = schema.safeParse(update.rows);
      if (parsed.success) receive(parsed.data);
      else fail(parsed.error);
    });
    const completed = Promise.race([watch(bridge), invalid]).finally(close);
    return { close, completed };
  } catch (error) {
    close();
    throw error;
  }
}

function observeAccount<T>(
  event: "relayLiveness" | "blockedUsers" | "backupRestore",
  owner: string,
  schema: z.ZodType<T>,
  receive: (rows: T) => void,
  ended: (error: unknown) => void,
) {
  const id = randomUUID();
  const { close, completed } = observeRows(
    event,
    id,
    (bridge) =>
      event === "relayLiveness"
        ? bridge.watchRelayLiveness(owner, id)
        : event === "blockedUsers"
          ? bridge.watchBlockedUsers(owner, id)
          : bridge.watchBackupRestore(owner, id),
    schema,
    receive,
  );
  let cancelled = false;
  void completed.then(
    () => {
      if (!cancelled) ended(undefined);
    },
    (error: unknown) => {
      if (!cancelled) ended(error);
    },
  );
  return () => {
    cancelled = true;
    close();
  };
}

export const marmotAccounts = {
  async prepareImport(token: string, input: string, password: string) {
    return accountKey.parse(
      await native().prepareIdentityImport(token, input, password),
    );
  },
  discardImport: (token: string) => native().discardIdentityImport(token),
  async list({ general, discovery }: MarmotRelays, mediaOrigin: string | null) {
    return account
      .array()
      .parse(await native().listAccounts(general, discovery, mediaOrigin));
  },
  async setupDestinations(
    token: string | null,
    { general, inbox, discovery }: MarmotRelays,
    selectedOnly: boolean,
  ) {
    // Match createIdentityWithInitialProfile's bootstrap or the reviewed
    // import's discovery list. Only MDK can add previously saved choices.
    return setupDestinations.parse(
      await native().accountSetupDestinations(
        token,
        [...general, ...inbox],
        token === null ? general : discovery,
        selectedOnly,
      ),
    );
  },
  async install(
    input: IdentityInput,
    { general, inbox, discovery }: MarmotRelays,
    selectedRelaysOnly = false,
  ) {
    const key =
      "importToken" in input
        ? await native().installAccount(
            input.importToken,
            null,
            null,
            general,
            inbox,
            discovery,
            selectedRelaysOnly,
          )
        : await native().installAccount(
            null,
            input.name,
            input.about,
            general,
            inbox,
            discovery,
            selectedRelaysOnly,
          );
    return accountKey.parse(key);
  },
  async open(
    key: string,
    { general, discovery }: Omit<MarmotRelays, "inbox">,
    mediaOrigin: string | null,
    chatRead: readonly string[] | null = null,
  ) {
    return readiness.parse(
      await native().openAccount(
        key,
        general,
        discovery,
        mediaOrigin,
        chatRead,
      ),
    );
  },
  async onboarding(
    key: string,
    command: OnboardingAction,
    onProgress?: (step: z.infer<typeof onboardingStep>) => void,
  ) {
    const displayed = "displayed" in command ? command.displayed : undefined;
    const observe =
      onProgress &&
      ["run", "approve", "retry", "acknowledge", "skip"].includes(
        command.action,
      );
    const id = observe ? randomUUID() : null;
    const bridge = native();
    const listener =
      id && onProgress
        ? bridge.addListener("onboardingProgress", (event) => {
            if (event.id !== id) return;
            const step = onboardingStep.safeParse(event.step);
            if (step.success) onProgress(step.data);
          })
        : undefined;
    try {
      const result = await bridge.accountOnboarding(
        key,
        command.action,
        "step" in command ? command.step : null,
        displayed?.revision ?? null,
        displayed?.epoch ?? null,
        id,
      );
      return onboardingSnapshot.nullish().parse(result) ?? null;
    } finally {
      listener?.remove();
    }
  },
  async selectSigner(key: string) {
    return z
      .object({ name: z.string().nullish(), about: z.string().nullish() })
      .parse(await native().selectSigner(key));
  },
  releaseSigner: (key: string) => native().releaseSignerAccount(key),
  networkReady: (key: string) => native().accountNetworkReady(key),
  remove: (key: string) => native().removeAccount(key),
  retrySocialCleanup: (key: string) => native().retrySocialCleanup(key),
  signIn: (key: string) => native().signInAccount(key),
  async signOut(key: string, deleteKeyPackages = false) {
    return signOutOutcome.parse(
      await native().signOutAccount(key, deleteKeyPackages),
    );
  },
  async signOutAndWipe(key: string) {
    return wipeOutcome.parse(await native().signOutAndWipeAccount(key));
  },
  resumeSetup: () => native().resumeAccountSetup(),
  shutdown: () => native().shutdownRuntime(),
  export: (key: string, password: string | null) =>
    native().exportIdentity(key, password),
  sign: (key: string, event: string) => native().signNostrEvent(key, event),
  cipher: (
    key: string,
    peer: string,
    value: string,
    nip44: boolean,
    encrypt: boolean,
  ) => native().nostrCipher(key, peer, value, nip44, encrypt),
};

async function openWindow<S extends Revision, Direction extends string>(
  open: (bridge: Bridge, id: string) => Promise<unknown>,
  schema: z.ZodType<S>,
  applyRows?: (current: S, delta: WindowDelta) => S,
  profileConversationOpen = false,
  signal?: AbortSignal,
  openControl?: {
    begin: (bridge: Bridge, id: string) => Promise<void>;
    cancel: (bridge: Bridge, id: string) => Promise<void>;
    finish: (bridge: Bridge, id: string) => Promise<void>;
  },
): Promise<MarmotWindow<S, Direction>> {
  if (signal?.aborted) throw new Error("WindowClosed");
  const bridge = native();
  const id = randomUUID();
  const listeners = new Set<() => void>();
  let state: WindowState<S> = { status: "closed", code: "WindowClosed" };
  let closing: Promise<void> | undefined;
  let wantedSequence = 0n;
  let resyncing = false;
  let openReserved = false;
  let cancelOpening: Promise<void> | undefined;
  let removeOpenAbort: (() => void) | undefined;
  const cancelPendingOpen = () => {
    if (!openReserved || !openControl) return Promise.resolve();
    cancelOpening ??= openControl.cancel(bridge, id);
    return cancelOpening;
  };
  const changed = bridge.addListener("windowChanged", (event) => {
    if (event.id !== id) return;
    try {
      if (event.delta !== undefined) applyDelta(event.delta);
      else install(schema.parse(event.snapshot));
    } catch {
      terminate("InvalidWindowProjection");
    }
  });
  const closed = bridge.addListener("windowClosed", (event) => {
    if (event.id === id) terminate(event.code);
  });

  function emit() {
    for (const listener of listeners) listener();
  }
  function install(next: S) {
    if (state.status !== "ready") return;
    const current = state.snapshot;
    if (next.generation !== current.generation) {
      terminate("WindowGenerationChanged");
      return;
    }
    if (BigInt(next.sequence) <= BigInt(current.sequence)) return;
    state = { status: "ready", snapshot: next };
    emit();
  }
  function applyDelta(value: unknown) {
    if (state.status !== "ready") return;
    const delta = windowDelta.parse(value);
    const current = state.snapshot;
    if (delta.metadata.generation !== current.generation) {
      terminate("WindowGenerationChanged");
      return;
    }
    if (BigInt(delta.metadata.sequence) <= BigInt(current.sequence)) return;
    if (delta.base !== current.sequence) {
      const sequence = BigInt(delta.metadata.sequence);
      if (sequence > wantedSequence) wantedSequence = sequence;
      refresh();
      return;
    }
    if (!applyRows) throw new Error("InvalidWindowProjection");
    install(applyRows(current, delta));
  }
  function refresh() {
    if (resyncing || state.status !== "ready") return;
    resyncing = true;
    void bridge
      .windowSnapshot(id)
      .then((next) => {
        install(schema.parse(next));
        if (
          state.status === "ready" &&
          BigInt(state.snapshot.sequence) < wantedSequence
        )
          terminate("WindowGenerationChanged");
      })
      .catch(() => terminate("WindowClosed"))
      .finally(() => {
        resyncing = false;
      });
  }
  function close() {
    changed.remove();
    closed.remove();
    closing ??= bridge.closeWindow(id);
    return closing;
  }
  function terminate(code: string) {
    if (state.status === "closed") return;
    state = { status: "closed", code };
    void close().catch(() => undefined);
    emit();
  }
  async function command(
    run: (id: string, generation: string, sequence: string) => Promise<unknown>,
  ) {
    if (state.status !== "ready") return;
    const { generation, sequence } = state.snapshot;
    install(schema.parse(await run(id, generation, sequence)));
  }
  const openStarted = profileConversationOpen ? performance.now() : 0;
  try {
    if (openControl) {
      await openControl.begin(bridge, id);
      openReserved = true;
      if (signal) {
        const abort = () => {
          void cancelPendingOpen().catch(() => undefined);
        };
        signal.addEventListener("abort", abort, { once: true });
        removeOpenAbort = () => signal.removeEventListener("abort", abort);
        if (signal.aborted) {
          await cancelPendingOpen();
          throw new Error("WindowClosed");
        }
      }
    }
    const raw = await open(bridge, id);
    if (signal?.aborted) throw new Error("WindowClosed");
    const nativeCompleted = profileConversationOpen ? performance.now() : 0;
    const decodeStarted = profileConversationOpen ? performance.now() : 0;
    const snapshot = schema.parse(raw);
    const decoded = profileConversationOpen ? performance.now() : 0;
    state = { status: "ready", snapshot };
    await bridge.observeWindow(id);
    if (signal?.aborted) throw new Error("WindowClosed");
    if (profileConversationOpen && __DEV__)
      console.info("[marmot window timing]", {
        phase: "open",
        nativeMs: Math.round(nativeCompleted - openStarted),
        decodeMs: Math.round(decoded - decodeStarted),
        observeMs: Math.round(performance.now() - decoded),
        ok: true,
      });
  } catch (error) {
    if (profileConversationOpen && __DEV__)
      console.info("[marmot window timing]", {
        phase: "open",
        elapsedMs: Math.round(performance.now() - openStarted),
        ok: false,
      });
    await close().catch(() => undefined);
    throw error;
  } finally {
    removeOpenAbort?.();
    if (openReserved && openControl) {
      await cancelOpening?.catch(() => undefined);
      await openControl.finish(bridge, id).catch(() => undefined);
    }
  }
  return {
    getState: () => state,
    refresh,
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    page: (direction) =>
      command((...revision) => bridge.pageWindow(...revision, direction)),
    anchor: (target) =>
      command((...revision) => bridge.anchorWindow(...revision, target)),
    jump: (target) =>
      command((...revision) => bridge.jumpToMessage(...revision, target)),
    close() {
      terminate("WindowClosed");
      return close();
    },
  };
}

const avatarRead = z.object({
  reference: z.string(),
  revision: windowRevision.shape.sequence,
  availability: avatarAsset.shape.availability,
  deferred: z.boolean(),
  uri: z.string().startsWith("data:image/").nullish(),
});
async function observeUpload<T>(
  token: string,
  signal: AbortSignal,
  upload: (bridge: ReturnType<typeof native>) => Promise<T>,
  progress?: (fraction: number) => void,
) {
  signal.throwIfAborted();
  const bridge = native();
  const cancel = () => void bridge.cancelUpload(token).catch(() => undefined);
  const listener = bridge.addListener("attachmentProgress", (event) => {
    if (event.transfer !== token) return;
    if (signal.aborted) cancel();
    else if (event.total && progress)
      progress(Math.min(0.99, event.received / event.total));
  });
  signal.addEventListener("abort", cancel, { once: true });
  try {
    return await upload(bridge);
  } finally {
    signal.removeEventListener("abort", cancel);
    listener.remove();
  }
}

export function accountBackups(owner: string) {
  const cancel = () => native().backupAction(owner, "cancel", []);
  return {
    read: async () => backupState.parse(await native().backupState(owner)),
    observe: (
      receive: (state: MarmotBackupState) => void,
      ended: (error: unknown) => void,
    ) => observeAccount("backupRestore", owner, backupState, receive, ended),
    async begin() {
      const result = recoveryWords.safeParse(await native().beginBackup(owner));
      if (result.success) return result.data;
      await cancel();
      throw new Error("InvalidRecoveryWords");
    },
    cancel,
    confirm: (first: string, second: string) =>
      native().backupAction(owner, "confirm", [first, second]),
    disable: () => native().backupAction(owner, "disable", []),
    restore: (words: string) =>
      native().backupAction(owner, "restore", [words]),
    cancelRestore: (operation: string) =>
      native().backupAction(owner, "cancelRestore", [operation]),
    conditions: (wifi: boolean, charging: boolean) =>
      native().backupConditions(owner, wifi, charging),
    runDue: () => native().backupNow(owner),
  };
}

export type MarmotChats = ReturnType<typeof accountChats>;

export function accountChats(
  owner: string,
  ids: ConversationIds,
  retentionChanged: () => void,
) {
  const logicalRow = chatRow.transform((row) => ({
    ...row,
    id: ids.stable(row.id),
  }));
  const logicalList = chatListSnapshot.extend({
    rows: logicalRow.array().max(200),
  });

  const openChatList = (
    view: MarmotChatView,
    options?: { invitations?: boolean; search?: string },
  ) =>
    openWindow<MarmotChatList, "forward" | "backward">(
      (bridge, id) =>
        bridge.openChatList(
          owner,
          id,
          view,
          options?.invitations ?? false,
          options?.search?.trim().slice(0, 128) || null,
        ),
      logicalList,
      (current, delta) => {
        if (delta.field !== "rows") throw new Error("InvalidWindowProjection");
        return {
          ...chatListMetadata.parse(delta.metadata),
          rows: mergeRows(
            current.rows,
            { ...delta, order: delta.order.map(ids.stable) },
            logicalRow,
          ),
        };
      },
    );
  return {
    conversationKey: ids.stable,
    currentGroup: ids.current,
    conversationSuccessors: () => native().conversationSuccessors(owner),
    closeAccount: (pauseMessaging = false) =>
      native().closeAccount(owner, pauseMessaging),
    catchUp: () => native().catchUp(owner),
    nextRetentionSweepDue: async (nowMs: number) =>
      retentionDue.parse(await native().nextRetentionSweepDue(owner, nowMs))
        .dueAtMs,
    sweepExpiredRetention: (nowMs: number) =>
      native().sweepExpiredRetention(owner, nowMs),
    notifyConnectivityRestored: () =>
      native().notifyConnectivityRestored(owner),
    openChatList,
    openInbox: () => openChatList("chats"),
    openArchive: () => openChatList("archived"),
    openInvitations: () => openChatList("chats", { invitations: true }),
    openAttention: () =>
      openWindow<z.infer<typeof attentionSnapshot>, never>(
        (bridge, id) => bridge.openAttention(owner, id),
        attentionSnapshot,
      ),
    openGroupRoster: (group: string) =>
      openWindow<z.infer<typeof groupRosterSnapshot>, never>(
        (bridge, id) => bridge.openGroupState(owner, id, group, true),
        groupRosterSnapshot,
      ),
    openGroupState: (group: string) =>
      openWindow<z.infer<typeof groupStateSnapshot>, never>(
        (bridge, id) => bridge.openGroupState(owner, id, group, false),
        groupStateSnapshot,
      ),
    openGroupCall: (group: string) =>
      openWindow<z.infer<typeof groupCallSnapshot>, never>(
        (bridge, id) => bridge.openGroupCall(owner, id, ids.current(group)),
        groupCallSnapshot,
      ),
    openConversation: (
      group: string,
      options: {
        target?: string;
        speculative?: boolean;
        signal?: AbortSignal;
      } = {},
    ) =>
      openWindow<MarmotConversation, "older" | "newer" | "latest">(
        (bridge, id) =>
          bridge.openConversation(
            owner,
            id,
            group,
            options.target ?? null,
            options.speculative ?? false,
          ),
        conversationSnapshot,
        (current, delta) => {
          if (delta.field !== "messages")
            throw new Error("InvalidWindowProjection");
          const metadata = conversationMetadata.parse(delta.metadata);
          const identities = current.identities;
          if (
            metadata.identities.length === identities.length &&
            metadata.identities.every((value, index) => {
              const prior = identities[index];
              return (
                prior &&
                prior.id === value.id &&
                prior.name === value.name &&
                prior.avatarAsset?.target === value.avatarAsset?.target &&
                prior.avatarAsset?.reference === value.avatarAsset?.reference &&
                prior.avatarAsset?.revision === value.avatarAsset?.revision &&
                prior.avatarAsset?.availability ===
                  value.avatarAsset?.availability
              );
            })
          )
            metadata.identities = identities;
          return {
            ...metadata,
            messages: mergeRows(current.messages, delta, message),
          };
        },
        true,
        options.signal,
        {
          begin: (bridge, id) =>
            bridge.beginConversationOpen?.(owner, id) ?? Promise.resolve(),
          cancel: (bridge, id) =>
            bridge.cancelConversationOpen?.(id) ?? Promise.resolve(),
          finish: (bridge, id) =>
            bridge.finishConversationOpen?.(id) ?? Promise.resolve(),
        },
      ),
    async searchConversation(
      group: string,
      text: string,
      before?: { at: number; id: string },
    ) {
      return searchPage.parse(
        await native().searchConversation(
          owner,
          group,
          text,
          before?.at ?? null,
          before?.id ?? null,
        ),
      );
    },
    async editHistory(
      group: string,
      message: string,
      before?: { at: number; id: string },
    ) {
      return editHistory.parse(
        await native().editHistory(
          owner,
          group,
          message,
          before?.at ?? null,
          before?.id ?? null,
        ),
      );
    },
    saveDraft: (group: string, text: string, reply: string | null) =>
      native().saveDraft(owner, group, text, reply),
    announceGroupCall: (group: string, body: string) =>
      native().announceGroupCall(owner, ids.current(group), body),
    editMessage: (group: string, id: string, content: string) =>
      native().editMessage(owner, group, id, content),
    editLocalMessageWithClientToken: (
      group: string,
      originalToken: string,
      content: string,
      editToken = randomUUID(),
    ) =>
      native().editLocalMessageWithClientToken(
        owner,
        group,
        originalToken,
        content,
        editToken,
      ),
    async discardFailedSend(group: string, id: string) {
      return z
        .enum(["discarded", "still_sending", "not_failed_send"])
        .parse(await native().discardFailedSend(owner, group, id));
    },
    deleteMessage: (group: string, id: string) =>
      native().deleteMessage(owner, group, id),
    reportMessage: (group: string, id: string, reason: "spam" | "other") =>
      native().reportMessage(owner, group, id, reason === "spam"),
    reactToMessage: (
      group: string,
      id: string,
      emoji: string,
      remove: boolean,
    ) => native().reactToMessage(owner, group, id, emoji, remove),
    markRead: (group: string, id: string) =>
      native().markRead(owner, group, id).then(retentionChanged),
    setArchived: (group: string, archived: boolean) =>
      native().setArchived(owner, group, archived),
    setPinned: (groups: string[], pinned: boolean) =>
      native().setPinned(owner, groups.map(ids.current), pinned),
    reorderPinnedChats: (visibleOrder: string[]) =>
      native().reorderPinnedChats(owner, visibleOrder.map(ids.current)),
    setChatMuted: (group: string, until: number | null) =>
      native().setChatMuted(owner, group, until),
    clearChatMuted: (group: string) => native().clearChatMuted(owner, group),
    setChatNotificationMode: (group: string, mode: "all" | "mentions") =>
      native().setChatNotificationMode(owner, group, mode),
    async pendingExternalTreeInvites() {
      return externalTreeInvite
        .array()
        .parse(await native().pendingExternalTreeInvites(owner));
    },
    async acceptExternalTreeInvite(deliveryId: string) {
      return z
        .discriminatedUnion("kind", [
          z.object({ kind: z.literal("joined"), groupId: z.string() }),
          z.object({
            kind: z.literal("rejoinOfferCreated"),
            groupId: z.string(),
          }),
          z.object({ kind: z.literal("alreadyProcessed") }),
        ])
        .parse(await native().acceptExternalTreeInvite(owner, deliveryId));
    },
    declineExternalTreeInvite: (deliveryId: string) =>
      native().declineExternalTreeInvite(owner, deliveryId),
    retryConversation: (group: string) =>
      native().retryConversation(owner, group),
    vote: (group: string, id: string, choice: string[]) =>
      native().vote(owner, group, id, choice),

    async existingDirectConversation(peer: string) {
      const id = await native().existingDirectConversation(owner, peer);
      return id === null ? null : ids.stable(id);
    },
    startDirect: async (peer: string) =>
      ids.stable(await native().startDirect(owner, peer)),
    prewarmInvitees: (members: string[]) =>
      native().prewarmInvitees(owner, members),
    async createGroup(
      name: string,
      description: string | null,
      members: string[],
      image: string | null,
      admins: string[],
    ) {
      return groupCreation.parse(
        await native().createGroup(
          owner,
          name,
          description,
          members,
          image,
          admins,
        ),
      );
    },
    respondToInvitation: (group: string, accept: boolean) =>
      native().respondToInvitation(owner, group, accept),
    dismissReinitSuccessorNotice: (group: string) =>
      native().dismissReinitSuccessorNotice(owner, group),
    async groupAccess(group: string, includeMembers = false) {
      return groupAccess.parse(
        await native().groupAccess(owner, group, includeMembers),
      );
    },
    async groupInvitation(group: string, preview = false) {
      return groupInvitation.parse(
        await native().groupInvitation(owner, group, preview),
      );
    },
    async groupDiagnostics(group: string) {
      return groupDiagnostics.parse(
        await native().groupDiagnostics(owner, group),
      );
    },
    async groupMemberIds(groups: string[]) {
      const members = z
        .record(z.string(), z.array(z.string()))
        .parse(await native().groupMemberIds(owner, groups.map(ids.current)));
      return Object.fromEntries(
        Object.entries(members).map(([id, keys]) => [ids.stable(id), keys]),
      );
    },
    viewGroupImage: (group: string, hash: string) =>
      native().viewGroupImage(owner, group, hash),
    async updateGroupImage(group: string, path: string | null) {
      return groupDisposition.parse(
        await native().updateGroupImage(owner, group, path),
      );
    },
    async updateGroupMedia(group: string, origins: string[]) {
      return groupDisposition.parse(
        await native().updateGroupMedia(owner, group, origins),
      );
    },
    async updateGroup(
      group: string,
      name: string | null,
      description: string | null,
    ) {
      return groupDisposition.parse(
        await native().updateGroup(owner, group, name, description),
      );
    },
    respondToRejoin: (welcome: string, token: string | null) =>
      native().respondToRejoin(owner, welcome, token),
    async invitationReport(group: string) {
      return invitationReport.parse(
        await native().invitationReport(owner, group),
      );
    },
    dismissExpiredInvitation: (id: string) =>
      native().dismissExpiredInvitation(owner, id),
    async inviteMembers(group: string, members: string[], admins: string[]) {
      return groupInviteResult.parse(
        await native().inviteMembers(owner, group, members, admins),
      );
    },
    async changeMember(group: string, member: string, action: MemberAction) {
      return groupDisposition.parse(
        await native().changeMember(owner, group, member, action),
      );
    },
    async changeMembership(group: string, action: MembershipAction) {
      return groupDisposition
        .nullish()
        .parse(await native().changeMembership(owner, group, action));
    },
  };
}

export type MarmotMedia = ReturnType<typeof accountMedia>;
export function accountMedia(owner: string, ids: ConversationIds) {
  return {
    async sharedMediaPage(
      query: SharedMediaQuery,
      cursor?: string,
      baseline?: string,
    ) {
      const result = sharedMediaPage.parse(
        await native().sharedMediaPage(
          owner,
          query.group ?? null,
          query.sender ?? null,
          query.after ?? null,
          query.before ?? null,
          query.caption ?? null,
          cursor ?? null,
          baseline ?? null,
        ),
      );
      for (const row of result.rows) row.group = ids.stable(row.group);
      return result;
    },
    async sharedMediaChanges(baseline: string) {
      return z
        .enum(["unchanged", "additions", "restart"])
        .parse(await native().sharedMediaChanges(owner, baseline));
    },
    releaseSharedMediaHandle: (handle: string) =>
      native().sharedMediaRelease(handle),
    subscribeSharedMediaWakeup: (receive: () => void) => {
      const listener = native().addListener("windowChanged", receive);
      return () => listener.remove();
    },
    async requestAvatarAssets(targets: string[]) {
      return avatarAsset
        .array()
        .parse(await native().requestAvatarAssets(owner, targets));
    },
    async readAvatarAssets(references: string[]) {
      return avatarRead
        .array()
        .parse(await native().readAvatarAssets(owner, references));
    },
    clearAvatarCache: () => native().clearMarmotAvatarCache(owner),
    releaseAttachmentHistoryCursor: (token: string) =>
      native().releaseAttachmentHistoryCursor(token),
    async downloadAttachment(
      group: string,
      id: string,
      source: string,
      index: number,
      onProgress: (
        received: number,
        total: number | undefined,
        state: string,
      ) => void,
      signal: AbortSignal,
    ) {
      if (signal.aborted) return "cancelled";
      const bridge = native();
      const transfer = randomUUID();
      bridge.registerAttachmentTransfer(transfer);
      let cancellation: Promise<void> | undefined;
      const cancel = () => {
        cancellation = bridge.interruptAttachmentTransfer(transfer);
        void cancellation.catch(() => undefined);
      };
      const listener = bridge.addListener("attachmentProgress", (event) => {
        if (event.transfer === transfer && !signal.aborted)
          onProgress(event.received, event.total ?? undefined, event.state);
      });
      signal.addEventListener("abort", cancel, { once: true });
      try {
        return await bridge.downloadAttachment(
          owner,
          group,
          id,
          source,
          index,
          transfer,
        );
      } finally {
        signal.removeEventListener("abort", cancel);
        listener.remove();
        await cancellation;
      }
    },
    attachmentTransferState: async (
      group: string,
      id: string,
      source: string,
      index: number,
    ) =>
      (await native().attachmentTransferState(
        owner,
        group,
        id,
        source,
        index,
      )) ?? "unavailable",
    controlAttachment: (
      group: string,
      id: string,
      source: string,
      index: number,
      action: "cancel" | "remove",
    ) => native().controlAttachment(owner, group, id, source, index, action),
    async openAttachment(
      group: string,
      id: string,
      source: string,
      index: number,
    ) {
      return handoff
        .nullish()
        .parse(await native().openAttachment(owner, group, id, source, index));
    },
    releaseAttachment: (lease: string) =>
      native().releaseAttachment(owner, lease),
    storageUsage: () => native().storageUsage(owner),
    clearDownloads: () => native().clearDownloads(owner),
    retainedAttachment: async (
      group: string,
      id: string,
      source: string,
      index: number,
    ) =>
      retainedAttachment
        .nullable()
        .parse(
          await native().retainedAttachment(owner, group, id, source, index),
        ),
    recentVoiceNotes: async (
      since: number,
      onlyOutgoing: boolean,
      cursor: string | null,
    ) => {
      const result = voiceNotePage.parse(
        await native().recentVoiceNotes(owner, since, onlyOutgoing, cursor),
      );
      for (const row of result.rows) row.target[0] = ids.stable(row.target[0]);
      return result;
    },
  };
}

export type MarmotOutbox = ReturnType<typeof accountOutbox>;

export function accountOutbox(account: string) {
  return {
    account,
    async status({ group, token }: Pick<OutgoingRecord, "group" | "token">) {
      return nativeSendStatus.parse(
        await native().queuedSendStatus(account, group, token),
      );
    },
    submit(
      group: string,
      token: string,
      request: Exclude<OutgoingRecord["request"], { kind: "media" }>,
    ) {
      const reply = outgoingReplyId(request.reply);
      switch (request.kind) {
        case "contact":
          return native().sendQueuedText(
            account,
            group,
            contactText(request.publicKey),
            token,
            reply,
            [...submissionTags(token), ["boop-contact", "1"]],
          );
        case "text":
          return native().sendQueuedText(
            account,
            group,
            request.text,
            token,
            reply,
            submissionTags(token),
          );
        case "poll":
          return native().sendQueuedPoll(
            account,
            group,
            request.question,
            request.options,
            request.multiple,
            request.expiresAt,
            token,
            submissionTags(token, reply),
          );
        case "location":
        case "later":
          if (!request.body) throw new Error("Missing application event");
          return native().sendQueuedSpecial(
            account,
            group,
            request.kind === "later" ? timeLockKind : locationKind,
            request.body,
            submissionTags(token, reply),
            request.recipients,
            token,
          );
      }
    },
    async stageOutgoingFile(
      path: string,
      destination: string,
      key: string,
      signal: AbortSignal,
    ) {
      const transfer = randomUUID();
      const size = await observeUpload(transfer, signal, (bridge) =>
        bridge.stageOutgoingFile(account, path, destination, key, transfer),
      );
      signal.throwIfAborted();
      return size;
    },
    async sendQueuedMedia(
      group: string,
      files: Record<string, string>[],
      caption: string | null,
      token: string,
      servers: string[],
      mirror: boolean,
      reply: string | null,
      progress: (fraction: number) => void,
      signal: AbortSignal,
    ) {
      return observeUpload(
        token,
        signal,
        (bridge) =>
          bridge.sendQueuedMedia(
            account,
            group,
            files,
            caption,
            token,
            servers,
            mirror,
            submissionTags(token, reply),
          ),
        progress,
      );
    },
  };
}

export const marmot = {
  observeMemoryPressure: (receive: () => void) =>
    native().addListener("memoryPressure", receive),
  audioMetadata: async (path: string) =>
    z
      .object({
        title: z.string().optional(),
        artist: z.string().optional(),
        album: z.string().optional(),
        duration: z.number().positive().optional(),
        artworkUrl: z.string().optional(),
      })
      .parse(await native().audioMetadata(path)),
  inspectMediaFile: async (path: string, image: boolean, poster: boolean) =>
    z
      .object({
        path: z.string().nullish(),
        duration: z.number().positive().nullish(),
        dimensions: z.string().nullish(),
      })
      .parse(await native().inspectMediaFile(path, image, poster)),
  handoffAttachment: (lease: string, share: boolean, excludeBoop: boolean) =>
    native().handoffAttachment(lease, share, excludeBoop),
};

export type SignInResponse = "notNow" | "reject" | "dismiss";

const deviceEventKind = z.enum([
  "linkedDevicesChanged",
  "deviceLinkChanged",
  "deviceLinkActivityChanged",
  "peerPqKeyAlertsChanged",
  "unrecognizedSignInsChanged",
  "compromiseWarningChanged",
  "chatHistoryImportsChanged",
  "keyPackageRefreshOverdueChanged",
  "recoveryStatusChanged",
  "deviceUnlinked",
  "ended",
]);
export type DeviceEventKind = z.infer<typeof deviceEventKind>;

const deviceEvent = z.object({
  account: accountKey,
  subscriptionId: z.string(),
  kind: deviceEventKind,
});

const accountChange = z.discriminatedUnion("kind", [
  z.object({ account: accountKey, kind: z.literal("retentionChanged") }),
  z.object({
    account: accountKey,
    kind: z.literal("conversationGroupsChanged"),
  }),
  z.object({
    account: accountKey,
    kind: z.literal("chatHistoryImportsChanged"),
  }),
  z.object({ account: accountKey, kind: z.literal("relayHealthChanged") }),
  z.object({
    account: accountKey,
    kind: z.literal("inviteDeliveryChanged"),
    group: z.string(),
  }),
  z.object({
    account: accountKey,
    kind: z.literal("pendingExternalTreeInvitesChanged"),
  }),
]);

export function observeAccountChanges(
  account: string,
  receive: (change: z.infer<typeof accountChange>) => void,
) {
  const listener = native().addListener("accountEvent", (raw) => {
    const event = accountChange.safeParse(raw);
    if (event.success && event.data.account === account) receive(event.data);
  });
  return () => listener.remove();
}

export const marmotDevices = {
  accountIsUnlinked: (account: string) => native().accountIsUnlinked(account),
  dismissHistoryNotice: (account: string, id: string) =>
    native().dismissHistoryNotice(account, id),
  async accountRecoveryStatus(account: string) {
    return accountRecoveryStatusSchema.parse(
      await native().accountRecoveryStatus(account),
    );
  },
  observe(account: string, receive: (kind: DeviceEventKind) => void) {
    const bridge = native();
    const subscriptionId = randomUUID();
    let closed = false;
    const listener = bridge.addListener("accountEvent", (raw) => {
      const event = deviceEvent.safeParse(raw);
      if (
        !closed &&
        event.success &&
        event.data.subscriptionId === subscriptionId &&
        event.data.account === account
      )
        receive(event.data.kind);
    });
    const ready = bridge.startAccountEvents(subscriptionId, account);
    return {
      ready,
      close() {
        if (closed) return;
        closed = true;
        listener.remove();
        // Startup can be crossing the bridge when the owner retires.
        void bridge.stopAccountEvents(subscriptionId).catch(() => undefined);
        void ready
          .then(
            () => bridge.stopAccountEvents(subscriptionId),
            () => undefined,
          )
          .catch(() => undefined);
      },
    };
  },
  async linkedDevices(account: string) {
    return linkedDeviceSchema
      .array()
      .parse(await native().linkedDevices(account));
  },
  async deviceLinkSnapshot(account: string) {
    return deviceLinkSnapshotSchema.parse(
      await native().deviceLinkSnapshot(account),
    );
  },
  async deviceLinkActivity(account: string) {
    const value = await native().deviceLinkActivity(account);
    return value === null
      ? null
      : deviceLinkActivitySchema.array().parse(value);
  },
  async deviceSecurityStatus(account: string) {
    return deviceSecurityStatusSchema.parse(
      await native().deviceSecurityStatus(account),
    );
  },
  async peerPqKeyAlerts(account: string) {
    return peerPqKeyAlertSchema
      .array()
      .parse(await native().peerPqKeyAlerts(account));
  },
  confirmPeerPqKey: (account: string, peer: string, observedHash: string) =>
    native().confirmPeerPqKey(account, peer, observedHash),
  dismissPeerPqKeyAlert: (
    account: string,
    peer: string,
    observedHash: string | null,
  ) => native().dismissPeerPqKeyAlert(account, peer, observedHash),
  async startDeviceLink(account: string) {
    return deviceLinkSnapshotSchema.parse(
      await native().startDeviceLink(account),
    );
  },
  async cancelDeviceLink(account: string) {
    return deviceLinkSnapshotSchema.parse(
      await native().cancelDeviceLink(account),
    );
  },
  async confirmDeviceLinkMatch(account: string, code: string[]) {
    return deviceLinkSnapshotSchema.parse(
      await native().confirmDeviceLinkMatch(account, code),
    );
  },
  async reportDeviceLinkMismatch(account: string, code: string[]) {
    return deviceLinkSnapshotSchema.parse(
      await native().reportDeviceLinkMismatch(account, code),
    );
  },
  async linkDevice(
    account: string,
    prompt: string,
    code: string[],
    label: string,
    allChats: boolean,
    history: boolean,
  ) {
    return deviceLinkSnapshotSchema.parse(
      await native().linkDevice(
        account,
        prompt,
        code,
        label,
        allChats,
        history,
      ),
    );
  },
  async declineDeviceLink(account: string, prompt: string) {
    return deviceLinkSnapshotSchema.parse(
      await native().declineDeviceLink(account, prompt),
    );
  },
  async reportDeviceLinkPromptMismatch(
    account: string,
    prompt: string,
    code: string[],
  ) {
    return deviceLinkSnapshotSchema.parse(
      await native().reportDeviceLinkPromptMismatch(account, prompt, code),
    );
  },
  renameLinkedDevice: (account: string, slot: DeviceSlot, label: string) =>
    native().renameLinkedDevice(account, slot, label),
  updateLinkedDeviceSettings: (
    account: string,
    slot: DeviceSlot,
    allChats: boolean | null,
    history: boolean | null,
    keep: boolean | null,
  ) =>
    native().updateLinkedDeviceSettings(account, slot, allChats, history, keep),
  removeLinkedDevice: (account: string, slot: DeviceSlot) =>
    native().removeLinkedDevice(account, slot),
  async unrecognizedSignIns(account: string) {
    return unrecognizedSignInSchema
      .array()
      .parse(await native().unrecognizedSignIns(account));
  },
  async checkSignIns(account: string) {
    return unrecognizedSignInSchema
      .array()
      .parse(await native().checkSignIns(account));
  },
  answerSignIn: (account: string, slot: DeviceSlot, response: SignInResponse) =>
    native().answerSignIn(account, slot, response),
  async compromiseWarning(account: string) {
    return compromiseWarningSchema
      .array()
      .parse(await native().compromiseWarning(account));
  },
  dismissCompromiseWarning: (account: string) =>
    native().dismissCompromiseWarning(account),
  startFresh: (account: string) => native().startFresh(account),
  async startedFresh(account: string) {
    return z.boolean().parse(await native().startedFresh(account));
  },
  async chatHistoryImports(account: string) {
    return chatHistoryImportSchema
      .array()
      .parse(await native().chatHistoryImports(account));
  },
  async keyPackageRefreshOverdue(account: string) {
    return z.boolean().parse(await native().keyPackageRefreshOverdue(account));
  },
  async removedDeviceLeftoverChats(account: string) {
    return z
      .number()
      .int()
      .nonnegative()
      .parse(await native().removedDeviceLeftoverChats(account));
  },
  async chatsClosedToLinkedDevices(account: string) {
    return closedChatSchema
      .array()
      .parse(await native().chatsClosedToLinkedDevices(account));
  },
  async resetDeviceGroupForRepair(account: string) {
    return deviceLinkSnapshotSchema.parse(
      await native().resetDeviceGroupForRepair(account),
    );
  },
  rotateKeyPackage: (account: string) => native().rotateKeyPackage(account),
  async dismissDeviceGroupMoveSibling(
    account: string,
    move: string,
    slot: DeviceSlot,
  ) {
    return deviceLinkSnapshotSchema.parse(
      await native().dismissDeviceGroupMoveSibling(account, move, slot),
    );
  },
  async accountDevicesActivation(account: string, group: string) {
    return accountDevicesReadinessSchema.parse(
      await native().accountDevicesActivation(account, group),
    );
  },
  enableAccountDevices: (account: string, group: string) =>
    native().enableAccountDevices(account, group),
};
