import { LegendList } from "@legendapp/list/react-native";
import { useIsFocused } from "expo-router";
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { Pressable, ScrollView, View } from "react-native";
import { StyleSheet } from "react-native-unistyles";
import { useTranslation } from "react-i18next";
import { Avatar, Icon, Ink, Search } from "@/components/ui/kit";
import { CompactAction, QuietState } from "@/components/ui/messenger-ui";
import { PreferenceToggle } from "@/components/ui/list-group";
import { useDialog } from "@/components/ui/dialog";
import {
  postItemType,
  postViewability,
  SocialListPost,
  SocialListPostScope,
} from "@/components/social/list-post";
import { SocialEmptyState } from "@/components/social/empty-state";
import { useSocialNavigation } from "@/components/social/navigation";
import {
  browseSocial,
  type SocialDiscoveryResult,
  type SocialListInventory,
  type SocialNotificationPage,
  type SocialProfileView,
  type SocialSearchResult,
  type SocialSessionHandle,
} from "@/core/social/native";
import {
  useSocialConnectivity,
  useSocialRelays,
  useSocialSession,
} from "@/components/social/use-window";
import { SocialFollowButton } from "@/components/social/interactions";
import { useSocialPersonalizationDwell } from "./use-personalization-dwell";
import {
  socialAction,
  type SocialPersonalizationStatus,
} from "@/core/social/mutations";

type ProfileSummary = SocialProfileView["profile"];
type NotificationRecord = SocialNotificationPage["notifications"][number];
type SocialListSummary = SocialListInventory["lists"][number];
type LibraryItem =
  { kind: "list"; list: SocialListSummary } | { kind: "relay"; url: string };
type SearchScreenState = {
  generation: string | undefined;
  query: string;
  submitted: { text: string; token: number };
  remoteConsent: boolean;
  result: SocialSearchResult | null;
  loading: boolean;
  failed: boolean;
};
const emptySubmitted = { text: "", token: 0 };
const searchHitKey = (hit: SocialSearchResult["hits"][number]) =>
  hit.kind === "post"
    ? `post:${hit.post.id}`
    : `profile:${hit.profile.public_key}`;
const notificationKey = (notification: NotificationRecord) => notification.id;
const notificationItemType = () => "notification";
const libraryItemKey = (item: LibraryItem) =>
  item.kind === "list" ? item.list.id : `relay:${item.url}`;
const libraryItemType = (item: LibraryItem) => item.kind;

function emptySearchState(generation: string | undefined): SearchScreenState {
  return {
    generation,
    query: "",
    submitted: { text: "", token: 0 },
    remoteConsent: false,
    result: null,
    loading: false,
    failed: false,
  };
}

function stateForGeneration(
  state: SearchScreenState,
  generation: string | undefined,
) {
  return state.generation === generation ? state : emptySearchState(generation);
}

function displayName(profile: ProfileSummary) {
  return (
    profile.display_name ?? profile.name ?? profile.public_key.slice(0, 12)
  );
}

function notificationLabelKey(kind: NotificationRecord["kind"]) {
  switch (kind) {
    case "mention":
      return "notificationKind.mention";
    case "reply":
      return "notificationKind.reply";
    case "reaction":
      return "notificationKind.reaction";
    case "repost":
      return "notificationKind.repost";
    case "quote":
      return "notificationKind.quote";
    case "follow":
      return "notificationKind.follow";
    case "poll_response":
      return "notificationKind.poll_response";
    default: {
      const exhaustive: never = kind;
      return exhaustive;
    }
  }
}

function BrowseState({
  loading,
  failed,
  scene,
}: {
  loading: boolean;
  failed: boolean;
  scene: "search" | "noResults" | "notifications";
}) {
  const { t } = useTranslation("socialBrowse");
  return loading && !failed ? (
    <QuietState icon="history" title={t("loading")} />
  ) : (
    <SocialEmptyState scene={failed ? "unavailable" : scene} />
  );
}

export function SocialSearchScreen() {
  const { session, status } = useSocialSession();
  const relays = useSocialRelays();
  const { t } = useTranslation("socialBrowse");
  const navigation = useSocialNavigation();
  const focused = useIsFocused();
  const [state, setState] = useState<SearchScreenState>(() =>
    emptySearchState(session?.generation),
  );
  const activeSearch = useRef<AbortController | undefined>(undefined);
  const current =
    session && status === "active" && state.generation === session.generation
      ? state
      : undefined;
  const query = current?.query ?? "";
  const submitted = current?.submitted ?? emptySubmitted;
  const remoteConsent = current?.remoteConsent ?? false;
  const result = current?.result ?? null;
  const loading = current?.loading ?? false;
  const failed = current?.failed ?? status === "failed";
  const postScope = useMemo(
    () => ({
      active: focused,
      recordReading: true,
      session,
      onTarget: navigation.onTarget,
      onProfile: navigation.onProfile,
      onHashtag: navigation.onHashtag,
      openLink: navigation.openLink,
    }),
    [focused, navigation, session],
  );
  const renderHit = useCallback(
    ({ item: hit }: { item: SocialSearchResult["hits"][number] }) =>
      hit.kind === "post" ? (
        <SocialListPost itemKey={searchHitKey(hit)} post={hit.post} />
      ) : (
        <ProfileResult
          profile={hit.profile}
          onPress={() => navigation.onProfile(hit.profile.public_key)}
        />
      ),
    [navigation],
  );
  const hitType = useCallback(
    (hit: SocialSearchResult["hits"][number]) =>
      hit.kind === "post" ? postItemType(hit.post) : "profile",
    [],
  );

  useEffect(() => {
    const text = submitted.text.trim();
    if (
      !session ||
      status !== "active" ||
      state.generation !== session.generation ||
      !focused ||
      !text ||
      result
    )
      return;
    const generation = session.generation;
    const requestToken = submitted.token;
    const controller = new AbortController();
    activeSearch.current = controller;
    const timer = setTimeout(() => {
      setState((currentState) =>
        currentState.generation === generation
          ? { ...currentState, loading: true, failed: false }
          : currentState,
      );
      void browseSocial(
        session,
        {
          kind: "search",
          text,
          scope: "all",
          remote_relays: remoteConsent
            ? relays
                .filter((relay) => relay.read)
                .slice(0, 3)
                .map((relay) => relay.url)
            : [],
        },
        controller.signal,
      )
        .then((value) => {
          if (!controller.signal.aborted)
            setState((currentState) =>
              currentState.generation === generation &&
              currentState.submitted.token === requestToken
                ? { ...currentState, result: value }
                : currentState,
            );
        })
        .catch(() => {
          if (!controller.signal.aborted)
            setState((currentState) =>
              currentState.generation === generation &&
              currentState.submitted.token === requestToken
                ? { ...currentState, failed: true }
                : currentState,
            );
        })
        .finally(() => {
          if (!controller.signal.aborted)
            setState((currentState) =>
              currentState.generation === generation &&
              currentState.submitted.token === requestToken
                ? { ...currentState, loading: false }
                : currentState,
            );
        });
    }, 180);
    return () => {
      clearTimeout(timer);
      controller.abort();
      if (activeSearch.current === controller) activeSearch.current = undefined;
    };
  }, [
    focused,
    relays,
    remoteConsent,
    result,
    session,
    state.generation,
    status,
    submitted,
  ]);

  const search = () => {
    if (!session) return;
    setState((previous) => {
      const currentState = stateForGeneration(previous, session.generation);
      return {
        ...currentState,
        submitted: { text: query, token: currentState.submitted.token + 1 },
        result: null,
        loading: false,
        failed: false,
      };
    });
  };
  const changeQuery = (value: string) => {
    if (value === query) return;
    activeSearch.current?.abort();
    setState((previous) => {
      const currentState = stateForGeneration(previous, session?.generation);
      return {
        ...currentState,
        query: value,
        submitted: { text: "", token: currentState.submitted.token + 1 },
        result: null,
        loading: false,
        failed: false,
      };
    });
  };
  const posts = useMemo(() => result?.hits ?? [], [result]);
  const hasPartialCoverage =
    result !== null &&
    (Object.values(result.local_coverage).some(Boolean) ||
      result.relay_coverage.some((relay) => relay.state !== "complete"));

  return (
    <SocialListPostScope value={postScope}>
      <LegendList
        style={styles.flatList}
        data={posts}
        dataKey={`${session?.generation ?? "inactive"}:${submitted.token}`}
        keyExtractor={searchHitKey}
        getItemType={hitType}
        recycleItems
        renderItem={renderHit}
        extraData={renderHit}
        ListHeaderComponent={
          <View style={styles.screen}>
            <View style={styles.searchRow}>
              <Search
                label={t("searchLabel")}
                autoCapitalize="none"
                autoCorrect={false}
                onChangeText={changeQuery}
                onSubmitEditing={search}
                placeholder={t("searchPlaceholder")}
                returnKeyType="search"
                style={styles.input}
                value={query}
              />
              <CompactAction
                icon="search"
                label={t("searchAction")}
                onPress={search}
                iconOnly
              />
            </View>
            <PreferenceToggle
              title={t("searchConfiguredRelays")}
              detail={t("searchRelayConsentDetail")}
              value={remoteConsent}
              onChange={(value) => {
                setState((previous) => {
                  const currentState = stateForGeneration(
                    previous,
                    session?.generation,
                  );
                  return {
                    ...currentState,
                    remoteConsent: value,
                    submitted: {
                      ...currentState.submitted,
                      token: currentState.submitted.token + 1,
                    },
                    result: null,
                    loading: false,
                    failed: false,
                  };
                });
              }}
            />
            {hasPartialCoverage ? <Ink muted>{t("partialSearch")}</Ink> : null}
          </View>
        }
        ListEmptyComponent={
          <BrowseState
            loading={loading}
            failed={failed || status === "failed"}
            scene={submitted.text ? "noResults" : "search"}
          />
        }
        keyboardShouldPersistTaps="handled"
        viewabilityConfig={postViewability}
        maintainVisibleContentPosition={{ data: true }}
        contentContainerStyle={styles.listContent}
      />
    </SocialListPostScope>
  );
}

function ProfileResult({
  profile,
  onPress,
}: {
  profile: ProfileSummary;
  onPress: () => void;
}) {
  return (
    <Pressable
      accessibilityRole="button"
      onPress={onPress}
      style={styles.profileResult}
    >
      <Avatar
        name={displayName(profile)}
        publicKey={profile.public_key}
        autoLoad={false}
      />
      <View style={styles.profileCopy}>
        <Ink kind="label">{displayName(profile)}</Ink>
        {profile.about ? (
          <Ink muted numberOfLines={2}>
            {profile.about}
          </Ink>
        ) : null}
      </View>
      <Icon name="next" />
    </Pressable>
  );
}

export function SocialProfileHeader({ publicKey }: { publicKey: string }) {
  const { session, status } = useSocialSession();
  const { t } = useTranslation("socialBrowse");
  const navigation = useSocialNavigation();
  const focused = useIsFocused();
  useSocialPersonalizationDwell(
    { kind: "profile", publicKey },
    focused && session?.account !== publicKey,
  );
  const [state, setState] = useState<{
    generation: string;
    publicKey: string;
    view?: SocialProfileView;
    refreshing: boolean;
    failed: boolean;
  }>();
  const refreshedKey = useRef<string | undefined>(undefined);

  useEffect(() => {
    if (!session || status !== "active" || !focused) return;
    const generation = session.generation;
    const requestKey = `${generation}:${publicKey}`;
    const current =
      state?.generation === generation && state.publicKey === publicKey;
    if (current && refreshedKey.current === requestKey) return;
    const controller = new AbortController();
    void (async () => {
      let cached: SocialProfileView | undefined;
      try {
        cached = await browseSocial(
          session,
          { kind: "profile", public_key: publicKey, refresh: false },
          controller.signal,
        );
        if (controller.signal.aborted) return;
        setState({
          generation,
          publicKey,
          view: cached,
          refreshing: true,
          failed: false,
        });
      } catch {
        if (controller.signal.aborted) return;
        setState({ generation, publicKey, refreshing: true, failed: false });
      }
      if (refreshedKey.current === requestKey || controller.signal.aborted)
        return;
      refreshedKey.current = requestKey;
      try {
        const refreshed = await browseSocial(
          session,
          { kind: "profile", public_key: publicKey, refresh: true },
          controller.signal,
        );
        if (!controller.signal.aborted)
          setState({
            generation,
            publicKey,
            view: refreshed,
            refreshing: false,
            failed: false,
          });
      } catch {
        if (!controller.signal.aborted)
          setState((currentState) =>
            currentState?.generation === generation &&
            currentState.publicKey === publicKey
              ? { ...currentState, refreshing: false, failed: true }
              : { generation, publicKey, refreshing: false, failed: true },
          );
      }
    })();
    return () => controller.abort();
  }, [
    focused,
    publicKey,
    session,
    state?.generation,
    state?.publicKey,
    status,
  ]);

  const currentState =
    session &&
    status === "active" &&
    state?.generation === session.generation &&
    state.publicKey === publicKey
      ? state
      : undefined;
  const currentProfile = currentState?.view?.profile;
  const currentRelationship = currentState?.view?.relationship;
  const name = currentProfile
    ? displayName(currentProfile)
    : publicKey.slice(0, 12);
  return (
    <View style={styles.profileHeader}>
      <View style={styles.profileTop}>
        <Avatar name={name} publicKey={publicKey} autoLoad={false} size="lg" />
        <View style={styles.profileCopy}>
          <Ink kind="heading">{name}</Ink>
          {currentProfile?.nip05 ? (
            <Ink muted>
              {t("nip05Unverified", { claim: currentProfile.nip05 })}
            </Ink>
          ) : null}
          {currentRelationship ? (
            <Ink muted>
              {t("connectionSummary", {
                mutuals: currentRelationship.mutual_connections,
              })}
            </Ink>
          ) : null}
        </View>
      </View>
      {currentProfile?.about ? <Ink>{currentProfile.about}</Ink> : null}
      {currentProfile?.website ? (
        <Pressable
          onPress={() => navigation.openLink(currentProfile.website ?? "")}
        >
          <Ink>{currentProfile.website}</Ink>
        </Pressable>
      ) : null}
      {currentRelationship &&
      currentRelationship.public_key !== session?.account ? (
        <SocialFollowButton
          publicKey={publicKey}
          following={currentRelationship.follows}
          active={focused}
        />
      ) : null}
      {currentState?.failed ? (
        <Ink muted>
          {currentProfile ? t("profileRefreshFailed") : t("profileUnavailable")}
        </Ink>
      ) : null}
      {currentState?.view &&
      (currentState.view.relay_coverage.some(
        (item) => item.state !== "complete",
      ) ||
        !currentRelationship?.distance_coverage_complete) ? (
        <Ink muted>{t("partialProfile")}</Ink>
      ) : null}
      {currentState?.refreshing ? (
        <Ink muted>{t(currentProfile ? "profileRefreshing" : "loading")}</Ink>
      ) : null}
      {!currentState && session && status === "active" && focused ? (
        <Ink muted>{t("loading")}</Ink>
      ) : null}
      {status === "failed" && !currentProfile ? (
        <Ink muted>{t("profileUnavailable")}</Ink>
      ) : null}
    </View>
  );
}

export function SocialDiscoveryPreferences({
  focused,
  onChange,
}: {
  focused: boolean;
  onChange: () => void;
}) {
  const { session, status } = useSocialSession();
  const { t } = useTranslation("socialBrowse");
  const dialog = useDialog();
  const [personalization, setPersonalization] =
    useState<SocialPersonalizationStatus>();
  const [personalizationGeneration, setPersonalizationGeneration] =
    useState<string>();
  const [personalizationFailed, setPersonalizationFailed] = useState(false);
  const [personalizationBusy, setPersonalizationBusy] = useState(false);
  const [preferenceAttempt, setPreferenceAttempt] = useState(0);

  useEffect(() => {
    if (!session || status !== "active") return;
    const controller = new AbortController();
    void socialAction(
      session,
      { kind: "personalization_status" },
      controller.signal,
    )
      .then((value) => {
        if (controller.signal.aborted) return;
        setPersonalization(value);
        setPersonalizationGeneration(session.generation);
        setPersonalizationFailed(false);
      })
      .catch(() => {
        if (!controller.signal.aborted) setPersonalizationFailed(true);
      });
    return () => controller.abort();
  }, [preferenceAttempt, session, status]);

  const changePersonalization = async (enabled: boolean) => {
    if (!session || !personalization || personalizationBusy) return;
    setPersonalizationBusy(true);
    setPersonalizationFailed(false);
    try {
      await socialAction(session, { kind: "personalization_enable", enabled });
      setPersonalization({ ...personalization, enabled });
      onChange();
    } catch {
      setPersonalizationFailed(true);
    } finally {
      setPersonalizationBusy(false);
    }
  };

  const resetPersonalization = async () => {
    if (!session || personalizationBusy) return;
    const selected = await dialog.show({
      title: t("resetPersonalizationTitle"),
      message: t("resetPersonalizationDetail"),
      actions: [
        { label: t("cancel"), tone: "cancel" },
        { label: t("resetPersonalization"), tone: "danger" },
      ],
    });
    if (selected !== 1) return;
    setPersonalizationBusy(true);
    setPersonalizationFailed(false);
    try {
      await socialAction(session, { kind: "personalization_reset" });
      const next = await socialAction(session, {
        kind: "personalization_status",
      });
      setPersonalization(next);
      setPersonalizationGeneration(session.generation);
      onChange();
    } catch {
      setPersonalizationFailed(true);
    } finally {
      setPersonalizationBusy(false);
    }
  };

  const currentPersonalization =
    session && personalizationGeneration === session.generation
      ? personalization
      : undefined;
  const openPersonalization = async () => {
    if (!currentPersonalization || personalizationFailed) {
      const selected = await dialog.show({
        title: t("personalizationSettings"),
        message: t("personalizationUnavailable"),
        actions: [
          { label: t("cancel"), tone: "cancel" },
          { label: t("retry") },
        ],
      });
      if (selected === 1) setPreferenceAttempt((value) => value + 1);
      return;
    }
    const nextEnabled = !currentPersonalization.enabled;
    const selected = await dialog.show({
      title: t("personalizationSettings"),
      message: t("personalizationDetail"),
      actions: [
        { label: t("cancel"), tone: "cancel" },
        {
          label: t(
            nextEnabled ? "enablePersonalization" : "disablePersonalization",
          ),
        },
        { label: t("resetPersonalization") },
      ],
    });
    if (selected === 1) await changePersonalization(nextEnabled);
    if (selected === 2) await resetPersonalization();
  };
  return (
    <CompactAction
      icon="filters"
      iconOnly
      label={t("personalizationSettings")}
      disabled={
        !focused ||
        personalizationBusy ||
        (!currentPersonalization && !personalizationFailed)
      }
      onPress={() => void openPersonalization()}
    />
  );
}

export function SocialDiscoveryHeader({
  refreshKey = 0,
}: {
  refreshKey?: number;
}) {
  const { session, status } = useSocialSession();
  const connectivity = useSocialConnectivity();
  const { t } = useTranslation("socialBrowse");
  const navigation = useSocialNavigation();
  const [discovery, setDiscovery] = useState<SocialDiscoveryResult | null>(
    null,
  );
  const [discoveryGeneration, setDiscoveryGeneration] = useState<string>();
  const [failedGeneration, setFailedGeneration] = useState<string>();
  const [retry, setRetry] = useState(0);

  useEffect(() => {
    if (!session || status !== "active") return;
    const controller = new AbortController();
    void browseSocial(session, { kind: "discover" }, controller.signal)
      .then((value) => {
        if (!controller.signal.aborted) {
          setDiscovery(value);
          setDiscoveryGeneration(session.generation);
        }
      })
      .catch(() => {
        if (!controller.signal.aborted) setFailedGeneration(session.generation);
      });
    return () => controller.abort();
  }, [refreshKey, retry, session, status]);

  const currentDiscovery =
    session && status === "active" && discoveryGeneration === session.generation
      ? discovery
      : null;
  const failed =
    status === "failed" ||
    (session !== null && failedGeneration === session.generation);
  const people = (currentDiscovery?.candidates ?? [])
    .flatMap(({ profile }) => {
      const label = profile.display_name?.trim() || profile.name?.trim();
      return label
        ? [
            {
              kind: "profile" as const,
              key: profile.public_key,
              label,
              publicKey: profile.public_key,
            },
          ]
        : [];
    })
    .slice(0, 5);
  const topics = currentDiscovery?.topics ?? [];
  const communities = currentDiscovery?.communities ?? [];
  const suggestions = [
    ...people,
    ...topics.map(({ hashtag }) => ({
      kind: "topic" as const,
      key: hashtag,
      label: `#${hashtag}`,
      hashtag,
    })),
    ...communities.map(({ coordinate, name }) => ({
      kind: "community" as const,
      key: coordinate,
      label: name,
      coordinate,
    })),
  ];
  if (
    !suggestions.length &&
    !failed &&
    !currentDiscovery &&
    connectivity !== "offline" &&
    connectivity !== "disabled"
  )
    return null;
  return (
    <View style={styles.discovery}>
      {failed ? (
        <View style={styles.discoveryFailure}>
          <Ink muted>{t("unavailable")}</Ink>
          {session && status === "active" ? (
            <CompactAction
              icon="refresh"
              label={t("retry")}
              onPress={() => setRetry((value) => value + 1)}
            />
          ) : null}
        </View>
      ) : null}
      {connectivity === "offline" ? (
        <Ink kind="caption" muted>
          {t("offlineDiscovery")}
        </Ink>
      ) : null}
      {connectivity === "disabled" ? (
        <Ink kind="caption" muted>
          {t("discoveryRelaysDisabled")}
        </Ink>
      ) : null}
      {suggestions.length ? (
        <View style={styles.suggestions}>
          <Ink kind="caption" muted>
            {t("discoverSuggestions")}
          </Ink>
          <ScrollView
            horizontal
            showsHorizontalScrollIndicator={false}
            contentContainerStyle={styles.discoveryShelf}
          >
            {suggestions.map((suggestion) => {
              const icon =
                suggestion.kind === "profile"
                  ? "person"
                  : suggestion.kind === "topic"
                    ? "hashtag"
                    : "people";
              const onPress = () => {
                switch (suggestion.kind) {
                  case "profile":
                    navigation.onProfile(suggestion.publicKey);
                    break;
                  case "topic":
                    navigation.onHashtag(suggestion.hashtag);
                    break;
                  case "community":
                    navigation.openFeed(
                      { kind: "community", coordinate: suggestion.coordinate },
                      suggestion.label,
                    );
                    break;
                }
              };
              return (
                <Pressable
                  key={`${suggestion.kind}:${suggestion.key}`}
                  accessibilityRole="button"
                  accessibilityLabel={suggestion.label}
                  onPress={onPress}
                  style={styles.discoveryCard}
                >
                  {suggestion.kind === "profile" ? (
                    <Avatar
                      name={suggestion.label}
                      publicKey={suggestion.publicKey}
                      size="sm"
                      autoLoad={false}
                    />
                  ) : (
                    <Icon name={icon} />
                  )}
                  <View style={styles.discoveryCardCopy}>
                    <Ink kind="label" numberOfLines={1}>
                      {suggestion.label}
                    </Ink>
                    <Ink kind="caption" muted>
                      {t(`suggestionKind.${suggestion.kind}`)}
                    </Ink>
                  </View>
                </Pressable>
              );
            })}
          </ScrollView>
        </View>
      ) : null}
      {currentDiscovery && connectivity === "online" && !suggestions.length ? (
        <Ink muted>{t("noDiscoveries")}</Ink>
      ) : null}
    </View>
  );
}

export function SocialNotificationsScreen() {
  const { session, status } = useSocialSession();
  const { t, i18n } = useTranslation("socialBrowse");
  const navigation = useSocialNavigation();
  const focused = useIsFocused();
  const dateFormatter = useMemo(
    () => new Intl.DateTimeFormat(i18n.language, { dateStyle: "medium" }),
    [i18n.language],
  );
  const [page, setPage] = useState<SocialNotificationPage | null>(null);
  const [failedGeneration, setFailedGeneration] = useState<string>();
  const [loading, setLoading] = useState(false);
  const pagination = useRef<AbortController | undefined>(undefined);
  const [pageGeneration, setPageGeneration] = useState<string>();
  const pageGenerationRef = useRef<string | undefined>(undefined);

  useEffect(() => {
    pageGenerationRef.current = pageGeneration;
  }, [pageGeneration]);

  const load = useCallback(
    async (
      active: SocialSessionHandle,
      cursor: string | null,
      signal: AbortSignal,
      preserve = false,
    ): Promise<SocialNotificationPage | undefined> => {
      setLoading(true);
      try {
        const value: SocialNotificationPage = await browseSocial(
          active,
          { kind: "notifications", cursor },
          signal,
        );
        if (!signal.aborted) {
          setFailedGeneration((generation) =>
            generation === active.generation ? undefined : generation,
          );
          setPageGeneration(active.generation);
          setPage((current) => {
            if (!current) return value;
            const unique = new Map<string, NotificationRecord>();
            const candidates =
              cursor || preserve
                ? [...value.notifications, ...current.notifications]
                : value.notifications;
            for (const notification of candidates) {
              const previous = unique.get(notification.id);
              unique.set(
                notification.id,
                previous
                  ? {
                      ...notification,
                      read: previous.read || notification.read,
                    }
                  : notification,
              );
            }
            const notifications = [...unique.values()]
              .sort(
                (left, right) =>
                  right.created_at - left.created_at ||
                  right.id.localeCompare(left.id),
              )
              .slice(0, 256);
            return {
              ...value,
              notifications,
              next_cursor:
                preserve && current.next_cursor
                  ? current.next_cursor
                  : value.next_cursor,
            };
          });
        }
        return value;
      } catch {
        if (!signal.aborted) setFailedGeneration(active.generation);
        return undefined;
      } finally {
        if (!signal.aborted) setLoading(false);
      }
    },
    [],
  );

  useEffect(() => {
    if (!session || status !== "active" || !focused) {
      if (!session || status !== "active") {
        pagination.current?.abort();
        pagination.current = undefined;
      }
      return;
    }
    const controller = new AbortController();
    void (async () => {
      const initial = await load(
        session,
        null,
        controller.signal,
        pageGenerationRef.current === session.generation,
      );
      let revision = initial?.revision;
      while (!controller.signal.aborted && revision !== undefined) {
        try {
          revision = await browseSocial(
            session,
            { kind: "observe_notifications", revision },
            controller.signal,
          );
          if (!controller.signal.aborted) {
            const refreshed = await load(
              session,
              null,
              controller.signal,
              true,
            );
            if (refreshed) revision = refreshed.revision;
          }
        } catch {
          if (controller.signal.aborted) break;
          await new Promise((resolve) => setTimeout(resolve, 1500));
        }
      }
    })();
    return () => {
      controller.abort();
      pagination.current?.abort();
      pagination.current = undefined;
    };
  }, [focused, load, session, status]);

  const pageValue =
    session && status === "active" && pageGeneration === session.generation
      ? page
      : null;
  const failed =
    status === "failed" ||
    (session !== null && failedGeneration === session.generation);
  const pageLoading = session !== null && status === "active" && loading;
  const markReadAndOpen = useCallback(
    (notification: NotificationRecord) => {
      if (!notification.read && session) {
        void browseSocial(
          session,
          { kind: "mark_read", ids: [notification.id] },
          new AbortController().signal,
        )
          .then(() =>
            setPage((current) =>
              current
                ? {
                    ...current,
                    notifications: current.notifications.map((item) =>
                      item.id === notification.id
                        ? { ...item, read: true }
                        : item,
                    ),
                  }
                : current,
            ),
          )
          .catch(() => {});
      }
      if (notification.target) navigation.onTarget(notification.target);
      else navigation.onProfile(notification.author);
    },
    [navigation, session],
  );

  const nextCursor = pageValue?.next_cursor;
  const loadMore = useCallback(() => {
    if (!session || !nextCursor || pageLoading) return;
    pagination.current?.abort();
    const controller = new AbortController();
    pagination.current = controller;
    void load(session, nextCursor, controller.signal).finally(() => {
      if (pagination.current === controller) pagination.current = undefined;
    });
  }, [load, nextCursor, pageLoading, session]);

  const renderNotification = useCallback(
    ({ item: notification }: { item: NotificationRecord }) => {
      const createdAt = new Date(notification.created_at * 1000);
      const date = Number.isFinite(createdAt.getTime())
        ? dateFormatter.format(createdAt)
        : t("unknownDate");
      return (
        <Pressable
          accessibilityRole="button"
          onPress={() => markReadAndOpen(notification)}
          style={[styles.notification, !notification.read && styles.unread]}
        >
          <Avatar
            name={notification.author.slice(0, 12)}
            publicKey={notification.author}
            autoLoad={false}
            size="sm"
          />
          <View style={styles.profileCopy}>
            <Ink kind="label">{t(notificationLabelKey(notification.kind))}</Ink>
            <Ink muted>{t("notificationDate", { date })}</Ink>
          </View>
          {!notification.read ? <View style={styles.unreadDot} /> : null}
        </Pressable>
      );
    },
    [dateFormatter, markReadAndOpen, t],
  );

  return (
    <LegendList
      style={styles.flatList}
      data={pageValue?.notifications ?? []}
      dataKey={pageGeneration ?? "inactive"}
      keyExtractor={notificationKey}
      getItemType={notificationItemType}
      recycleItems
      renderItem={renderNotification}
      extraData={renderNotification}
      ListHeaderComponent={
        <View style={styles.screen}>
          {pageValue?.resolution_incomplete ? (
            <Ink muted>{t("notificationResolutionIncomplete")}</Ink>
          ) : null}
          {pageValue?.retention_limited ? (
            <Ink muted>{t("notificationRetentionLimited")}</Ink>
          ) : null}
          {pageValue?.coverage.some((item) => item.state !== "complete") ? (
            <Ink muted>{t("partialNotifications")}</Ink>
          ) : null}
        </View>
      }
      ListEmptyComponent={
        <BrowseState
          loading={pageLoading}
          failed={failed}
          scene="notifications"
        />
      }
      ListFooterComponent={
        pageValue?.next_cursor ? (
          <CompactAction
            icon="next"
            label={t("loadMore")}
            onPress={loadMore}
            disabled={pageLoading}
          />
        ) : undefined
      }
      maintainVisibleContentPosition={{ data: true }}
      contentContainerStyle={styles.listContent}
    />
  );
}

export function SocialLibraryScreen() {
  const { session, status } = useSocialSession();
  const relays = useSocialRelays();
  const focused = useIsFocused();
  const { t } = useTranslation("socialBrowse");
  const navigation = useSocialNavigation();
  const [lists, setLists] = useState<SocialListInventory | null>(null);
  const [failedGeneration, setFailedGeneration] = useState<string>();
  const [loading, setLoading] = useState(false);
  const [listsGeneration, setListsGeneration] = useState<string>();
  const refreshController = useRef<AbortController | undefined>(undefined);

  const loadInventory = useCallback(
    async (
      active: SocialSessionHandle,
      refresh: boolean,
      signal: AbortSignal,
    ) => {
      setLoading(true);
      try {
        const value = await browseSocial(
          active,
          { kind: "lists", refresh },
          signal,
        );
        if (!signal.aborted) {
          setLists(value);
          setListsGeneration(active.generation);
          setFailedGeneration(undefined);
        }
      } catch {
        if (!signal.aborted) setFailedGeneration(active.generation);
      } finally {
        if (!signal.aborted) setLoading(false);
      }
    },
    [],
  );

  useEffect(() => {
    if (!session || status !== "active" || !focused) return;
    const controller = new AbortController();
    refreshController.current = controller;
    const start = setTimeout(() => {
      void loadInventory(session, false, controller.signal).finally(() => {
        if (refreshController.current === controller)
          refreshController.current = undefined;
      });
    }, 0);
    return () => {
      clearTimeout(start);
      refreshController.current?.abort();
      refreshController.current = undefined;
    };
  }, [focused, loadInventory, session, status]);

  const refresh = useCallback(() => {
    if (
      !session ||
      status !== "active" ||
      !focused ||
      loading ||
      refreshController.current
    )
      return;
    const controller = new AbortController();
    refreshController.current = controller;
    void loadInventory(session, true, controller.signal).finally(() => {
      if (refreshController.current === controller)
        refreshController.current = undefined;
    });
  }, [focused, loadInventory, loading, session, status]);

  const inventory =
    session && status === "active" && listsGeneration === session.generation
      ? lists
      : null;
  const failed =
    status === "failed" ||
    (session !== null && failedGeneration === session.generation);
  const initialLoading =
    loading ||
    (status === "active" && Boolean(session) && !inventory && !failed);
  const items = useMemo<LibraryItem[]>(
    () => [
      ...(inventory?.lists.map((list): LibraryItem => ({
        kind: "list",
        list,
      })) ?? []),
      ...relays
        .filter((relay) => relay.read)
        .map((relay): LibraryItem => ({ kind: "relay", url: relay.url })),
    ],
    [inventory, relays],
  );
  const renderItem = useCallback(
    ({ item }: { item: LibraryItem }) =>
      item.kind === "relay" ? (
        <LibraryRow
          title={item.url}
          detail={t("readRelaySource")}
          onPress={() =>
            navigation.openFeed({ kind: "relay", url: item.url }, item.url)
          }
        />
      ) : (
        <LibraryRow
          title={
            item.list.title ??
            t(
              item.list.kind === "follow_set"
                ? "untitledFollowSet"
                : "untitledBookmarkSet",
            )
          }
          detail={
            item.list.kind === "follow_set" ? t("followSet") : t("bookmarkSet")
          }
          trailing={
            item.list.kind === "bookmark_set" ? (
              <CompactAction
                icon="lock"
                iconOnly
                label={t("privateListEntries")}
                onPress={() =>
                  navigation.openFeed(
                    {
                      kind: "private_bookmarks",
                      identifier: item.list.identifier,
                    },
                    t("privateListTitle", {
                      name: item.list.title ?? t("untitledBookmarkSet"),
                    }),
                  )
                }
              />
            ) : undefined
          }
          onPress={() =>
            item.list.kind === "follow_set"
              ? navigation.openFeed(
                  { kind: "follow_set", coordinate: item.list.coordinate },
                  item.list.title ?? t("followSet"),
                )
              : navigation.openFeed(
                  { kind: "bookmarks", identifier: item.list.identifier },
                  item.list.title ?? t("bookmarkSet"),
                )
          }
        />
      ),
    [navigation, t],
  );
  return (
    <LegendList
      style={styles.flatList}
      data={items}
      dataKey={session?.generation ?? "inactive"}
      keyExtractor={libraryItemKey}
      getItemType={libraryItemType}
      recycleItems
      renderItem={renderItem}
      extraData={renderItem}
      ListHeaderComponent={
        <View style={styles.screen}>
          <LibraryRow
            title={t("bookmarks")}
            detail={t("bookmarksDescription")}
            onPress={() =>
              navigation.openFeed(
                { kind: "bookmarks", identifier: null },
                t("bookmarks"),
              )
            }
          />
          <LibraryRow
            title={t("privateBookmarks")}
            detail={t("privateBookmarksDescription")}
            onPress={() =>
              navigation.openFeed(
                { kind: "private_bookmarks", identifier: null },
                t("privateBookmarks"),
              )
            }
          />
          <CompactAction
            icon="refresh"
            label={t("refreshLists")}
            onPress={refresh}
            disabled={initialLoading || status !== "active"}
          />
          {inventory?.limited ? <Ink muted>{t("limitedLists")}</Ink> : null}
          {inventory?.lists.length === 0 && items.length > 0 ? (
            <Ink muted>{t("noLists")}</Ink>
          ) : null}
          {failed ? <Ink muted>{t("unavailable")}</Ink> : null}
          {initialLoading && !inventory ? (
            <Ink muted>{t("loading")}</Ink>
          ) : null}
          {items.length > 0 ? (
            <Ink kind="section" accessibilityRole="header">
              {t("configuredSources")}
            </Ink>
          ) : null}
        </View>
      }
      ListEmptyComponent={
        failed ? (
          <SocialEmptyState scene="unavailable" />
        ) : inventory && items.length === 0 ? (
          <SocialEmptyState scene="library" />
        ) : undefined
      }
      contentContainerStyle={styles.listContent}
    />
  );
}

function LibraryRow({
  title,
  detail,
  onPress,
  trailing,
}: {
  title: string;
  detail: string;
  onPress: () => void;
  trailing?: ReactNode;
}) {
  return (
    <View style={styles.libraryRow}>
      <Pressable
        accessibilityRole="button"
        onPress={onPress}
        style={styles.libraryAction}
      >
        <View style={styles.profileCopy}>
          <Ink kind="label">{title}</Ink>
          <Ink muted>{detail}</Ink>
        </View>
        <Icon name="next" />
      </Pressable>
      {trailing}
    </View>
  );
}

const styles = StyleSheet.create(({ colors, space }) => ({
  flatList: { flex: 1 },
  listContent: { flexGrow: 1, paddingBottom: space.xl, gap: space.sm },
  screen: { paddingHorizontal: space.lg, paddingTop: space.md, gap: space.md },
  searchRow: { flexDirection: "row", alignItems: "center", gap: space.sm },
  input: { flex: 1, textAlign: "auto" },
  profileResult: {
    minHeight: 64,
    flexDirection: "row",
    alignItems: "center",
    gap: space.md,
    paddingVertical: space.sm,
    borderBottomWidth: StyleSheet.hairlineWidth,
    borderBottomColor: colors.line,
  },
  profileCopy: { flex: 1, gap: space.xs },
  libraryAction: {
    flex: 1,
    flexDirection: "row",
    alignItems: "center",
    gap: space.sm,
    minHeight: 44,
  },
  profileHeader: {
    paddingHorizontal: space.lg,
    paddingVertical: space.md,
    gap: space.md,
  },
  profileTop: { flexDirection: "row", alignItems: "center", gap: space.md },
  discovery: {
    paddingHorizontal: space.lg,
    paddingTop: space.xs,
    paddingBottom: space.sm,
    gap: space.xs,
  },
  suggestions: { gap: space.xs },
  discoveryShelf: { gap: space.sm, paddingEnd: space.lg },
  discoveryCard: {
    width: 166,
    minHeight: 62,
    flexDirection: "row",
    alignItems: "center",
    gap: space.sm,
    paddingHorizontal: space.sm,
    paddingVertical: space.xs,
    borderRadius: space.md,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: colors.line,
    backgroundColor: colors.raised,
  },
  discoveryCardCopy: { flex: 1, gap: 2 },
  discoveryFailure: { alignItems: "flex-start", gap: space.xs },
  notification: {
    flexDirection: "row",
    alignItems: "center",
    gap: space.md,
    padding: space.md,
    borderRadius: space.md,
    backgroundColor: colors.raised,
  },
  unread: { backgroundColor: colors.selected },
  unreadDot: {
    width: 8,
    height: 8,
    borderRadius: 4,
    backgroundColor: colors.accent,
  },
  libraryRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: space.md,
    paddingVertical: space.md,
    borderBottomWidth: StyleSheet.hairlineWidth,
    borderBottomColor: colors.line,
  },
}));
