import { createBlockedUsers } from "@/core/marmot/blocked-users";
import { createAudioController } from "@/core/audio/controller";
import { createNativePlayback, setupPlayback } from "@/core/audio/engine";
import { createAudioSources } from "@/core/audio/sources";
import { speeds, voiceOrigin } from "@/core/audio/types";
import { audioPersistence } from "@/db/audio";
import { captionPersistence, videoPersistence } from "@/db/video";
import { createMediaSources } from "@/core/media/sources";
import { createFileRegistry } from "@/core/media/file-registry";
import type { MediaSource } from "@/core/media/source";
import type { AcquireOptions } from "@/core/media/sources";
import type { MarmotDownload } from "@/core/downloads/types";
import { createPlaybackOwnership } from "@/core/media/playback-ownership";
import {
  localMediaUri,
  openLocalAttachment,
  shareLocalAttachment,
} from "@/core/media/open-local-attachment";
import { createVideoController } from "@/core/video/controller";
import { createVideoEngine } from "@/core/video/engine";
import { videoImportDirectory } from "@/core/video/import-cache";
import { pipModes, seekIntervals, type VideoSource } from "@/core/video/types";
import { saveToLibraryAsync } from "expo-media-library/legacy";
import {
  addBatteryStateListener,
  addLowPowerModeListener,
  BatteryState,
  getBatteryStateAsync,
  isLowPowerModeEnabledAsync,
} from "expo-battery";
import {
  addNetworkStateListener,
  getNetworkStateAsync,
  NetworkStateType,
} from "expo-network";
import { createDownloadManager } from "@/core/downloads/manager";
import { createBlossomDownloads } from "@/core/downloads/blossom-transfer";
import { marmotDownloads } from "@/core/downloads/marmot";
import { downloadTransports } from "@/core/downloads/transport";
import { accountPlugins } from "@/plugins/catalog";
import { pluginDelivery } from "@/core/plugins/delivery";
import {
  createPluginHost,
  type MatchedEmbed,
  type PluginHost,
} from "@/core/plugins/host";
import type { EmbedProps, MessageTarget } from "@/core/plugins/contracts";
import { pluginMessageText } from "@/core/plugins/message-content";
import { waitForMediaAuthority } from "@/core/media/authorization";
import { bytesToHex } from "@noble/hashes/utils.js";
import { sha256 } from "@noble/hashes/sha2.js";
import { downloadStore } from "@/db/downloads";
import { priority as speechPriority } from "@/core/speech/scheduler";
import { createMediaSdk } from "@/core/media";
import { createNativeLinkPreviews } from "@/core/messaging/native-link-previews";
import { File } from "expo-file-system";
import { getRandomValues, randomUUID } from "expo-crypto";
import { uploadAvatar } from "@/core/avatars/blossom";
import { createProfileEditor } from "@/core/avatars/editor";
import { createAvatars } from "@/core/avatars/service";
import { createProfileDirectory } from "@/core/profiles/directory";
import { getLocales } from "expo-localization";
import { addDatabaseChangeListener } from "expo-sqlite";
import { AppState, Platform } from "react-native";
import { createStore } from "zustand/vanilla";
import { createCallSignalingService } from "@/core/calling/signaling-service";
import type { CallSignal } from "@/core/calling/signals";
import { createNip05Lookup } from "@/core/nostr/nip05-lookup";
import { createBlossomServerList } from "@/core/media/server-list";
import {
  connectivityRestored,
  type NetworkRoute,
} from "@/core/nostr/connectivity";
import { createAccountRelays } from "@/core/nostr/account-relays";
import { createRelayService } from "@/core/nostr/relay-service";
import { createCallController } from "@/core/calling/controller";
import { attachGroupCallLifecycle } from "@/core/calling/group-call-lifecycle";
import { callTone } from "@/core/calling/native-audio";
import {
  attachSystemPresentation,
  openTelecomAudio,
} from "@/core/calling/system-calling";
import {
  initializeCallingRuntime,
  randomCallId,
  trysteroMedia,
} from "@/core/calling/trystero";
import {
  accountDownloadKey,
  accountOutgoingKey,
  accountTextKey,
  accountSigner,
  clearSelectedAccount,
  copyInstallationPreferences,
  removeBoopAccountData,
  removeAccountOutgoingFiles,
  selectedAccount,
  selectAccount,
} from "@/core/identity";
import { createChatPreferences } from "@/core/marmot/chat-preferences";
import {
  createFeaturePreferences,
  type FeatureId,
} from "@/core/features/preferences";
import {
  activateSocial,
  configureSocialRelays,
  retireSocial,
  setSocialAuthorization,
} from "@/core/social/native";
import {
  createSocialRuntime,
  socialRelayConfiguration,
} from "@/core/social/runtime";
import { socialAction } from "@/core/social/mutations";
import { createPostLikeQueue } from "@/core/social/post-likes";
import { createFollowQueue } from "@/core/social/follows";
import {
  createMarmotCatchUp,
  createMarmotSession,
} from "@/core/marmot/account-session";
import { createDeviceController } from "@/core/marmot/device-controller";
import { createMarmotRetention } from "@/core/marmot/retention";
import { createBackupConditions } from "@/core/marmot/backup-conditions";
import { createGroupAvatarAccess } from "@/core/marmot/group-avatars";
import { createMarmotViewport } from "@/core/marmot/viewport";
import {
  marmot,
  accountBackups,
  accountChats,
  accountMedia,
  accountOutbox,
  marmotAccounts,
  marmotBlocks,
  marmotDirectory,
  marmotDevices,
  marmotRelays,
  observeAccountChanges,
  type SignOutOutcome,
  type WipeOutcome,
} from "@/core/marmot/native";
import { toNpub } from "@/core/identity/keys";
import { messagingMetric } from "@/core/messaging/diagnostics";
import {
  createConversationIds,
  watchConversationIds,
} from "@/core/marmot/conversation-ids";
import { createConversationCache } from "@/core/marmot/conversations";
import { createOutgoingQueue } from "@/core/marmot/outgoing-queue";
import { outgoingReplyId } from "@/core/marmot/outgoing-types";
import {
  processOutgoingMedia,
  stageOutgoingMedia,
  removeOutgoingMedia,
  sweepOutgoingMedia,
} from "@/core/marmot/outgoing-media";
import { encryptTimeLock } from "@/core/messaging/special-messages/timelock";
import {
  outgoingMessageStore,
  purgeOutgoingMessages,
} from "@/db/outgoing-messages";
import { createGroupCallWindows } from "@/core/marmot/group-call-windows";
import {
  callHandoffPreference,
  callInboxDisabledPreference,
  discoveryPreference,
  featureRelaysPreference,
  initialAccountRelays,
  readDiscovery,
  readFeatureRelays,
  readCallHandoff,
  relayRoutes,
  sameRelays,
} from "@/core/nostr/config";
import { createPrivacy } from "@/core/privacy";
import { createAppLock } from "@/core/security/app-lock";
import { createStartup } from "./startup";
import { authenticateApp, protectAppWindow } from "@/core/security/native-auth";
import { loadTranslationEngine } from "@/core/translation/native";
import { createTranslationPreferences } from "@/core/translation/preferences";
import { createTranslationService } from "@/core/translation/service";
import { createVoiceTranscription, speechSource } from "@/core/speech/service";
import { accountDatabaseExists, openDatabase } from "@/db";
import {
  callById,
  contactByKey,
  preference,
  saveCallRecord,
  setPreference,
  updateContactPreferences,
} from "@/db/queries";
import { createDerivedTranslations } from "@/db/translations";
import { createContactDirectory } from "@/db/contact-directory";
import { createCallHistory } from "@/db/call-history";
import { createDerivedTextCache } from "@/db/derived-text";
import { i18n, preferredLanguage, resolveLanguage } from "@/i18n";
import { readLanguagePreference } from "@/i18n/preference";

type AccountLifecycleAction = "signOut" | "remove";
type AccountLifecycleState = {
  phase: "idle" | "running" | "report" | "failed";
  action: AccountLifecycleAction | null;
  outcome: SignOutOutcome | WipeOutcome | null;
  deleteKeyPackages: boolean | null;
  error:
    | "operation_failed"
    | "local_cleanup_failed"
    | "social_cleanup_failed"
    | null;
  localDataPurged: boolean;
};

async function start() {
  const started = performance.now();
  const installation = await openDatabase();
  let db = installation;
  try {
    const initialRelays = initialAccountRelays;
    const { account, accounts, previousAccount } = await selectedAccount(
      installation,
      initialRelays,
    );
    if (account?.unlinked) {
      if (accountDatabaseExists(account.key)) {
        const retiredDb = await openDatabase(account.key);
        try {
          purgeOutgoingMessages(retiredDb);
        } finally {
          retiredDb.$client.closeSync();
        }
      }
      await removeAccountOutgoingFiles(account.key);
    }
    const setup =
      account && !account.unlinked && account.readiness !== "recovery_required"
        ? await marmotAccounts.onboarding(account.key, { action: "read" })
        : null;
    const ready =
      account &&
      !account.signedOut &&
      !account.unlinked &&
      (account.readiness === "local_ready" ||
        account.readiness === "publishing" ||
        account.readiness === "network_ready") &&
      (!setup || setup.ready);
    const initialProfile = ready
      ? await marmotAccounts.selectSigner(account.key)
      : null;
    if (ready) {
      selectAccount(installation, account.key);
      db = await openDatabase(account.key);
      try {
        if (preference(db, "account.preferences.initialized") === null) {
          copyInstallationPreferences(installation, db);
          setPreference(db, "account.preferences.initialized", "1");
        }
      } finally {
        installation.$client.closeSync();
      }
    }
    const language = readLanguagePreference(db);
    await i18n.changeLanguage(
      preferredLanguage(
        language,
        language === "auto" ? getLocales()[0]?.languageCode : undefined,
      ),
    );
    const lock = createAppLock({
      read: (key) => preference(db, key),
      write: (key, value) => setPreference(db, key, value),
      startActive: AppState.currentState === "active",
      authenticate: authenticateApp,
      protect: protectAppWindow,
    });
    if (!ready || !initialProfile) {
      return {
        status: "welcome" as const,
        db,
        account,
        setup,
        previousAccount:
          previousAccount === account?.key ? undefined : previousAccount,
        relays: initialRelays,
        lock,
        theme: preference(db, "theme"),
        haptics: preference(db, "haptics") !== "off",
      };
    }
    const identity = { publicKey: account.key, npub: toNpub(account.key) };
    const retirement = new AbortController();
    const accountRetired = new AbortController();
    const accountLifecycle = createStore<AccountLifecycleState>(() => ({
      phase: "idle",
      action: null,
      outcome: null,
      deleteKeyPackages: null,
      error: null,
      localDataPurged: false,
    }));
    let current = true;
    let stopObserving: (() => void) | undefined;
    const isCurrent = () => current && !retirement.signal.aborted;
    const features = createFeaturePreferences(db);
    const socialTermsVersion = "1";
    const socialTermsKey = "social.terms-version";
    const socialTerms = createStore<boolean>(
      () => preference(db, socialTermsKey) === socialTermsVersion,
    );
    const relaySearchKey = "social.relay-search";
    const socialRelaySearch = createStore<boolean>(
      () => preference(db, relaySearchKey) === "1",
    );
    function setSocialRelaySearch(enabled: boolean) {
      if (!socialAuthorized()) throw new Error("AccountClosed");
      setPreference(db, relaySearchKey, enabled ? "1" : "0");
      socialRelaySearch.setState(enabled);
    }
    function acceptSocialTerms() {
      if (!active() || !featureEnabled("social"))
        throw new Error("AccountClosed");
      setPreference(db, socialTermsKey, socialTermsVersion);
      socialTerms.setState(true);
      void social.sync();
    }
    const featureEnabled = (id: FeatureId) =>
      features.getSnapshot().enabled[id];
    const socialEnabled = () =>
      isCurrent() &&
      stopObserving !== undefined &&
      featureEnabled("social") &&
      deviceController.getState().connection !== "unlinked";
    const socialAuthorized = () =>
      socialEnabled() &&
      socialTerms.getState() &&
      active() &&
      accountRelays.snapshot().lists !== undefined;
    const social = createSocialRuntime({
      account: account.key,
      enabled: socialEnabled,
      authorized: socialAuthorized,
      canRetainPresentation: () =>
        socialTerms.getState() &&
        !lock.getState().locked &&
        AppState.currentState !== "active" &&
        accountRelays.snapshot().lists !== undefined,
      relays: () => socialRelayConfiguration(accountRelays.snapshot().eligible),
      bridge: {
        activate: activateSocial,
        authorize: setSocialAuthorization,
        configure: configureSocialRelays,
        retire: retireSocial,
      },
    });
    const postLikes = createPostLikeQueue({
      token: randomUUID,
      submit: (session, request) =>
        socialAction(session, { kind: "set_like", ...request }),
      cancel: (session, token) =>
        socialAction(session, { kind: "cancel_publication", token }),
      status: (session, token) =>
        socialAction(session, { kind: "publication", token }),
    });
    const follows = createFollowQueue({
      token: randomUUID,
      submit: (session, request) =>
        socialAction(session, { kind: "follow", ...request }),
    });
    const unsubscribeSocialMutations = social.subscribe(() => {
      const { session } = social.getState();
      follows.setSession(session);
      postLikes.setSession(
        session,
        JSON.stringify(
          socialRelayConfiguration(accountRelays.snapshot().eligible),
        ),
      );
    });
    retirement.signal.addEventListener(
      "abort",
      () => {
        unsubscribeSocialMutations();
        postLikes.stop();
        follows.stop();
      },
      { once: true },
    );
    const active = () =>
      isCurrent() &&
      AppState.currentState === "active" &&
      !lock.getState().locked;
    const signer = accountSigner(account.key, active);
    const [downloadKey, outgoingKey, textKey] = await Promise.all([
      accountDownloadKey(account.key),
      accountOutgoingKey(account.key),
      accountTextKey(account.key),
    ]);
    const deviceController = createDeviceController({
      account: account.key,
      canAct: active,
      canSynchronize: () => featureEnabled("chats"),
      canRefresh: () => marmotSession.status() === "ready",
      source: marmotDevices,
      onUnlinked: () => {
        void closeUnlinkedAccount().catch(() => accountRetired.abort());
      },
    });
    let shutdownPromise: Promise<void> | undefined;
    async function retireRuntime() {
      if (shutdownPromise) return shutdownPromise;
      current = false;
      shutdownPromise = (async () => {
        retirement.abort();
        const retiredOutgoing = outgoingMessages
          .retire()
          .finally(() => outgoingKey.fill(0));
        await Promise.resolve()
          .then(() => calling.revoke())
          .catch(() => undefined);
        await Promise.resolve()
          .then(() => deviceController.stop())
          .catch(() => undefined);
        for (const dispose of [
          () => deviceAppState.remove(),
          () => deviceNetworkState.remove(),
          deviceLockState,
          () => stopObserving?.(),
        ]) {
          await Promise.resolve()
            .then(dispose)
            .catch(() => undefined);
        }
        await Promise.allSettled([
          social.stop(),
          audio.close(),
          video.drain(),
          retireRoundNotes(),
          speech.beforeAccountClose(),
          downloads.drain(),
          plugins.dispose(),
          retiredOutgoing,
        ]);
        await marmotSession.stop().catch(() => undefined);
        downloadKey.fill(0);
      })();
      return shutdownPromise;
    }
    async function closeUnlinkedAccount() {
      await retireRuntime();
      purgeOutgoingMessages(db);
      await removeAccountOutgoingFiles(account.key);
      await marmotAccounts.shutdown().catch(() => undefined);
      accountRetired.abort();
    }
    const translationPreferences = createTranslationPreferences(
      db,
      resolveLanguage(i18n.language),
    );
    const conversationIds = createConversationIds();
    const derivedText = createDerivedTextCache(
      db,
      account.key,
      textKey,
      (size) => getRandomValues(new Uint8Array(size)),
      Date.now,
      conversationIds.lineage,
    );
    retirement.signal.addEventListener("abort", derivedText.retire, {
      once: true,
    });
    derivedText.purge();
    const chatPreferences = createChatPreferences(db, conversationIds.stable);
    retirement.signal.addEventListener("abort", chatPreferences.retire, {
      once: true,
    });
    const blocks = createBlockedUsers(identity.publicKey, {
      observe: marmotBlocks.observe,
      set(owner, key, blocked) {
        if (!active()) throw new Error("AccountClosed");
        return marmotBlocks.set(owner, key, blocked);
      },
    });
    const contacts = createContactDirectory(db);
    const callHistory = createCallHistory(db, conversationIds.stable);
    retirement.signal.addEventListener("abort", callHistory.retire, {
      once: true,
    });
    retirement.signal.addEventListener("abort", contacts.retire, {
      once: true,
    });
    const privacy = createPrivacy(db, blocks);
    const mediaSdk = createMediaSdk(db, signer);
    const messagingStarted = performance.now();
    const relays = createRelayService(
      signer,
      readCallHandoff(preference(db, callHandoffPreference)),
      (rows) => setPreference(db, callHandoffPreference, JSON.stringify(rows)),
    );
    relays.setCallsEnabled(featureEnabled("calls"));
    const backups = accountBackups(account.key);
    const marmotChats = accountChats(account.key, conversationIds, (): void =>
      retention.changed(),
    );
    const marmotMedia = accountMedia(account.key, conversationIds);
    const accountRelays = createAccountRelays({
      owner: account.key,
      source: marmotRelays,
      initial: {
        relays: readFeatureRelays(preference(db, featureRelaysPreference)),
        discovery: readDiscovery(preference(db, discoveryPreference)),
        incomingCalls: preference(db, callInboxDisabledPreference) !== "1",
      },
      save({ incomingCalls, relays }) {
        if (relays)
          setPreference(db, featureRelaysPreference, JSON.stringify(relays));
        if (incomingCalls !== undefined)
          setPreference(
            db,
            callInboxDisabledPreference,
            incomingCalls ? "0" : "1",
          );
      },
      eligibility: () => (active() ? relays.generation() : null),
      prepareInbox: relays.prepareInbox,
      configure: relays.configure,
    });
    let teardownPermit:
      { callId: string; peerKey: string; nonce?: string } | undefined;
    const callSignaling = createCallSignalingService({
      signer,
      relays,
      isBlocked: privacy.isBlocked,
      canReceiveCall: privacy.canReceiveCall,
      canAct: () =>
        isCurrent() &&
        deviceController.getState().connection !== "unlinked" &&
        featureEnabled("calls") &&
        !lock.getState().locked,
      canTeardown(signal: CallSignal) {
        const permit = teardownPermit;
        if (
          !permit ||
          !active() ||
          deviceController.getState().connection === "unlinked" ||
          permit.callId !== signal.callId ||
          permit.peerKey !== signal.recipientKey ||
          (signal.type !== "call.cancel" &&
            signal.type !== "call.reject" &&
            signal.type !== "call.end")
        )
          return false;
        permit.nonce ??= signal.nonce;
        return permit.nonce === signal.nonce;
      },
    });
    const blossomLists = createBlossomServerList(
      relays,
      identity.publicKey,
      active,
    );
    const nip05 = createNip05Lookup(active);
    const { disk, localDirectory } = mediaSdk.profileFiles;
    const profiles = createProfileDirectory(
      {
        read: (keys) => marmotDirectory.read(account.key, keys),
        refresh: (keys, hints) => {
          const denied = accountRelays
            .snapshot()
            .relays?.filter((relay) => !relay.enabled || !relay.read);
          return marmotDirectory.refresh(
            account.key,
            keys,
            hints?.filter((url) => !denied?.some((relay) => relay.url === url)),
          );
        },
      },
      active,
      privacy.isBlocked,
      () => relayRoutes(relays.identityConfiguration()).slice(0, 8),
    );
    const avatars = createAvatars(
      db,
      account.key,
      privacy,
      profiles,
      disk,
      mediaSdk.profileDownload,
      mediaSdk.profileMirrors,
      isCurrent,
      (): string[] => profileEditor.draftFiles(),
    );
    const profileEditor = createProfileEditor(
      db,
      disk,
      (filename, signal, wide) =>
        uploadAvatar(
          mediaSdk,
          new File(localDirectory, filename),
          signal,
          wide,
        ),
      async (edits, signal) => {
        if (signal.aborted || !active()) throw new Error("AccountClosed");
        await marmotDirectory.update(account.key, edits);
        if (active()) profiles.reload(account.key);
      },
      avatars.keepUploaded,
      isCurrent,
      () => marmotAccounts.networkReady(account.key),
    );
    let beforeAccountClose: (() => Promise<void>) | undefined;
    const marmotSession = createMarmotSession({
      async open(discovery, mediaOrigin, routes) {
        if (!isCurrent()) throw new Error("AccountClosed");
        const readiness = await marmotAccounts.open(
          account.key,
          { general: routes?.general ?? [], discovery },
          mediaOrigin,
          routes?.read ?? [],
        );
        try {
          const links = await marmotChats.conversationSuccessors();
          if (!isCurrent()) throw new Error("AccountClosed");
          installConversationIds(links);
          return readiness;
        } catch (error) {
          await marmotChats.closeAccount(true);
          throw error;
        }
      },
      close: marmotChats.closeAccount,
      beforeClose: () => beforeAccountClose?.(),
      canOpen: () => isCurrent() && featureEnabled("chats"),
      canRetry: active,
    });
    const messagingAvailable = () =>
      blocks.ready() &&
      featureEnabled("chats") &&
      marmotSession.status() === "ready";
    const canReadConversations = () =>
      isCurrent() && !lock.getState().locked && messagingAvailable();
    const watchGroupAvatar = createGroupAvatarAccess(
      marmotMedia,
      () =>
        active() && messagingAvailable() && privacy.photoPolicy() !== "nobody",
    );
    const retention = createMarmotRetention({
      allowed: () =>
        active() &&
        featureEnabled("chats") &&
        marmotSession.status() === "ready",
      nextDue: () => marmotChats.nextRetentionSweepDue(Date.now()),
      sweep: marmotChats.sweepExpiredRetention,
    });
    const conversations = createConversationCache({
      open: marmotChats.openConversation,
      canOpen: canReadConversations,
      invalidateText(group, revoked) {
        derivedText.remove(group, revoked);
        for (const pin of chatPreferences.pinned(group))
          if (revoked.includes(pin)) chatPreferences.setPin(group, pin, false);
      },
    });
    const outgoingEligible = (inFlightMedia = false) =>
      // A user-initiated native transfer may finish through an app switch
      // when App Lock is off. Never start a new send in the background.
      (active() ||
        (inFlightMedia &&
          isCurrent() &&
          !lock.getState().enabled &&
          !lock.getState().locked)) &&
      featureEnabled("chats") &&
      deviceController.getState().connection !== "unlinked";
    const sendBlocked = (
      peer?: string,
      sourcePeer?: string,
      sharedContact?: string,
    ) =>
      Boolean(
        (peer && privacy.isBlocked(peer)) ||
        (sharedContact && privacy.isBlocked(sharedContact)) ||
        (sourcePeer && privacy.isBlocked(sourcePeer)),
      );
    let outgoingNetworkAvailable: boolean | undefined;
    const outbox = accountOutbox(account.key);
    const outgoingMessages = createOutgoingQueue({
      ids: conversationIds,
      groupAccess: marmotChats.groupAccess,
      store: outgoingMessageStore(db, account.key, outgoingKey, (size) =>
        getRandomValues(new Uint8Array(size)),
      ),
      canEnqueue: (peer, sourcePeer, sharedContact) =>
        outgoingEligible() && !sendBlocked(peer, sourcePeer, sharedContact),
      access({ peer, sourcePeer, request }, inFlightMedia) {
        if (!outgoingEligible(inFlightMedia) || !messagingAvailable())
          return "wait";
        if (
          sendBlocked(
            peer,
            sourcePeer,
            request.kind === "contact" ? request.publicKey : undefined,
          )
        )
          return "blocked";
        if (!outgoingNetworkAvailable) return "wait";
        return "ready";
      },
      id: randomUUID,
      stage: (files, token, signal, allowed, prepared) =>
        stageOutgoingMedia({
          outbox,
          files,
          token,
          signal,
          allowed,
          prepared,
        }),
      cleanup: (id) => removeOutgoingMedia(account.key, id),
      encodeLater: async (text, time, createdAt) =>
        JSON.stringify(await encryptTimeLock(text, time, createdAt)),
      status: outbox.status,
      async send(row, signal, progress) {
        const { id, group, token, request, peer, sourcePeer } = row;
        const allowed = () =>
          outgoingEligible() &&
          messagingAvailable() &&
          !sendBlocked(
            peer,
            sourcePeer,
            request.kind === "contact" ? request.publicKey : undefined,
          );
        signal.throwIfAborted();
        if (!allowed()) throw new Error("AccountClosed");
        const receipt =
          request.kind !== "media"
            ? await outbox.submit(group, token, request)
            : await processOutgoingMedia({
                sdk: mediaSdk,
                outbox,
                group,
                files: request.files,
                caption: request.caption,
                reply: outgoingReplyId(request.reply),
                id,
                token,
                signal,
                allowed,
                progress,
              });
        retention.changed();
        return receipt;
      },
    });
    sweepOutgoingMedia(account.key, outgoingMessages.storedMedia());
    const groupCallWindows = createGroupCallWindows(
      marmotChats.openGroupCall,
      marmotSession.revision,
      () => canReadConversations() && featureEnabled("calls"),
    );
    conversations.setForeground(AppState.currentState === "active");
    function installConversationIds(links: unknown) {
      if (!conversationIds.replace(links, chatPreferences.reconcileGroups))
        return;
      callHistory.invalidate();
      downloads.reconcileGroups(conversationIds.stable);
      speech.reconcileGroups();
      outgoingMessages.reconcileGroups();
      // The live native window follows the stitch. Drop stale prefetches
      // and reopen any ID-ordered list or group handles on their new heads.
      conversations.clearIdle();
      marmotSession.invalidateWindows();
    }
    function updateConversations() {
      conversations.setAvailable(canReadConversations());
      outgoingMessages.sync();
      retention.setActive(
        active() &&
          featureEnabled("chats") &&
          marmotSession.status() === "ready",
      );
    }
    privacy.subscribe(avatars.invalidate);
    messagingMetric("runtime initialized", {
      ms: performance.now() - messagingStarted,
    });
    const marmotViewport = createMarmotViewport(
      identity.publicKey,
      () => active() && lock.getState().active && messagingAvailable(),
      privacy.isBlocked,
    );
    const previews = createNativeLinkPreviews(
      db,
      privacy,
      mediaSdk,
      marmotViewport,
    );
    lock.subscribe(previews.revalidate);
    chatPreferences.subscribe(previews.revalidate);
    features.subscribe(previews.revalidate);
    const media = trysteroMedia(
      signer,
      {
        get(peerKey) {
          if (privacy.isBlocked(peerKey)) return "unknown";
          const row = contactByKey(db, peerKey).get();
          return row ? (row.allowIncomingVideo ? "always" : "ask") : "unknown";
        },
        allow(peerKey) {
          return (
            !privacy.isBlocked(peerKey) &&
            updateContactPreferences(db, peerKey, {
              allowIncomingVideo: true,
            }).changes === 1
          );
        },
      },
      ({ invite, peerKey, signal, onRouting }) => {
        const privateMode = lock.getState().enabled;
        const contact = contactByKey(db, peerKey).get();
        return openTelecomAudio({
          id: invite.callId,
          name: contact?.name ?? `${toNpub(peerKey).slice(0, 15)}…`,
          avatar: () => avatars.resolve(peerKey),
          subscribeAvatar: (listener) => avatars.subscribe(peerKey, listener),
          incoming: invite.recipientKey === identity.publicKey,
          privateMode,
          signal,
          onRouting,
        });
      },
      callSignaling.send,
      privacy.isBlocked,
    );
    const calling = createCallController({
      localKey: identity.publicKey,
      isBlocked: privacy.isBlocked,
      canAct: () =>
        isCurrent() &&
        deviceController.getState().connection !== "unlinked" &&
        featureEnabled("calls") &&
        !lock.getState().locked,
      async authorizeGroup(group, peers) {
        if (
          !isCurrent() ||
          !featureEnabled("calls") ||
          !featureEnabled("chats") ||
          peers.some(privacy.isBlocked)
        )
          return false;
        await marmotSession.ready();
        if (
          !isCurrent() ||
          !featureEnabled("calls") ||
          !featureEnabled("chats")
        )
          return false;
        const details = await marmotChats.groupAccess(group, true);
        if (
          details.membership !== "member" ||
          details.kind !== "group" ||
          details.pendingInvitation ||
          details.pendingLeave ||
          details.disbanding ||
          details.unrecoverable ||
          details.reinitialized ||
          details.lifecycle !== "stable"
        )
          return false;
        const current = new Set(details.members);
        return (
          isCurrent() &&
          featureEnabled("calls") &&
          featureEnabled("chats") &&
          current.has(identity.publicKey) &&
          peers.every((peer) => current.has(peer) && !privacy.isBlocked(peer))
        );
      },
      randomId: randomCallId,
      openMedia: media.open,
      prepareMedia: initializeCallingRuntime,
      prepareInvite: (invite, signal) => {
        void callSignaling
          .prepareRoute(invite.callId, invite.recipientKey)
          .catch(() => undefined);
        return media.prepare(invite, signal);
      },
      send: callSignaling.send,
      tone: callTone,
      record: (entry) => {
        db.transaction(() => {
          saveCallRecord(
            db,
            entry.groupId
              ? { ...entry, groupId: conversationIds.stable(entry.groupId) }
              : entry,
          );
          if (
            entry.direction === "outgoing" &&
            entry.answeredAt !== null &&
            (entry.outcome === "completed" ||
              entry.outcome === "remote-disconnected")
          )
            privacy.noteCompletedCall(entry.peerKey);
        });
      },
      hasRecord: (id, invitationId) => {
        const entry = callById(db, id);
        return invitationId
          ? entry?.invitationIds.includes(invitationId) === true
          : !!entry;
      },
    });
    let previousBlocks: ReadonlySet<string> | undefined;
    blocks.subscribe(() => {
      profiles.authorizationChanged();
      const state = blocks.snapshot();
      if (state.status !== "ready") {
        previousBlocks = undefined;
        return;
      }
      const previous = previousBlocks;
      previousBlocks = state.keys;
      for (const key of state.keys) {
        if (previous?.has(key)) continue;
        calling.peerBlocked(key);
      }
    });
    callSignaling.subscribe((message) => {
      if (message.type === "call.rtc") media.receive(message);
      else calling.receive(message);
    });
    const nativeOpen = createStore<{ id: string | null }>(() => ({ id: null }));
    const callActive = ({ call }: ReturnType<typeof calling.store.getState>) =>
      Boolean(call && call.phase !== "ended");
    const speech = createVoiceTranscription({
      groupAccess: marmotChats.groupAccess,
      conversationKey: conversationIds.stable,
      mayPreview: (file, signal) => files.mayPreview(file, signal),
      marmotMedia,
      db,
      account: identity.publicKey,
      appLocale: () => i18n.language,
      active,
      available: messagingAvailable,
      audioBusy: () => callActive(calling.store.getState()),
      blocked: privacy.isBlocked,
      hidden: (group, id) => chatPreferences.hidden(group).includes(id),
    });
    const pendingVoiceNotes = new Map<
      string,
      NonNullable<ReturnType<typeof speechSource>>
    >();
    function admitDownloadedVoice() {
      if (!active() || !messagingAvailable()) return;
      for (const [key, voice] of pendingVoiceNotes) {
        pendingVoiceNotes.delete(key);
        speech.availableLocally(voice, speechPriority.download);
      }
    }
    const downloadScope = bytesToHex(sha256(downloadKey));
    const read = (key: string) => preference(db, key);
    const write = (key: string, value: string) => setPreference(db, key, value);
    const random = (size: number) => getRandomValues(new Uint8Array(size));
    let pluginSessionLive = false;
    const plugins: PluginHost = createPluginHost(
      await accountPlugins({
        db,
        scope: downloadScope,
        downloadKey,
        random,
        newId: randomUUID,
        downloads: () => downloads,
      }),
      {
        delivery: (module) => pluginDelivery(module, downloadScope),
        canAccess: () => pluginSessionLive && active(),
        canRunInBackground: () =>
          pluginSessionLive &&
          isCurrent() &&
          !lock.getState().enabled &&
          !lock.getState().locked,
        readPreference: read,
        writePreference: write,
        async pauseDownloads(provider) {
          await Promise.allSettled(
            downloads
              .snapshot()
              .flatMap((job) =>
                job.kind === "provider" &&
                job.provider === provider &&
                (job.state === "active" ||
                  job.state === "queued" ||
                  job.state === "waiting")
                  ? [downloads.pause(job.id)]
                  : [],
              ),
          );
        },
        changed: () => downloads.sync(),
      },
    );
    const downloads = createDownloadManager({
      store: downloadStore(db, identity.publicKey, downloadKey, random),
      transport: downloadTransports(
        marmotDownloads(marmotMedia),
        createBlossomDownloads(
          downloadScope,
          () => mediaSdk.configured("attachment").map(({ origin }) => origin),
          blossomLists.discoverBlossomServers,
        ),
        plugins.transports,
      ),
      eligible: active,
      available: (source) => source.kind !== "marmot" || messagingAvailable(),
      transferAvailable: (source) =>
        source.kind !== "provider" || plugins.canTransfer(source),
      continueInBackground: (source) =>
        source.kind === "provider" && plugins.canContinue(source),
      authorized: (source) =>
        source.kind !== "marmot" ||
        (!blocks.has(source.sender) &&
          !chatPreferences.hidden(source.target[0]).includes(source.target[1])),
      completed: (source) => {
        if (source.kind !== "marmot" || !source.voice) return;
        const { voice } = source;
        pendingVoiceNotes.set(JSON.stringify(voice.target), voice);
        admitDownloadedVoice();
      },
    });
    const files = createFileRegistry(plugins.assessments, downloads);
    let authorityWindows = 0;
    function authorizeEmbed(
      target: MessageTarget,
      match: MatchedEmbed,
    ): EmbedProps["authorize"] {
      const { group, message, sourceId } = target;
      const runtime = plugins.get(match.plugin)?.runtime;
      const payload = JSON.stringify(match.embed.payload);
      return async (signal, perform) => {
        signal.throwIfAborted();
        if (
          authorityWindows >= 4 ||
          !canReadConversations() ||
          !active() ||
          !runtime?.allowed()
        )
          throw new Error("PluginUnavailable");
        authorityWindows++;
        const window = await marmotChats
          .openConversation(group, { target: message })
          .catch((error: unknown) => {
            authorityWindows--;
            throw error;
          });
        const authority = new AbortController();
        const abort = () => authority.abort();
        signal.addEventListener("abort", abort, { once: true });
        if (signal.aborted) abort();
        let deadline: ReturnType<typeof setTimeout> | undefined;
        function current() {
          const state = window.getState();
          if (
            authority.signal.aborted ||
            !runtime?.allowed() ||
            !active() ||
            !canReadConversations() ||
            state.status !== "ready" ||
            !state.snapshot.authorityReady ||
            state.snapshot.invited ||
            !state.snapshot.canSend ||
            (state.snapshot.peer && blocks.has(state.snapshot.peer))
          )
            return;
          const row = state.snapshot.messages.find(
            (item) => item.id === message,
          );
          if (
            !row ||
            row.sourceId !== sourceId ||
            row.deleted ||
            row.invalidationStatus ||
            (row.eventKind !== 9 && row.eventKind !== 1111) ||
            blocks.has(row.sender) ||
            chatPreferences.hidden(group).includes(message) ||
            (row.expiresAt != null && row.expiresAt * 1000 <= Date.now())
          )
            return;
          const text = pluginMessageText(row.text, row.content);
          const found = plugins
            .match({ text, eligible: true })
            .find((item) => item.id === match.id);
          if (!found || JSON.stringify(found.embed.payload) !== payload) return;
          return { payload: found.embed.payload, expiresAt: row.expiresAt };
        }
        let unwatch: (() => void) | undefined;
        let unblock: (() => void) | undefined;
        let unhide: (() => void) | undefined;
        let unfeature: (() => void) | undefined;
        let unplugin: (() => void) | undefined;
        try {
          await waitForMediaAuthority(window, authority.signal);
          const accepted = current();
          if (!accepted) throw new Error("PluginUnavailable");
          const verify = () => {
            clearTimeout(deadline);
            const live = current();
            if (!live) abort();
            if (live?.expiresAt != null)
              deadline = setTimeout(
                verify,
                Math.max(
                  1,
                  Math.min(2_147_483_647, live.expiresAt * 1000 - Date.now()),
                ),
              );
          };
          unwatch = window.subscribe(verify);
          unblock = blocks.subscribe(verify);
          unhide = chatPreferences.subscribe(verify);
          unfeature = features.subscribe(verify);
          unplugin = plugins.subscribe(verify);
          verify();
          authority.signal.throwIfAborted();
          const result = await perform(accepted.payload, authority.signal);
          authority.signal.throwIfAborted();
          return result;
        } finally {
          clearTimeout(deadline);
          signal.removeEventListener("abort", abort);
          unwatch?.();
          unblock?.();
          unhide?.();
          unfeature?.();
          unplugin?.();
          try {
            await window.close();
          } finally {
            authorityWindows--;
          }
        }
      };
    }
    const allowed = (track: MediaSource) =>
      track.kind !== "attachment" ||
      ((track.source.expiresAt === null ||
        track.source.expiresAt > Date.now()) &&
        (track.source.kind !== "marmot" ||
          (featureEnabled("chats") &&
            !blocks.has(track.source.sender) &&
            !chatPreferences
              .hidden(track.source.target[0])
              .includes(track.source.target[1]))));
    let closingAudioAttachments = false;
    const mediaSources = createMediaSources({
      openConversation: marmotChats.openConversation,
      marmotMedia,
      scope: downloadScope,
      downloads,
      ready: () => !closingAudioAttachments && messagingAvailable(),
      allowed,
      canDownload: active,
      blocked: privacy.isBlocked,
      subscribePrivacy(listener) {
        const unblock = blocks.subscribe(listener);
        const unhide = chatPreferences.subscribe(listener);
        const unfeature = features.subscribe(listener);
        return () => {
          unblock();
          unhide();
          unfeature();
        };
      },
    });
    const audioSources = createAudioSources(
      mediaSources,
      () => !lock.getState().locked,
      allowed,
    );
    const persistence = {
      account: identity.publicKey,
      key: downloadKey,
      random: (size: number) => getRandomValues(new Uint8Array(size)),
      read,
      write,
    };
    const playback = audioPersistence(persistence);
    const videoPositions = videoPersistence(persistence);
    const ownership = createPlaybackOwnership();
    const roundNoteLeases = new Set<() => Promise<void>>();
    const roundNotes = {
      async acquire(
        source: MarmotDownload,
        options: Pick<AcquireOptions, "signal"> & {
          invalidate(): Promise<void>;
        },
      ) {
        if (!active() || closingAudioAttachments)
          throw new Error("MediaUnavailable");
        roundNoteLeases.add(options.invalidate);
        try {
          const handle = await mediaSources.acquire(
            { kind: "attachment", source },
            { ...options, download: false },
          );
          return {
            ...handle,
            async release() {
              try {
                await handle.release();
              } finally {
                roundNoteLeases.delete(options.invalidate);
              }
            },
          };
        } catch (error) {
          roundNoteLeases.delete(options.invalidate);
          throw error;
        }
      },
      claim(stop: () => void) {
        return active() && ownership.claimRoundNote(stop);
      },
    };
    function retireRoundNotes() {
      ownership.stopRoundNote();
      return Promise.allSettled(
        [...roundNoteLeases].map((dispose) => dispose()),
      );
    }
    const nativePlayback = createNativePlayback();
    const audio = createAudioController({
      saved: playback.load(),
      save: playback.save,
      reconcileDeviceFiles: audioSources.reconcileDeviceFiles,
      preferences: {
        external: read("audio.open") === "external",
        voiceSpeed:
          speeds.find((speed) => String(speed) === read("audio.voiceSpeed")) ??
          1,
      },
      savePreferences({ external, voiceSpeed }) {
        write("audio.open", external ? "external" : "internal");
        write("audio.voiceSpeed", String(voiceSpeed));
      },
      acquire: audioSources.acquire,
      setup: setupPlayback,
      engine: nativePlayback.open,
      disposeEngine: nativePlayback.dispose,
      allowed,
      listened(track) {
        const origin = voiceOrigin(track);
        if (origin) chatPreferences.markListened(origin[0], origin[1]);
        if (
          track.kind === "attachment" &&
          track.source.kind === "marmot" &&
          track.source.voice
        )
          speech.availableLocally(track.source.voice, speechPriority.playing);
      },
      genericTitle: () => i18n.t("audio:privateTitle"),
      claimPlayback: () => ownership.claim("audio"),
    });
    try {
      videoImportDirectory();
    } catch {
      // The picker reports an error if cache cleanup still fails on import.
    }
    const video = createVideoController({
      acquire: mediaSources.acquire,
      engine: createVideoEngine,
      allowed(source: VideoSource) {
        return (
          isCurrent() &&
          !lock.getState().locked &&
          (source.kind !== "attachment" ||
            source.source.kind !== "marmot" ||
            !closingAudioAttachments) &&
          allowed(source)
        );
      },
      claim: () => ownership.claim("video"),
      release: () => ownership.release("video"),
      async openCompleted(id, consume) {
        await downloads.open(id, (file) =>
          consume({
            kind: "local",
            file,
            uri: localMediaUri(file.path),
            expiresAt: null,
            release: () => Promise.resolve(),
          }),
        );
      },
      async handoff({ file }, action, signal) {
        signal.throwIfAborted();
        if (action === "external")
          await openLocalAttachment(file, true, signal);
        else if (action === "save")
          await saveToLibraryAsync(localMediaUri(file.path));
        else await shareLocalAttachment(file, signal);
      },
      position: videoPositions.get,
      checkpoint: videoPositions.set,
      captionPreferences: captionPersistence(persistence),
      genericTitle: () => i18n.t("video:viewer.title"),
      preferences: {
        external: read("video.open") === "external",
        pipMode:
          pipModes.find((mode) => mode === read("video.pipMode")) ??
          (read("video.automaticPiP") === "on" ? "system" : "inApp"),
        advancedGestures: read("video.gestures") !== "off",
        seekInterval:
          seekIntervals.find(
            (value) => String(value) === read("video.seekInterval"),
          ) ?? 10,
        rememberPosition: read("video.resume") !== "off",
        allowBackground: read("video.background") !== "off",
      },
      savePreferences(value) {
        write("video.open", value.external ? "external" : "internal");
        write("video.pipMode", value.pipMode);
        write("video.gestures", value.advancedGestures ? "on" : "off");
        write("video.seekInterval", String(value.seekInterval));
        write("video.resume", value.rememberPosition ? "on" : "off");
        write("video.background", value.allowBackground ? "on" : "off");
        if (!value.rememberPosition) videoPositions.clear();
      },
    });
    ownership.register("audio", audio.suspendPlayback);
    ownership.register("video", () => void video.close());
    plugins.subscribe(() => {
      void video.retireProgressive(
        (track) =>
          track.kind === "attachment" &&
          track.source.kind === "provider" &&
          !plugins.providerFor(track.source)?.runtime.ready(),
      );
    });
    audio.store.subscribe((next, previous) => {
      if (next.blocked === previous.blocked) return;
      if (next.blocked) ownership.release("audio");
      ownership.interrupt(next.blocked);
    });
    audio.revalidate();
    audio.privacy(lock.getState());
    video.privacy(lock.getState());
    lock.subscribe(() => {
      const state = lock.getState();
      if (state.locked || !state.active) void retireRoundNotes();
      if (state.locked || (state.enabled && !state.active))
        void video.privacy(state);
      audio.privacy(state);
      if (!state.locked && (!state.enabled || state.active))
        void video.privacy(state);
    });
    blocks.subscribe(audio.revalidate);
    features.subscribe(audio.revalidate);
    chatPreferences.subscribe(audio.revalidate);
    blocks.subscribe(video.revalidate);
    retirement.signal.addEventListener("abort", retention.close, {
      once: true,
    });
    blocks.subscribe(retention.changed);
    features.subscribe(video.revalidate);
    chatPreferences.subscribe(video.revalidate);

    marmotSession.subscribe(() => {
      if (marmotSession.status() === "ready") closingAudioAttachments = false;
    });
    beforeAccountClose = async () => {
      closingAudioAttachments = true;
      pendingVoiceNotes.clear();
      await Promise.all([audio.close(), video.drain(), retireRoundNotes()]);
      await Promise.all([
        speech.beforeAccountClose(),
        downloads.beforeAccountClose(),
      ]);
    };
    function observeSession() {
      if (!isCurrent() || stopObserving) return;
      const databasePath =
        db.$client.getFirstSync<{ file: string }>(
          "SELECT file FROM pragma_database_list WHERE name = 'main'",
        )?.file ?? db.$client.databasePath;
      let checkAfterPrompt: ReturnType<typeof setTimeout> | undefined;
      const attachmentOrigin = () =>
        mediaSdk.configured("attachment")[0]?.origin ?? null;
      let mediaOrigin = attachmentOrigin();
      let mounted = true;
      let eligible = false;
      let networkRevision = 0;
      let lastNetwork: NetworkRoute | undefined;
      const groupChanges = watchConversationIds({
        read: marmotChats.conversationSuccessors,
        revision: marmotSession.revision,
        allowed: () =>
          mounted &&
          active() &&
          featureEnabled("chats") &&
          marmotSession.status() === "ready",
        install: installConversationIds,
      });
      const messagingCatchUp = createMarmotCatchUp({
        allowed: () =>
          mounted &&
          active() &&
          featureEnabled("chats") &&
          marmotSession.status() === "ready" &&
          lastNetwork?.connected !== false,
        wake: marmotChats.notifyConnectivityRestored,
        catchUp: async () => {
          await marmotChats.catchUp();
          groupChanges.refresh();
          retention.changed();
        },
      });
      let closeRelayLiveness: (() => void) | undefined;
      function observeRelayLiveness() {
        if (isCurrent() && eligible && marmotSession.status() === "ready") {
          if (closeRelayLiveness) return;
          try {
            closeRelayLiveness = marmotRelays.observe(
              identity.publicKey,
              (rows) => {
                const previous = accountRelays.snapshot().liveness;
                if (
                  !sameRelays(
                    previous.map(({ url }) => url),
                    rows.map(({ url }) => url),
                  )
                )
                  void accountRelays.refresh().catch(() => undefined);
                accountRelays.setLiveness(rows);
              },
              () => {
                closeRelayLiveness = undefined;
                accountRelays.setLiveness([]);
              },
            );
          } catch {
            accountRelays.setLiveness([]);
          }
        } else {
          closeRelayLiveness?.();
          closeRelayLiveness = undefined;
          accountRelays.setLiveness([]);
        }
      }
      const setBackupConditions = createBackupConditions(backups.conditions);
      let wifi = false;
      let charging = false;
      let lowPower = true;
      let batteryRevision = 0;
      let powerRevision = 0;
      function updateBackupConditions() {
        if (!mounted || marmotSession.status() !== "ready") {
          setBackupConditions(undefined);
          return;
        }
        const permitted =
          active() && lock.getState().active && featureEnabled("chats");
        setBackupConditions(
          marmotSession.revision(),
          permitted && wifi,
          permitted && charging,
        );
      }
      function updateBattery(state: BatteryState) {
        if (!mounted) return;
        batteryRevision++;
        charging =
          AppState.currentState === "active" &&
          (state === BatteryState.CHARGING || state === BatteryState.FULL);
        speech.power(charging, lowPower);
        updateBackupConditions();
      }
      function updateLowPower(value: boolean) {
        if (!mounted) return;
        powerRevision++;
        lowPower = value;
        speech.power(charging, lowPower);
      }
      function readPower() {
        const battery = ++batteryRevision;
        const saver = ++powerRevision;
        void getBatteryStateAsync()
          .catch(() => BatteryState.UNKNOWN)
          .then((state) => {
            if (battery === batteryRevision) updateBattery(state);
          });
        void isLowPowerModeEnabledAsync()
          .catch(() => true)
          .then((value) => {
            if (saver === powerRevision) updateLowPower(value);
          });
      }
      function connectMessaging() {
        if (
          !active() ||
          !featureEnabled("chats") ||
          !accountRelays.snapshot().lists
        )
          return;
        const config = accountRelays.configuration("chats");
        void marmotSession.start(config.discovery, mediaOrigin, {
          read: config.general,
          general: config.write,
        });
      }
      function observeBlocks() {
        if (mounted && isCurrent() && !marmotSession.transitioning())
          blocks.start();
        else blocks.stop();
      }
      function background() {
        calling.setForeground(false);
        void social.sync();
        if (calling.isRequestingMicrophone()) return;
        callSignaling.stop();
        relays.stop();
      }
      function updateCalling() {
        const allowed =
          isCurrent() &&
          deviceController.getState().connection !== "unlinked" &&
          featureEnabled("calls") &&
          !lock.getState().locked;
        if (!allowed) {
          const call = calling.store.getState().call;
          if (
            !featureEnabled("calls") &&
            active() &&
            deviceController.getState().connection !== "unlinked" &&
            call &&
            call.phase !== "ended" &&
            !teardownPermit
          ) {
            const permit = { callId: call.id, peerKey: call.peerKey };
            teardownPermit = permit;
            callSignaling.suspendIncoming();
            const ending = calling.end();
            void (async () => {
              let timer: ReturnType<typeof setTimeout> | undefined;
              try {
                await Promise.race([
                  Promise.resolve(ending),
                  new Promise<void>((resolve) => {
                    timer = setTimeout(resolve, 1_500);
                  }),
                ]);
              } finally {
                clearTimeout(timer);
                if (teardownPermit !== permit) return;
                teardownPermit = undefined;
                calling.revoke();
                calling.setForeground(false);
                callSignaling.stop();
                relays.setCallsEnabled(false);
              }
            })();
            return;
          }
          if (
            teardownPermit &&
            active() &&
            deviceController.getState().connection !== "unlinked"
          )
            return;
          teardownPermit = undefined;
          calling.revoke();
          calling.setForeground(false);
          callSignaling.stop();
          relays.setCallsEnabled(false);
          return;
        }
        if (teardownPermit) {
          teardownPermit = undefined;
          callSignaling.stop();
        }
        relays.setCallsEnabled(true);
        calling.setForeground(AppState.currentState === "active");
        if (active() && blocks.ready()) callSignaling.start();
      }
      function updateRelayEligibility() {
        const next = active();
        if (!mounted || !isCurrent() || next === eligible) return;
        eligible = next;
        if (!next) {
          messagingCatchUp.pause();
          observeRelayLiveness();
          if (lock.getState().locked) {
            callSignaling.stop();
            relays.stop();
          }
          return;
        }
        if (blocks.ready() && featureEnabled("calls")) callSignaling.start();
        relays.start();
        connectMessaging();
        marmotSession.reconnected();
        groupChanges.refresh();
        observeRelayLiveness();
        void accountRelays.refresh(true).catch(() => undefined);
        messagingCatchUp.request(true);
      }
      function syncPrivacyAndRouting() {
        plugins.sync();
        downloads.sync();
        speech.sync();
        admitDownloadedVoice();
        const enabled = active();
        retention.setActive(
          enabled &&
            featureEnabled("chats") &&
            marmotSession.status() === "ready",
        );
        profiles.setActive(enabled);
        avatars.setActive(enabled);
        profileEditor.setActive(enabled);
        updateRelayEligibility();
        updateCalling();
        void social.sync();
        observeBlocks();
        recoverNetwork();
      }
      const update = (state: typeof AppState.currentState) => {
        clearTimeout(checkAfterPrompt);
        if (state === "active") calling.setForeground(true);
        else if (state === "background" && !lock.getState().authenticating)
          background();
        if (state !== "active") {
          networkRevision++;
          batteryRevision++;
          powerRevision++;
          charging = false;
          lowPower = true;
          wifi = false;
          speech.power(false, true);
        }
        conversations.setForeground(state === "active");
        outgoingMessages.sync(state === "active");
        syncPrivacyAndRouting();
        updateBackupConditions();
        if (state === "active") {
          readPower();
          const revision = ++networkRevision;
          void getNetworkStateAsync()
            .then((network) => {
              if (revision === networkRevision) updateNetwork(network);
            })
            .catch(() => {
              if (
                revision === networkRevision &&
                outgoingNetworkAvailable === undefined
              ) {
                outgoingNetworkAvailable = true;
                outgoingMessages.sync();
              }
            });
        }
      };
      let outboundWake = false;
      function updateNetwork(
        state: Awaited<ReturnType<typeof getNetworkStateAsync>>,
      ) {
        if (!mounted) return;
        const { isConnected, isInternetReachable, type } = state;
        wifi =
          AppState.currentState === "active" &&
          type === NetworkStateType.WIFI &&
          isConnected === true &&
          isInternetReachable !== false;
        updateBackupConditions();
        downloads.network(
          isConnected !== false,
          type === NetworkStateType.CELLULAR,
        );
        if (isConnected === undefined) {
          if (outgoingNetworkAvailable === undefined) {
            outgoingNetworkAvailable = type !== NetworkStateType.NONE;
            outgoingMessages.sync();
          }
          return;
        }
        const connected = isConnected && isInternetReachable !== false;
        const restored = outgoingNetworkAvailable === false && isConnected;
        outgoingNetworkAvailable = isConnected;
        outgoingMessages.sync(restored);
        const previous = lastNetwork;
        if (previous?.connected === connected && previous.type === type) return;
        lastNetwork = { connected, type };
        if (!connectivityRestored(previous, lastNetwork)) return;
        outboundWake = true;
        recoverNetwork();
      }
      function recoverNetwork() {
        if (!outboundWake || !lastNetwork?.connected || !active()) return;
        outboundWake = false;
        observeBlocks();
        relays.reconnect();
        profileEditor.retry();
        profiles.routesChanged();
        void accountRelays.refresh(true).catch(() => undefined);
        if (featureEnabled("chats")) {
          marmotSession.reconnected();
          observeRelayLiveness();
          messagingCatchUp.request(true);
        }
      }
      const disposers: (() => void)[] = [];
      function own(dispose: (() => void) | undefined) {
        if (dispose) disposers.push(dispose);
      }
      function ownSubscription(subscription: { remove(): void }) {
        own(() => subscription.remove());
      }
      const stop = () => {
        if (!mounted) return;
        mounted = false;
        setBackupConditions(undefined);
        messagingCatchUp.pause();
        retention.setActive(false);
        pluginSessionLive = false;
        plugins.sync();
        conversations.setAvailable(false);
        conversations.setForeground(false);
        stopObserving = undefined;
        void social.sync();
        clearTimeout(checkAfterPrompt);
        for (const dispose of disposers.reverse()) dispose();
        blocks.stop();
        eligible = false;
        observeRelayLiveness();
        profiles.setActive(false);
        avatars.setActive(false);
        profileEditor.setActive(false);
        if (isCurrent()) void marmotSession.stop().catch(() => undefined);
        callSignaling.stop();
        relays.stop();
      };
      stopObserving = stop;
      pluginSessionLive = true;
      try {
        own(
          attachSystemPresentation(calling, nativeOpen, {
            privateMode: () => lock.getState().enabled,
            subscribe: lock.subscribe,
          }),
        );
        own(groupChanges.stop);
        own(
          observeAccountChanges(account.key, (event) => {
            if (
              event.kind === "conversationGroupsChanged" ||
              event.kind === "chatHistoryImportsChanged"
            ) {
              groupChanges.refresh();
              retention.changed();
            } else if (event.kind === "retentionChanged") retention.changed();
          }),
        );
        own(
          deviceController.subscribe((next, previous) => {
            if (
              next.connection === "observing" &&
              previous.connection !== "observing"
            )
              groupChanges.refresh();
          }),
        );
        own(speech.start());
        downloads.network(false, false);
        own(downloads.start());
        own(
          calling.store.subscribe((next, previous) => {
            const busy = callActive(next);
            if (busy === callActive(previous)) return;
            audio.call(busy);
            speech.sync();
          }),
        );
        audio.call(callActive(calling.store.getState()));
        ownSubscription(
          addLowPowerModeListener(({ lowPowerMode }) =>
            updateLowPower(lowPowerMode),
          ),
        );
        ownSubscription(
          AppState.addEventListener("memoryWarning", speech.memoryWarning),
        );
        const reclaimMediaMemory = () => {
          conversations.reclaimMemory();
          video.memoryWarning();
        };
        ownSubscription(
          Platform.OS === "android"
            ? marmot.observeMemoryPressure(reclaimMediaMemory)
            : AppState.addEventListener("memoryWarning", reclaimMediaMemory),
        );
        own(
          attachGroupCallLifecycle({
            calling,
            localKey: identity.publicKey,
            ready: marmotSession.ready,
            client: marmotChats,
          }),
        );
        let profileRoutes = relayRoutes(relays.identityConfiguration());
        own(
          accountRelays.subscribe(() => {
            connectMessaging();
            const routes = relayRoutes(relays.identityConfiguration());
            if (!sameRelays(profileRoutes, routes)) {
              profileRoutes = routes;
              profiles.routesChanged();
            }
            void social.sync();
          }),
        );
        const changedTables = new Set<string>();
        ownSubscription(
          addDatabaseChangeListener(({ databaseFilePath, tableName }) => {
            if (
              databaseFilePath !== databasePath ||
              (tableName !== "contacts" && tableName !== "call_history") ||
              changedTables.has(tableName)
            )
              return;
            changedTables.add(tableName);
            // Read after the transaction, once for all of its changed rows.
            queueMicrotask(() => {
              changedTables.delete(tableName);
              if (!mounted || !isCurrent()) return;
              if (tableName === "call_history") callHistory.invalidate();
              else {
                contacts.refresh();
                privacy.contactsChanged();
              }
            });
          }),
        );
        own(
          blocks.subscribe(() => {
            speech.sync();
            if (!blocks.ready() || !active()) return;
            callSignaling.start();
            void speech.reconcile();
            downloads.accountReady();
          }),
        );
        own(
          lock.subscribe(() => {
            updateBackupConditions();
            updateConversations();
            syncPrivacyAndRouting();
            if (
              lock.getState().authenticating ||
              AppState.currentState !== "background"
            )
              return;
            clearTimeout(checkAfterPrompt);
            checkAfterPrompt = setTimeout(() => {
              if (
                AppState.currentState === "background" &&
                !lock.getState().authenticating
              )
                background();
            }, 800);
          }),
        );
        ownSubscription(AppState.addEventListener("change", update));
        function updateConversationPrefetch() {
          const call = calling.store.getState().call;
          conversations.setCallActive(Boolean(call && call.phase !== "ended"));
        }
        own(calling.store.subscribe(updateConversationPrefetch));
        updateConversationPrefetch();
        own(
          blocks.subscribe(() => {
            conversations.clearIdle();
            updateConversations();
          }),
        );
        let chatsEnabled = featureEnabled("chats");
        own(
          features.subscribe(() => {
            const next = featureEnabled("chats");
            if (next !== chatsEnabled) {
              chatsEnabled = next;
              updateBackupConditions();
              updateConversations();
              speech.sync();
              if (next) {
                deviceController.reconnect();
                connectMessaging();
              } else {
                const callState = calling.store.getState();
                if (
                  callState.call?.groupId ||
                  callState.groupLobby ||
                  callState.joining
                )
                  calling.revoke();
                deviceController.suspend();
                messagingCatchUp.pause();
                void marmotSession.stop(true).catch(() => undefined);
              }
            }
            updateCalling();
            void social.sync();
          }),
        );
        own(
          mediaSdk.subscribe(() => {
            const next = attachmentOrigin();
            if (next === mediaOrigin) return;
            mediaOrigin = next;
            outgoingMessages.sync(true);
            connectMessaging();
          }),
        );
        own(
          marmotSession.subscribe(() => {
            updateConversations();
            observeBlocks();
            observeRelayLiveness();
            speech.accountReady();
            if (marmotSession.status() === "ready") {
              deviceController.reconnect();
              downloads.accountReady();
              if (active()) messagingCatchUp.request();
            } else deviceController.pauseReads();
            admitDownloadedVoice();
            void speech.reconcile();
            updateBackupConditions();
          }),
        );
        ownSubscription(
          addBatteryStateListener(({ batteryState }) =>
            updateBattery(batteryState),
          ),
        );
        update(AppState.currentState);
        updateConversations();
        ownSubscription(
          addNetworkStateListener((state) => {
            networkRevision += 1;
            updateNetwork(state);
          }),
        );
      } catch (error) {
        stop();
        throw error;
      }
      return stop;
    }

    async function purgeRemovedAccountData() {
      finishOnboarding(db);
      const installation = await openDatabase();
      try {
        clearSelectedAccount(installation);
      } finally {
        installation.$client.closeSync();
      }
      await removeBoopAccountData(account.key);
    }

    const storedAccounts = accounts.filter(
      (item) =>
        item.key !== account.key &&
        !item.unlinked &&
        item.readiness !== "initializing" &&
        item.readiness !== "recovery_required",
    );
    async function selectStoredAccount(key: string) {
      if (!active() || accountLifecycle.getState().phase !== "idle")
        throw new Error("AccountClosed");
      const available = await marmotAccounts.list(initialRelays, null);
      if (
        !active() ||
        !storedAccounts.some((item) => item.key === key) ||
        !available.some((item) => item.key === key && !item.unlinked)
      )
        throw new Error("AccountClosed");
      const installation = await openDatabase();
      try {
        if (!active()) throw new Error("AccountClosed");
        selectAccount(installation, key);
        await retireRuntime();
        await marmotAccounts.shutdown();
        accountRetired.abort();
      } finally {
        installation.$client.closeSync();
      }
    }

    async function signOutCurrentDevice(deleteKeyPackages: boolean) {
      const state = accountLifecycle.getState();
      if (state.phase === "running") throw new Error("AccountBusy");
      if (state.phase === "idle" && !active()) throw new Error("AccountClosed");
      accountLifecycle.setState({
        phase: "running",
        action: "signOut",
        outcome: null,
        deleteKeyPackages,
        error: null,
      });
      try {
        await retireRuntime();
        const outcome = await marmotAccounts.signOut(
          account.key,
          deleteKeyPackages,
        );
        accountLifecycle.setState({ phase: "report", outcome, error: null });
        return outcome;
      } catch {
        accountLifecycle.setState({
          phase: "failed",
          error: "operation_failed",
        });
        throw new Error("AccountSignOutFailed");
      }
    }

    async function removeCurrentDevice() {
      const state = accountLifecycle.getState();
      if (state.phase === "running") throw new Error("AccountBusy");
      if (state.phase === "idle" && !active()) throw new Error("AccountClosed");
      accountLifecycle.setState({
        phase: "running",
        action: "remove",
        error: null,
      });
      try {
        await retireRuntime();
        let outcome =
          state.action === "remove" &&
          state.outcome &&
          "localAccountRemoved" in state.outcome &&
          state.outcome.localAccountRemoved
            ? state.outcome
            : await marmotAccounts.signOutAndWipe(account.key);
        let localDataPurged = false;
        if (outcome.localAccountRemoved) {
          if (!outcome.socialCleanup.completed) {
            try {
              await marmotAccounts.retrySocialCleanup(account.key);
              outcome = {
                ...outcome,
                socialCleanup: { completed: true, reason: null },
              };
            } catch {
              accountLifecycle.setState({
                phase: "failed",
                action: "remove",
                outcome,
                error: "social_cleanup_failed",
                localDataPurged: false,
              });
              return outcome;
            }
          }
          try {
            await purgeRemovedAccountData();
            localDataPurged = true;
          } catch {
            accountLifecycle.setState({
              phase: "failed",
              action: "remove",
              outcome,
              error: "local_cleanup_failed",
              localDataPurged: false,
            });
            return outcome;
          }
        }
        accountLifecycle.setState({
          phase: "report",
          action: "remove",
          outcome,
          error: null,
          localDataPurged,
        });
        return outcome;
      } catch {
        accountLifecycle.setState({
          phase: "failed",
          error: "operation_failed",
        });
        throw new Error("AccountWipeFailed");
      }
    }

    function finishAccountLifecycle() {
      const state = accountLifecycle.getState();
      if (state.phase !== "report" || state.action === null) return false;
      if (
        state.action === "signOut" &&
        state.outcome &&
        "localCleanup" in state.outcome &&
        !state.outcome.localCleanup.completed
      )
        return false;
      if (
        state.action === "remove" &&
        (!state.outcome ||
          !("localAccountRemoved" in state.outcome) ||
          !state.outcome.localAccountRemoved ||
          !state.outcome.socialCleanup.completed ||
          !state.localDataPurged)
      )
        return false;
      finishOnboarding(db);
      accountRetired.abort();
      return true;
    }

    const deviceAppState = AppState.addEventListener("change", (state) => {
      if (state === "active") deviceController.reconnect();
      else deviceController.suspend();
    });
    const deviceNetworkState = addNetworkStateListener(() =>
      deviceController.reconnect(),
    );
    let deviceEligible = active();
    const deviceLockState = lock.subscribe(() => {
      const next = active();
      if (next && !deviceEligible) deviceController.reconnect();
      else if (!next && deviceEligible) deviceController.suspend();
      deviceEligible = next;
    });
    try {
      deviceController.start();
      if (!active() || !featureEnabled("chats")) deviceController.suspend();
    } catch (error) {
      deviceController.stop();
      deviceAppState.remove();
      deviceNetworkState.remove();
      deviceLockState();
      throw error;
    }
    messagingMetric("local startup ready", { ms: performance.now() - started });
    return {
      status: "ready" as const,
      db,
      isCurrent,
      sessionEnded: retirement.signal,
      accountRetired: accountRetired.signal,
      accountLifecycle,
      signOutCurrentDevice,
      removeCurrentDevice,
      storedAccounts,
      selectStoredAccount,
      finishAccountLifecycle,
      retryAccountLifecycle: () => {
        const state = accountLifecycle.getState();
        if (state.action === "remove") return removeCurrentDevice();
        if (state.action === "signOut")
          return signOutCurrentDevice(state.deleteKeyPackages ?? true);
        throw new Error("NoAccountLifecycleAction");
      },
      initialProfile,
      async replaceIdentity(importToken: string, live: () => boolean) {
        const retained = await marmotAccounts.list(initialRelays, null);
        if (!active() || !live()) return false;
        const target = await marmotAccounts.install(
          { importToken },
          initialRelays,
        );
        if (!active() || !live()) {
          if (
            target !== account.key &&
            !retained.some((item) => item.key === target)
          )
            await marmotAccounts.remove(target);
          if (isCurrent() && !featureEnabled("chats"))
            await marmotSession.stop(true);
          return false;
        }
        if (target === account.key) return false;
        const installation = await openDatabase();
        try {
          if (!active() || !live()) return false;
          copyInstallationPreferences(db, installation);
          selectAccount(installation, target);
          await retireRuntime();
          await marmotAccounts.shutdown();
          return true;
        } finally {
          installation.$client.closeSync();
        }
      },
      derivedText,
      translationPreferences,
      translation: createTranslationService(
        createDerivedTranslations(derivedText, marmotViewport.incomingText),
        loadTranslationEngine,
      ),
      identity,
      contacts,
      callHistory,
      speech,
      downloads,
      files,
      plugins,
      authorizeEmbed,
      audio,
      audioSources,
      video,
      roundNotes,
      observeSession,
      deviceController,
      avatars,
      previews,
      mediaSdk,
      profiles,
      profileEditor,
      blossomLists,
      nip05,
      privacy,
      chatPreferences,
      features,
      social,
      postLikes,
      follows,
      socialTerms,
      socialRelaySearch,
      setSocialRelaySearch,
      acceptSocialTerms,
      marmotSession,
      backups,
      marmotChats,
      marmotMedia,
      watchGroupAvatar,
      conversations,
      outgoingMessages,
      groupCallWindows,
      marmotViewport,
      relays,
      accountRelays,
      callSignaling,
      calling,
      nativeOpen,
      lock,
      theme: preference(db, "theme"),
      haptics: preference(db, "haptics") !== "off",
    };
  } catch (error) {
    db.$client.closeSync();
    throw error;
  }
}

export const {
  initialize: initializeLocal,
  finish: finishOnboarding,
  acceptsLiveLink,
} = createStartup(start);
