import { ScreenHeader } from "@/components/navigation/screen-header";
import {
  router,
  useFocusEffect,
  useIsFocused,
  useNavigation,
} from "expo-router";
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type ReactNode,
} from "react";
import { useTranslation } from "react-i18next";
import { AccessibilityInfo, Keyboard, Share, View } from "react-native";
import Animated from "react-native-reanimated";
import { StyleSheet } from "react-native-unistyles";
import { AvatarPicker } from "@/components/avatars/picker";
import {
  GlassSheet,
  GlassSheetContent,
  GlassSheetTitle,
} from "@/components/glassyui/glass-sheet";
import { GlassInput } from "@/components/glassyui/glass-input";
import {
  useDismissProfile,
  useSharedProfileBack,
} from "@/components/navigation/profile-reopen";
import { SharedMediaLibrary } from "@/components/shared-media/library";
import { type ProfileTab } from "@/components/shared-media/profile-tabs";
import { type ActionMenuProps } from "@/components/ui/action-menu";
import { useDialog } from "@/components/ui/dialog";
import { Action, Empty, Ink, Screen } from "@/components/ui/kit";
import { QuietState } from "@/components/ui/messenger-ui";
import { useBlockAction } from "@/components/ui/privacy-actions";
import { AuraLift } from "@/components/ui/organisms/aura-lift";
import { useAvatar } from "@/core/avatars/use-avatar";
import { parsePublicIdentity, toNpub } from "@/core/identity/keys";
import { marmot } from "@/core/marmot/native";
import { nameOrAddress } from "@/db/contacts";
import {
  contactByKey,
  removeContact,
  saveContact,
  updateContactPreferences,
} from "@/db/queries";
import { namespaces } from "@/i18n";
import {
  useChatsEnabled,
  useFeatureEnabled,
  useLocal,
} from "@/services/local-context";
import { useTheme } from "@/theme";
import { ProfileIdentitySheet } from "./profile-identity-sheet";
import { PersonCallHistory, PersonGroups } from "./person-context";
import { ProfileOverview } from "./profile-overview";
import { ProfileActionGroup, type ProfileAction } from "./profile-actions";
import {
  ProfileChrome,
  useProfileChrome,
  type PersonProfileTab,
} from "./profile-chrome";
import { usePersonIdentity, useVerifiedIdentifier } from "./use-person";
import {
  SocialProfileHeader,
  useSocialProfileHeader,
} from "@/components/social/browse-screens";
import { SocialFeed } from "@/components/social/following";
import {
  SocialFollowScope,
  useSocialAuthorModerationMenu,
} from "@/components/social/interactions";

export function PersonProfile({
  publicKey,
  self = false,
  socialOrigin = false,
  hint,
  morph,
}: {
  publicKey: string | null;
  self?: boolean;
  socialOrigin?: boolean;
  hint?: string;
  morph?: string;
}) {
  const { t } = useTranslation(namespaces);
  return publicKey ? (
    <ProfileContent
      key={publicKey}
      publicKey={publicKey}
      self={self}
      socialOrigin={socialOrigin}
      hint={hint}
      morph={morph}
    />
  ) : (
    <Screen
      navigationHeader={<ScreenHeader title={t("contacts:unavailable")} />}
    >
      <Empty
        icon="person"
        title={t("contacts:unavailable")}
        detail={t("contacts:invalid")}
      />
    </Screen>
  );
}

function ProfileContent({
  publicKey,
  self,
  socialOrigin,
  hint,
  morph,
}: {
  publicKey: string;
  self: boolean;
  socialOrigin: boolean;
  hint?: string;
  morph?: string;
}) {
  const { t } = useTranslation(namespaces);
  const dialog = useDialog();
  const { avatars, db, lock, marmotSession, privacy, profiles } = useLocal();
  const { reduceMotion, reduceTransparency } = useTheme();
  const focused = useIsFocused();
  const navigation = useNavigation();
  const dismissProfile = useDismissProfile(morph);
  const sharedBack = useSharedProfileBack(morph);
  const leaving = useRef(false);
  const lockState = useSyncExternalStore(lock.subscribe, lock.getState);
  const privacyRevision = useSyncExternalStore(
    privacy.subscribe,
    privacy.revision,
  );
  const {
    contact: observedContact,
    profile,
    name: observedName,
  } = usePersonIdentity(publicKey);
  const photo = useAvatar(publicKey, true, false, true);
  const banner = useAvatar(publicKey, true, true, true);
  const block = useBlockAction(publicKey);
  const socialModeration = useSocialAuthorModerationMenu(publicKey);
  const restricted = privacy.isBlocked(publicKey);
  const verified = useVerifiedIdentifier(
    focused && !restricted ? profile?.nip05 : undefined,
    publicKey,
  );
  const chatsEnabled = useChatsEnabled();
  const callsEnabled = useFeatureEnabled("calls");
  const socialEnabled = useFeatureEnabled("social");
  const sessionStatus = useSyncExternalStore(
    marmotSession.subscribe,
    marmotSession.status,
  );
  const sessionRevision = useSyncExternalStore(
    marmotSession.subscribe,
    marmotSession.revision,
  );
  const address = toNpub(publicKey);
  const [identityMode, setIdentityMode] = useState<"details" | "qr" | null>(
    null,
  );
  const [bioExpanded, setBioExpanded] = useState(false);
  const [contactEdit, setContactEdit] = useState<
    | { kind: "rename"; name: string }
    | {
        kind: "saved";
        added: boolean;
        commit?: {
          row: NonNullable<typeof observedContact>;
          previous: typeof observedContact;
        };
      }
  >();
  const contactEditor = contactEdit?.kind === "saved" ? undefined : contactEdit;
  // Use the committed row until the live query delivers its next snapshot.
  const commit = contactEdit?.kind === "saved" ? contactEdit.commit : undefined;
  if (
    contactEdit?.kind === "saved" &&
    contactEdit.commit &&
    contactEdit.commit.previous !== observedContact
  ) {
    setContactEdit({ kind: "saved", added: contactEdit.added });
  }
  const committedContact = commit?.row;
  const contact = committedContact ?? observedContact;
  const name = committedContact
    ? nameOrAddress(committedContact.name || profile?.name, publicKey)
    : observedName;
  const [contactEditorError, setContactEditorError] = useState(false);
  const [picking, setPicking] = useState(false);
  const imagesRequested = useSyncExternalStore(
    useCallback(
      (notify) => avatars.subscribe(publicKey, notify),
      [avatars, publicKey],
    ),
    () => avatars.profileImagesRequested(publicKey),
  );
  const [notice, setNotice] = useState("");
  const [conversationRecord, setConversationRecord] = useState<{
    peer: string;
    revision: number;
    privacyRevision: number;
    id: string | null;
  }>();
  const [explicitTab, setSelectedTab] = useState<PersonProfileTab>();
  const tabChoice = explicitTab ?? (morph ? "media" : "posts");
  const mediaScrollPosition = useRef(0);
  const mediaConversation =
    conversationRecord?.peer === publicKey &&
    conversationRecord.revision === sessionRevision &&
    conversationRecord.privacyRevision === privacyRevision &&
    !restricted
      ? conversationRecord.id
      : undefined;
  const mediaGroup =
    lockState.active && !lockState.locked && sessionStatus === "ready"
      ? mediaConversation
      : undefined;
  const hasMediaTab = chatsEnabled && !restricted && !self;
  const hasSocialTab = socialEnabled && !restricted;
  const selectedTab =
    tabChoice === "media"
      ? hasMediaTab
        ? "media"
        : hasSocialTab
          ? "posts"
          : "groups"
      : tabChoice === "posts"
        ? hasSocialTab
          ? "posts"
          : hasMediaTab
            ? "media"
            : "groups"
        : "groups";
  const showingMedia = selectedTab === "media";
  const showingGroups = selectedTab === "groups";
  const showingPosts = selectedTab === "posts";
  const chrome = useProfileChrome(selectedTab, Boolean(banner));
  const socialProfile = useSocialProfileHeader({
    publicKey,
    enabled: hasSocialTab,
    trackInterest: showingPosts && (socialOrigin || explicitTab === "posts"),
  });
  const socialFeed = useMemo(
    () => ({ kind: "profile" as const, public_key: publicKey }),
    [publicKey],
  );

  useEffect(() => {
    let current = true;
    if (restricted) return;
    if (
      !chatsEnabled ||
      !focused ||
      !lockState.active ||
      lockState.locked ||
      sessionStatus !== "ready"
    )
      return () => {
        current = false;
      };
    void marmot
      .existingDirectConversation(publicKey)
      .then((conversation) => {
        if (!current) return;
        const state = lock.getState();
        if (
          !state.active ||
          state.locked ||
          privacy.isBlocked(publicKey) ||
          !chatsEnabled ||
          marmotSession.status() !== "ready" ||
          marmotSession.revision() !== sessionRevision
        ) {
          return;
        }
        setConversationRecord({
          peer: publicKey,
          revision: sessionRevision,
          privacyRevision,
          id: conversation,
        });
      })
      .catch(() => {
        if (current)
          setConversationRecord({
            peer: publicKey,
            revision: sessionRevision,
            privacyRevision,
            id: null,
          });
      });
    return () => {
      current = false;
    };
  }, [
    chatsEnabled,
    focused,
    lock,
    lockState.active,
    lockState.locked,
    privacy,
    privacyRevision,
    publicKey,
    restricted,
    sessionRevision,
    sessionStatus,
    marmotSession,
  ]);

  useFocusEffect(
    useCallback(() => {
      leaving.current = false;
      return () => {
        setIdentityMode(null);
        setContactEdit(undefined);
      };
    }, []),
  );
  useEffect(
    () =>
      lock.subscribe(() => {
        const state = lock.getState();
        if (state.locked || !state.active) {
          setContactEdit(undefined);
          setIdentityMode(null);
        }
      }),
    [lock],
  );
  useEffect(
    () =>
      privacy.blocks.subscribe(() => {
        if (privacy.isBlocked(publicKey)) setContactEdit(undefined);
      }),
    [privacy, publicKey],
  );
  useEffect(() => {
    if (
      !focused ||
      !hint ||
      restricted ||
      lockState.locked ||
      !lockState.active
    )
      return;
    const parsed = parsePublicIdentity(hint);
    if (!parsed || parsed.key !== publicKey || !parsed.relays.length) return;
    const job = new AbortController();
    void profiles
      .refresh(publicKey, parsed.relays, job.signal)
      .catch(() => undefined);
    return () => job.abort();
  }, [
    restricted,
    focused,
    hint,
    lockState.active,
    lockState.locked,
    publicKey,
    profiles,
  ]);

  function write(action: () => void) {
    try {
      action();
      setNotice("");
      return true;
    } catch {
      setNotice(t("security:privacyWriteFailed"));
      return false;
    }
  }

  function saveProfileContact(edit: { kind: "add" | "rename"; name: string }) {
    if (!navigation.isFocused()) return;
    const state = lock.getState();
    if (!state.active || state.locked || privacy.isBlocked(publicKey)) return;

    try {
      const name = edit.name.trim();
      const saved = db.transaction((tx) => {
        const query = contactByKey(tx, publicKey);
        const previous = query.get();
        if (edit.kind === "add" && previous) return null;
        if (edit.kind === "add") {
          saveContact(tx, publicKey, name);
        } else {
          if (!previous) throw new Error("Contact was removed");
          updateContactPreferences(tx, publicKey, { name });
        }
        const row = query.get();
        if (!row) throw new Error("Missing saved contact");
        return row;
      });
      if (!saved) return;
      // Remove the tray in the same render that starts the profile's success effect.
      setContactEdit({
        kind: "saved",
        added: edit.kind === "add",
        commit: { row: saved, previous: observedContact },
      });
    } catch {
      if (edit.kind === "rename") setContactEditorError(true);
      else void dialog.show({ title: t("contacts:saveError"), tone: "error" });
      return;
    }
    Keyboard.dismiss();
    AccessibilityInfo.announceForAccessibility(t("common:saved"));
  }

  if (picking)
    return (
      <Screen>
        <AvatarPicker
          onCancel={() => setPicking(false)}
          onSave={(file) =>
            write(() => {
              avatars.saveOverride(publicKey, file.uri);
              setPicking(false);
            })
          }
        />
      </Screen>
    );

  const back = () => {
    if (leaving.current || !navigation.isFocused()) return;
    if (dismissProfile()) return;
    leaving.current = true;
    if (router.canGoBack()) router.back();
    else router.replace("/people");
  };
  const canManageProfile = focused && lockState.active && !lockState.locked;
  const canRequestImages =
    !restricted &&
    !avatars.autoLoads(publicKey) &&
    !imagesRequested &&
    Boolean(profile?.picture || profile?.banner);

  function openContactEditor() {
    if (!contact || !navigation.isFocused() || privacy.isBlocked(publicKey))
      return;
    setContactEditorError(false);
    setContactEdit({ kind: "rename", name: contact.name });
  }

  function confirmAddContact() {
    void dialog.show({
      title: t("contacts:confirmAdd", { name }),
      actions: [
        { label: t("common:cancel"), tone: "cancel" },
        {
          label: t("contacts:addToContacts"),
          tone: "primary",
          onSelect: () =>
            saveProfileContact({ kind: "add", name: profile?.name ?? "" }),
        },
      ],
    });
  }

  const menu: (ActionMenuProps["actions"][number] & {
    id: string;
    run: () => void;
  })[] = [];
  if (canManageProfile) {
    if (self) {
      menu.push({
        id: "settings",
        icon: "settings",
        image: "gearshape",
        title: t("navigation:settings"),
        run: () => router.push("/settings"),
      });
    }
    if (!self && canRequestImages) {
      menu.push({
        id: "loadImages",
        icon: "download",
        image: "arrow.down.circle",
        title: t("messenger:loadImages"),
        run: () => avatars.requestProfileImages(publicKey),
      });
    }
    if (contact && !self) {
      if (!restricted) {
        menu.push({
          id: "nickname",
          icon: "edit",
          image: "pencil",
          title: t("contacts:changeNickname"),
          run: openContactEditor,
        });
      }
      menu.push({
        id: "favorite",
        icon: "star",
        image: contact.favorite ? "star.slash" : "star",
        title: t(
          contact.favorite ? "contacts:removeFavorite" : "contacts:addFavorite",
        ),
        run: () =>
          write(() =>
            updateContactPreferences(db, publicKey, {
              favorite: !contact.favorite,
            }),
          ),
      });
      if (!restricted) {
        menu.push({
          id: "changePhoto",
          icon: "photo",
          image: "camera",
          title: t("settings:photoChange"),
          run: () => setPicking(true),
        });
        if (avatars.hasOverride(publicKey)) {
          menu.push({
            id: "removePhoto",
            icon: "trash",
            image: "trash",
            title: t("settings:photoRemove"),
            run: () => write(() => avatars.saveOverride(publicKey, null)),
          });
        }
      }
    }
    if (!self && !block.disabled) {
      menu.push({
        id: "block",
        icon: block.blocked ? "check" : "warning",
        image: block.blocked ? "checkmark.shield" : "hand.raised",
        title: block.label,
        attributes: { destructive: !block.blocked },
        run: block.onPress,
      });
    }
    if (!self)
      for (const action of socialModeration.actions) {
        if (!action.id) continue;
        menu.push({
          ...action,
          id: action.id,
          run: () => socialModeration.onSelect(action.id),
        });
      }
    if (contact && !self) {
      menu.push({
        id: "removeContact",
        icon: "trash",
        image: "person.crop.circle.badge.minus",
        title: t("messenger:removePerson"),
        attributes: { destructive: true },
        run: () =>
          void dialog.show({
            title: t("messenger:removePerson"),
            dismissible: false,
            actions: [
              { label: t("common:cancel"), tone: "cancel" },
              {
                label: t("messenger:removePerson"),
                tone: "danger",
                onSelect: () => write(() => removeContact(db, publicKey)),
              },
            ],
          }),
      });
    }
  }
  if (menu.length > 0) {
    menu.unshift({
      id: "identity",
      icon: "qr",
      image: "person.text.rectangle",
      title: t("contacts:identityDetails"),
      run: () => setIdentityMode("details"),
    });
  }
  const tabs: ProfileTab<PersonProfileTab>[] = [];
  if (hasSocialTab)
    tabs.push({ key: "posts", label: t("social:profilePosts") });
  if (hasMediaTab)
    tabs.push({ key: "media", label: t("messages:marmot.shortcutMedia") });
  tabs.push({ key: "groups", label: t("contacts:groupsTab") });

  const command = (
    icon: Extract<ProfileAction, { kind: "command" }>["icon"],
    label: string,
    run: () => void,
  ): ProfileAction => ({
    kind: "command",
    icon,
    label,
    run: () => {
      const state = lock.getState();
      if (navigation.isFocused() && state.active && !state.locked) run();
    },
  });
  const canReachPeer = !self && !restricted;
  const message =
    canReachPeer && chatsEnabled
      ? command("chat", t("contacts:message"), () => {
          if (!privacy.isBlocked(publicKey))
            router.push({
              pathname: "/chat/[key]",
              params: { key: publicKey },
            });
        })
      : undefined;
  const call =
    canReachPeer && callsEnabled
      ? command("phone", t("messenger:voice"), () => {
          if (!privacy.isBlocked(publicKey))
            router.push({
              pathname: "/call/[key]",
              params: { key: publicKey },
            });
        })
      : undefined;
  const add =
    canReachPeer && !contact
      ? command("addPerson", t("contacts:addToContacts"), confirmAddContact)
      : undefined;
  const follow: ProfileAction | undefined =
    canReachPeer && hasSocialTab && socialProfile.session?.account !== publicKey
      ? socialProfile.relationship
        ? { kind: "follow" }
        : socialProfile.loading
          ? { kind: "followLoading" }
          : undefined
      : undefined;

  let primary: ProfileAction | undefined;
  let secondary: ProfileAction[];
  if (self) {
    primary = command("edit", t("settings:editProfile"), () =>
      router.push("/settings/edit-profile"),
    );
    secondary = [
      command("forward", t("contacts:shareProfile"), () => {
        void Share.share({ message: `nostr:${address}` }).catch(() => {
          setNotice(t("contacts:unavailable"));
        });
      }),
    ];
  } else {
    const ordered = contact
      ? [message, follow, call]
      : [follow, message, call, add];
    [primary, ...secondary] = ordered.filter((action) => action !== undefined);
  }

  const hasName = Boolean(contact?.name || profile?.name);
  function renderOverview(tab: PersonProfileTab) {
    const active = selectedTab === tab;
    return (
      <>
        <ProfileOverview
          publicKey={publicKey}
          name={name}
          hasName={hasName}
          publicName={contact?.name ? profile?.name : undefined}
          handle={profile?.handle}
          photo={photo}
          banner={banner}
          bannerHeight={chrome.bannerHeight}
          nip05={profile?.nip05}
          verified={verified}
          bot={profile?.bot}
          morph={morph}
          active={active}
          about={profile?.about?.trim()}
          website={profile?.website}
          bioExpanded={bioExpanded}
          onToggleBio={() => setBioExpanded(!bioExpanded)}
          onLayout={chrome[tab].onOverviewLayout}
          onNameLayout={chrome[tab].onNameLayout}
          nameMotion={chrome[tab].nameMotion}
          avatarMotion={chrome[tab].avatarMotion}
          onIdentity={() => setIdentityMode("details")}
          onLinkError={() => setNotice(t("contacts:unavailable"))}
          onPhoto={
            photo
              ? () =>
                  router.push({
                    pathname: "/profile-photo/[key]",
                    params: { key: publicKey, origin: `avatar:${publicKey}` },
                  })
              : undefined
          }
          actions={
            <ProfileActionGroup
              primary={primary}
              secondary={secondary}
              active={active && canManageProfile}
            />
          }
        >
          {hasSocialTab && (
            <SocialProfileHeader
              publicKey={publicKey}
              profile={socialProfile}
              active={active}
            />
          )}
          {callsEnabled && !restricted && !self && (
            <PersonCallHistory publicKey={publicKey} />
          )}
          {notice && <Ink accessibilityLiveRegion="polite">{notice}</Ink>}
        </ProfileOverview>
        <View style={{ height: chrome.tabHeight }} />
      </>
    );
  }

  return (
    <Screen scroll={false} topInset>
      <SocialFollowScope
        publicKey={publicKey}
        following={socialProfile.relationship?.follows ?? null}
        active={canManageProfile && follow?.kind === "follow"}
      >
        <ProfileChrome
          chrome={chrome}
          name={name}
          hasName={hasName}
          publicKey={publicKey}
          photo={photo}
          tabs={tabs}
          tab={selectedTab}
          onTabChange={setSelectedTab}
          onBack={sharedBack ? undefined : back}
          onQr={() => setIdentityMode("qr")}
          menu={menu.map(({ run, ...action }) => action)}
          onMenu={(id) => {
            const state = lock.getState();
            if (navigation.isFocused() && state.active && !state.locked)
              menu.find((action) => action.id === id)?.run();
          }}
          primary={primary}
          active={canManageProfile}
        >
          <ProfilePage active={showingGroups}>
            <Animated.ScrollView
              style={styles.pages}
              keyboardShouldPersistTaps="handled"
              keyboardDismissMode="on-drag"
              onScroll={chrome.groups.onScroll}
              scrollEventThrottle={16}
              alwaysBounceVertical={false}
              showsVerticalScrollIndicator={false}
            >
              {renderOverview("groups")}
              <View style={styles.body}>
                {chatsEnabled && !restricted && canManageProfile && (
                  <PersonGroups publicKey={publicKey} />
                )}
                {showingGroups && (!chatsEnabled || restricted) && (
                  <QuietState icon="people" title={t("common:unavailable")} />
                )}
              </View>
            </Animated.ScrollView>
          </ProfilePage>
          {hasMediaTab && (
            <ProfilePage active={showingMedia}>
              <SharedMediaLibrary
                scope={{ kind: "direct", group: mediaGroup }}
                header={renderOverview("media")}
                onAnimatedScroll={chrome.media.onScroll}
                scrollPositionRef={mediaScrollPosition}
                active={showingMedia && focused}
                showLoadingPlaceholder={false}
                stickyControls={false}
              />
            </ProfilePage>
          )}
          {hasSocialTab && (
            <ProfilePage active={showingPosts}>
              <SocialFeed
                feed={socialFeed}
                active={showingPosts && focused && !restricted}
                keepWarm={canManageProfile && !restricted}
                onAnimatedScroll={chrome.posts.onScroll}
                header={renderOverview("posts")}
              />
            </ProfilePage>
          )}
        </ProfileChrome>
      </SocialFollowScope>
      {contactEdit?.kind !== "saved" && (
        <GlassSheet
          open={
            focused &&
            lockState.active &&
            !restricted &&
            !lockState.locked &&
            !!contactEditor
          }
          onOpenChange={(open) => {
            if (!open) setContactEdit(undefined);
          }}
        >
          <GlassSheetContent>
            {contactEditor && (
              <>
                <GlassSheetTitle>
                  {t("contacts:changeNickname")}
                </GlassSheetTitle>
                <GlassInput
                  label={t("contacts:nickname")}
                  value={contactEditor.name}
                  onChangeText={(name) => {
                    setContactEdit({ ...contactEditor, name });
                    setContactEditorError(false);
                  }}
                  maxLength={128}
                />
                {contactEditorError && (
                  <Ink
                    accessibilityRole="alert"
                    accessibilityLiveRegion="polite"
                  >
                    {t("contacts:saveError")}
                  </Ink>
                )}
                <Action
                  size="lg"
                  onPress={() => saveProfileContact(contactEditor)}
                >
                  {t("common:save")}
                </Action>
              </>
            )}
          </GlassSheetContent>
        </GlassSheet>
      )}
      <ProfileIdentitySheet
        address={address}
        nip05={profile?.nip05}
        verified={verified}
        mode={canManageProfile ? identityMode : null}
        onChange={setIdentityMode}
      />
      {focused &&
        !reduceMotion &&
        !reduceTransparency &&
        contactEdit?.kind === "saved" &&
        contactEdit.added && <AuraLift scope="profile" />}
    </Screen>
  );
}

function ProfilePage({
  active,
  children,
}: {
  active: boolean;
  children: ReactNode;
}) {
  return (
    <View
      pointerEvents={active ? "auto" : "none"}
      accessibilityElementsHidden={!active}
      importantForAccessibility={active ? "auto" : "no-hide-descendants"}
      style={[styles.page, !active && styles.hiddenPage]}
    >
      {children}
    </View>
  );
}

const styles = StyleSheet.create(({ space }) => ({
  body: {
    gap: space.lg,
    paddingHorizontal: space.md,
    paddingTop: space.md,
    paddingBottom: space.xxl,
  },
  page: { ...StyleSheet.absoluteFill },
  hiddenPage: { opacity: 0 },
  pages: { flex: 1 },
}));
