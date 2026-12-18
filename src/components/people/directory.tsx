import { CircularList } from "@/components/ui/molecules/circular-list";
import Transition from "react-native-screen-transitions";
import { useMinimizeOnScroll } from "@/components/navigation/dock-motion";
import {
  router,
  useFocusEffect,
  useIsFocused,
  useLocalSearchParams,
} from "expo-router";
import {
  useCallback,
  useDeferredValue,
  useEffect,
  useLayoutEffect,
  useMemo,
  useState,
  useSyncExternalStore,
} from "react";
import { useTranslation } from "react-i18next";
import { Keyboard, View, useWindowDimensions } from "react-native";
import { StyleSheet } from "react-native-unistyles";
import Animated from "react-native-reanimated";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { CallHistory } from "@/components/calls/call-history";
import { GlassSheet } from "@/components/glassyui/glass-sheet";
import { useTabFabVisibility } from "@/components/navigation/tab-fab-visibility";
import { useIdentitySheet } from "./identity-sheet";
import {
  GlassSegmentedControl,
  GlassSegmentedControlItem,
} from "@/components/glassyui/glass-segmented-control";
import {
  Empty,
  Action,
  Icon,
  Ink,
  Row,
  Search,
  Screen,
  tapFeedback,
} from "@/components/ui/kit";
import {
  Shimmer,
  useShimmerProgress,
} from "@/components/ui/molecules/Shimmer/Shimmer";
import { useAvatar, useAvatarVisibility } from "@/core/avatars/use-avatar";
import { IllustratedEmptyState } from "@/components/ui/illustrated-empty-state";
import { CompactHeader } from "@/components/ui/messenger-ui";
import { useTabBarClearance } from "@/components/ui/tab-bar-insets";
import {
  availableContacts,
  matchesContact,
} from "@/core/profiles/contact-search";
import { LoadingSkeleton } from "@/components/ui/loading-skeleton";
import { contactByKey, updateContactPreferences } from "@/db/queries";
import { useContacts } from "@/db/contacts";
import { directionFor, namespaces, resolveLanguage } from "@/i18n";
import {
  useChatsEnabled,
  useFeatureNavigation,
  useLocal,
} from "@/services/local-context";
import { useAppPreferences } from "@/stores/preferences";
import { space, useTheme } from "@/theme";
import { ContactCardArtwork } from "./contact-card-artwork";
import { PersonAvatar } from "./person-avatar";
import { usePublicProfile } from "./use-person";
import { useContactRemoval } from "./contact-removal";

type PersonItem = {
  contact: SavedContact;
  separated?: boolean;
};
type SavedContact = ReturnType<typeof useContacts>[number];
type DirectoryItem = PersonItem | { carousel: true };

export function PeopleDirectory() {
  const onScroll = useMinimizeOnScroll();
  const dockClearance = useTabBarClearance();
  const { t, i18n } = useTranslation(namespaces);
  const { colors } = useTheme();
  const showIdentitySheet = useIdentitySheet();
  const setPeopleVisible = useTabFabVisibility()?.setPeopleVisible;
  const favoritesDisplay = useAppPreferences((state) => state.favoritesDisplay);
  const { callsInsidePeople } = useFeatureNavigation();
  const params = useLocalSearchParams<{ section?: string }>();
  const showCalls = callsInsidePeople && params.section === "calls";
  const section = showCalls ? "calls" : "contacts";
  const { db, lock, privacy, profiles } = useLocal();
  const contacts = useContacts();
  const enabled = useChatsEnabled();
  const focused = useIsFocused() && !showCalls;
  const lockState = useSyncExternalStore(lock.subscribe, lock.getState);
  const blocks = useSyncExternalStore(
    privacy.blocks.subscribe,
    privacy.blocks.snapshot,
  );
  const [query, setQuery] = useState("");
  const [carouselVisible, setCarouselVisible] = useState(false);
  const [contactMenu, setContactMenu] = useState<string>();
  const [contactActionError, setContactActionError] = useState(false);
  useFocusEffect(useCallback(() => () => setContactMenu(undefined), []));
  useEffect(
    () =>
      lock.subscribe(() => {
        const state = lock.getState();
        if (state.locked || !state.active) setContactMenu(undefined);
      }),
    [lock],
  );
  const term = useDeferredValue(query.trim().toLowerCase());
  const local = useMemo(
    () =>
      blocks.status === "ready" ? availableContacts(contacts, blocks.keys) : [],
    [blocks, contacts],
  );
  const hasContacts = local.length > 0;
  useLayoutEffect(() => {
    setPeopleVisible?.(hasContacts);
  }, [hasContacts, setPeopleVisible]);
  const filtered = term
    ? local.filter((row) =>
        matchesContact(row, term, profiles.profile(row.publicKey)),
      )
    : local;
  const favorites = term ? [] : filtered.filter(({ favorite }) => favorite);
  const savedPeople = term
    ? filtered
    : filtered.filter(({ favorite }) => !favorite);
  const listFavorites = favorites.length > 0 && favoritesDisplay === "boring";
  const items: DirectoryItem[] = [
    ...(favorites.length
      ? favoritesDisplay === "cool"
        ? [{ carousel: true } as const]
        : favorites.map((contact) => ({ contact }))
      : []),
    ...savedPeople.map((contact, index) => ({
      contact,
      separated: listFavorites && index === 0,
    })),
  ];
  const { onViewableItemsChanged: onDirectoryViewable, viewabilityConfig } =
    useAvatarVisibility<DirectoryItem>(
      (item) => ("contact" in item ? item.contact.publicKey : ""),
      focused,
    );
  const toggleDirectoryVisibility = useCallback(
    (event: Parameters<typeof onDirectoryViewable>[0]) => {
      onDirectoryViewable(event);
      setCarouselVisible(
        event.viewableItems.some(
          ({ item, isViewable }) => isViewable && "carousel" in item,
        ),
      );
    },
    [onDirectoryViewable, setCarouselVisible],
  );
  const rtl = directionFor(resolveLanguage(i18n.resolvedLanguage)) === "rtl";
  const menuContact = local.find((row) => row.publicKey === contactMenu);
  const menuName =
    menuContact &&
    (menuContact.name.trim() ||
      profiles.profile(menuContact.publicKey)?.name ||
      t("contacts:unnamed"));
  const menuOpen =
    focused && lockState.active && !lockState.locked && !!menuContact;

  function openContactMenu(key: string) {
    if (!local.some((row) => row.publicKey === key)) return;
    tapFeedback();
    Keyboard.dismiss();
    setContactActionError(false);
    setContactMenu(key);
  }

  function applyContactAction(action: "favorite" | "message") {
    if (!menuContact) return;
    const key = menuContact.publicKey;
    const state = lock.getState();
    if (state.locked || !state.active || privacy.isBlocked(key)) {
      setContactMenu(undefined);
      return;
    }
    try {
      if (action === "message") {
        if (enabled && contactByKey(db, key).get()) {
          setContactMenu(undefined);
          router.push({ pathname: "/chat/[key]", params: { key } });
        }
        return;
      }
      db.transaction((tx) => {
        const saved = contactByKey(tx, key).get();
        if (!saved) return;
        updateContactPreferences(tx, key, { favorite: !saved.favorite });
      });
      setContactMenu(undefined);
    } catch {
      setContactActionError(true);
    }
  }

  return (
    <Screen tab scroll={false}>
      <View style={styles.header}>
        <CompactHeader title={t("messenger:people")} />
        {callsInsidePeople && (
          <GlassSegmentedControl
            value={section}
            onValueChange={(next) => {
              if (next !== "contacts" && next !== "calls") return;
              if (next === "calls") Keyboard.dismiss();
              tapFeedback();
              router.setParams({ section: next });
            }}
          >
            <GlassSegmentedControlItem value="contacts">
              {t("navigation:contacts")}
            </GlassSegmentedControlItem>
            <GlassSegmentedControlItem value="calls">
              {t("navigation:calls")}
            </GlassSegmentedControlItem>
          </GlassSegmentedControl>
        )}
      </View>
      <View style={styles.body}>
        <View
          style={[styles.contacts, showCalls && styles.hidden]}
          pointerEvents={showCalls ? "none" : "auto"}
          accessibilityElementsHidden={showCalls}
          importantForAccessibility={showCalls ? "no-hide-descendants" : "auto"}
        >
          {(hasContacts || query.length > 0) && (
            <View style={styles.search}>
              <Search
                accessibilityLabel={t("contacts:search")}
                compact
                placeholder={t("contacts:search")}
                value={query}
                onChangeText={setQuery}
                autoCapitalize="none"
                autoCorrect={false}
                maxLength={1024}
              />
            </View>
          )}
          <Animated.FlatList
            data={items}
            viewabilityConfig={viewabilityConfig}
            onViewableItemsChanged={toggleDirectoryVisibility}
            keyExtractor={(item) =>
              "contact" in item ? item.contact.publicKey : "favorites-carousel"
            }
            renderItem={({ item }) =>
              "contact" in item ? (
                <PersonRow {...item} onContactActions={openContactMenu} />
              ) : (
                <FavoriteCarousel
                  favorites={favorites}
                  visible={focused && carouselVisible}
                  rtl={rtl}
                  onContactActions={openContactMenu}
                />
              )
            }
            keyboardShouldPersistTaps="handled"
            keyboardDismissMode="on-drag"
            onScroll={onScroll}
            scrollEventThrottle={16}
            contentContainerStyle={[
              styles.list,
              items.length === 0 && !term && styles.emptyList,
              {
                paddingBottom:
                  dockClearance + (items.length === 0 && !term ? space.sm : 72),
              },
            ]}
            ListEmptyComponent={
              blocks.status === "unavailable" ? (
                <View style={styles.header}>
                  <Ink accessibilityRole="alert">
                    {t("security:blockedUnavailable")}
                  </Ink>
                  <Action onPress={privacy.blocks.retry}>
                    {t("common:retry")}
                  </Action>
                </View>
              ) : blocks.status === "loading" ? (
                <LoadingSkeleton
                  label={t("security:loadingBlocked")}
                  layout="person"
                />
              ) : term ? (
                <Empty
                  compact
                  icon="search"
                  title={t("contacts:noResults")}
                  detail={t("contacts:searchHint")}
                />
              ) : (
                <IllustratedEmptyState
                  artwork={<ContactCardArtwork />}
                  title={t("contacts:empty")}
                  detail={t("contacts:emptyHint")}
                >
                  <View style={styles.firstActions}>
                    <Action
                      variant="prominent"
                      onPress={() => showIdentitySheet("addContact")}
                    >
                      <Icon
                        name="addPerson"
                        color={colors.outgoingInk}
                        size={20}
                      />
                      {t("navigation:addContact")}
                    </Action>
                    <Action
                      variant="soft"
                      onPress={() => showIdentitySheet("scan")}
                    >
                      <Icon name="qr" color={colors.text} size={20} />
                      {t("contacts:scanQr")}
                    </Action>
                  </View>
                </IllustratedEmptyState>
              )
            }
          />
        </View>
        {showCalls && <CallHistory onScroll={onScroll} />}
      </View>
      <GlassSheet
        title={menuName ?? t("contacts:contactActions")}
        open={menuOpen}
        onOpenChange={(open) => {
          if (!open) setContactMenu(undefined);
        }}
      >
        {menuContact ? (
          <>
            {enabled && (
              <Row
                leading={<Icon name="chat" />}
                title={t("contacts:message")}
                onPress={() => applyContactAction("message")}
              />
            )}
            <Row
              leading={<Icon name="favorite" />}
              title={t(
                menuContact.favorite
                  ? "contacts:removeFavorite"
                  : "contacts:addFavorite",
              )}
              onPress={() => applyContactAction("favorite")}
            />
            <RemoveContactRow
              publicKey={menuContact.publicKey}
              name={menuName || t("contacts:unnamed")}
              removed={() => setContactMenu(undefined)}
            />
          </>
        ) : null}
        {contactActionError && (
          <Ink accessibilityRole="alert" accessibilityLiveRegion="polite">
            {t("security:privacyWriteFailed")}
          </Ink>
        )}
      </GlassSheet>
    </Screen>
  );
}

// Render inside the tray's native window so its confirmation owns Android Back.
function RemoveContactRow({
  publicKey,
  name,
  removed,
}: {
  publicKey: string;
  name: string;
  removed: () => void;
}) {
  const { t } = useTranslation("messenger");
  const { colors } = useTheme();
  const confirm = useContactRemoval();
  return (
    <Row
      leading={<Icon name="trash" color={colors.danger} />}
      title={t("removePerson")}
      onPress={() => confirm(publicKey, name, removed)}
    />
  );
}

function FavoriteCarousel({
  favorites,
  visible,
  rtl,
  onContactActions,
}: {
  favorites: SavedContact[];
  visible: boolean;
  rtl: boolean;
  onContactActions: (key: string) => void;
}) {
  const { reduceMotion } = useTheme();
  const { width } = useWindowDimensions();
  const insets = useSafeAreaInsets();
  const visibility = useAvatarVisibility<SavedContact>(
    (person) => person.publicKey,
    visible,
  );
  return (
    <CircularList
      key={favorites.length === 1 ? "single" : "multiple"}
      data={favorites}
      initialWidth={width - insets.left - insets.right - space.lg * 2}
      rtl={rtl}
      reduceMotion={reduceMotion}
      keyExtractor={(person) => person.publicKey}
      {...visibility}
      renderItem={(person) => (
        <PersonRow
          contact={person}
          tile
          lookUpName={visible}
          onContactActions={onContactActions}
        />
      )}
    />
  );
}

function PersonRow({
  separated,
  contact,
  lookUpName = false,
  onContactActions,
  tile = false,
}: PersonItem & {
  lookUpName?: boolean;
  onContactActions: (key: string) => void;
  tile?: boolean;
}) {
  const { t } = useTranslation(namespaces);
  const { publicKey } = contact;
  const profile = usePublicProfile(publicKey);
  const photo = useAvatar(publicKey, false);
  const knownName = contact.name.trim() || profile?.name;
  const name = knownName || t("contacts:unnamed");
  return (
    <Transition.Boundary
      id={`person:${publicKey}`}
      style={[
        tile ? styles.tile : styles.row,
        separated && styles.sectionSeparated,
      ]}
      accessibilityRole="button"
      accessibilityLabel={t("contacts:openProfile", { name })}
      onLongPress={() => onContactActions(publicKey)}
      accessibilityActions={[
        { name: "longpress", label: t("contacts:contactActions") },
      ]}
      onAccessibilityAction={(event) => {
        if (event.nativeEvent.actionName === "longpress")
          onContactActions(publicKey);
      }}
      onPress={() => {
        tapFeedback();
        router.push({
          pathname: "/person/[key]",
          params: {
            key: publicKey,
            origin: `person:${publicKey}`,
          },
        });
      }}
    >
      <Transition.Boundary.Target>
        <PersonAvatar
          publicKey={publicKey}
          name={name}
          photo={photo}
          hasName={Boolean(knownName)}
          size={tile ? "lg" : "md"}
        />
      </Transition.Boundary.Target>
      {tile ? (
        !knownName && !profile && lookUpName ? (
          <PendingFavoriteName fallback={name} />
        ) : (
          <Ink kind="caption" numberOfLines={2} style={styles.tileLabel}>
            {name}
          </Ink>
        )
      ) : (
        <>
          <View style={styles.info}>
            <Ink kind="rowTitle" numberOfLines={1}>
              {name}
            </Ink>
            {contact.name && profile?.name && profile.name !== name && (
              <Ink kind="caption" numberOfLines={1} muted>
                {profile.name}
              </Ink>
            )}
          </View>
          {contact.favorite && <Icon name="favorite" size={17} />}
        </>
      )}
    </Transition.Boundary>
  );
}
function PendingFavoriteName({ fallback }: { fallback: string }) {
  const { colors, reduceMotion } = useTheme();
  const [waiting, setWaiting] = useState(true);
  const progress = useShimmerProgress(waiting && !reduceMotion);
  useEffect(() => {
    const timer = setTimeout(() => setWaiting(false), 2000);
    return () => clearTimeout(timer);
  }, []);
  return waiting ? (
    <View
      style={styles.pendingLabel}
      accessible={false}
      importantForAccessibility="no-hide-descendants"
    >
      <Shimmer
        background={colors.line}
        highlight={colors.selected}
        progress={reduceMotion ? undefined : progress}
        rtl={false}
        style={styles.pendingLine}
      />
    </View>
  ) : (
    <Ink kind="caption" numberOfLines={2} style={styles.tileLabel}>
      {fallback}
    </Ink>
  );
}

const styles = StyleSheet.create({
  header: {
    paddingHorizontal: space.lg,
    paddingBottom: space.sm,
    gap: space.sm,
  },
  body: { flex: 1 },
  firstActions: {
    alignItems: "center",
    flexDirection: "row",
    flexWrap: "wrap",
    justifyContent: "center",
    gap: space.sm,
  },
  contacts: { ...StyleSheet.absoluteFill },
  hidden: { opacity: 0 },
  search: { paddingHorizontal: space.lg, paddingBottom: space.sm },
  list: {
    paddingHorizontal: space.lg,
    paddingTop: space.sm,
  },
  emptyList: { flexGrow: 1 },
  row: {
    flexDirection: "row",
    alignItems: "center",
    gap: space.md,
    minHeight: 57,
    paddingVertical: space.sm,
  },
  info: { flex: 1 },
  tile: { alignItems: "center", gap: space.xs, paddingHorizontal: space.xs },
  tileLabel: { textAlign: "center" },
  pendingLabel: { minHeight: 18, justifyContent: "center" },
  pendingLine: { width: 56, height: 10, borderRadius: 8 },
  sectionSeparated: { marginTop: space.sm },
});
