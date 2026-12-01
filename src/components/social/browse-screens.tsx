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
import { LoadingSkeleton } from "@/components/ui/loading-skeleton";
import { LoadingStatus } from "@/components/ui/loading-status";
import { CompactAction, QuietState } from "@/components/ui/messenger-ui";
import { useSocialRelaySearch } from "@/components/settings/social-settings-state";
import {
  usePersonIdentity,
  usePublicProfile,
} from "@/components/people/use-person";
import { PersonAvatar } from "@/components/people/person-avatar";
import { useAvatar } from "@/core/avatars/use-avatar";
import { useLocal } from "@/services/local-context";
import { radius } from "@/theme";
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
  type SocialConnectionDirection,
  type SocialConnections,
  type SocialListInventory,
  type SocialNotificationPage,
  type SocialProfileView,
  type SocialSearchResult,
  type SocialSessionHandle,
} from "@/core/social/native";
import {
  useSocialRelays,
  useSocialSession,
} from "@/components/social/use-window";
import { useSocialPersonalizationDwell } from "./use-personalization-dwell";

type ProfileSummary = SocialProfileView["profile"];
type NotificationRecord = SocialNotificationPage["notifications"][number];
type SocialListSummary = SocialListInventory["lists"][number];
type LibraryItem =
  { kind: "list"; list: SocialListSummary } | { kind: "relay"; url: string };
type SearchScreenState = {
  generation: string | undefined;
  query: string;
  submitted: { text: string; token: number };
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
    submitted: emptySubmitted,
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
    <LoadingSkeleton layout="posts" showStatus label={t("loading")} />
  ) : (
    <SocialEmptyState scene={failed ? "unavailable" : scene} />
  );
}

export function SocialSearchScreen() {
  const { session, status } = useSocialSession();
  const { social, socialRelaySearch } = useLocal();
  const relaySearchEnabled = useSocialRelaySearch();
  const relays = useSocialRelays();
  const readRelays = useMemo(
    () =>
      relays
        .filter(({ read }) => read)
        .slice(0, 3)
        .map(({ url }) => url),
    [relays],
  );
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
    return () => {
      if (!activeSearch.current) return;
      activeSearch.current.abort();
      activeSearch.current = undefined;
      setState((previous) =>
        previous.loading
          ? { ...previous, submitted: emptySubmitted, loading: false }
          : previous,
      );
    };
  }, [focused, relays, relaySearchEnabled, session]);

  const search = (remote = false) => {
    const text = query.trim();
    if (
      !focused ||
      !session ||
      !text ||
      social.getState().session !== session ||
      (remote && (!readRelays.length || !socialRelaySearch.getState()))
    )
      return;
    activeSearch.current?.abort();
    const job = new AbortController();
    activeSearch.current = job;
    setState((previous) => ({
      ...stateForGeneration(previous, session.generation),
      submitted: { text, token: previous.submitted.token + 1 },
      result: null,
      loading: true,
      failed: false,
    }));

    void browseSocial(
      session,
      {
        kind: "search",
        text,
        scope: "all",
        remote_relays: remote ? readRelays : [],
      },
      job.signal,
    )
      .then((result) => {
        if (!job.signal.aborted && social.getState().session === session)
          setState((previous) => ({ ...previous, result, loading: false }));
      })
      .catch(() => {
        if (!job.signal.aborted && social.getState().session === session)
          setState((previous) => ({
            ...previous,
            failed: true,
            loading: false,
          }));
      })
      .finally(() => {
        if (activeSearch.current === job) activeSearch.current = undefined;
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
        submitted: {
          ...emptySubmitted,
          token: currentState.submitted.token + 1,
        },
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
                onSubmitEditing={() => search()}
                placeholder={t("searchPlaceholder")}
                returnKeyType="search"
                style={styles.input}
                value={query}
              />
              <CompactAction
                icon="search"
                label={t("searchAction")}
                onPress={() => search()}
                iconOnly
              />
            </View>
            {relaySearchEnabled && query.trim() ? (
              readRelays.length ? (
                <CompactAction
                  icon="connection"
                  label={t("searchConfiguredRelays")}
                  onPress={() => search(true)}
                />
              ) : (
                <Ink muted>{t("noRelaySearchRoutes")}</Ink>
              )
            ) : null}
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

export function useSocialProfileHeader({
  publicKey,
  enabled,
  trackInterest,
}: {
  publicKey: string;
  enabled: boolean;
  trackInterest: boolean;
}) {
  const { session, status } = useSocialSession();
  const focused = useIsFocused();
  useSocialPersonalizationDwell(
    { kind: "profile", publicKey },
    enabled && focused && trackInterest && session?.account !== publicKey,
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
    if (!enabled || !session || status !== "active" || !focused) return;
    const generation = session.generation;
    const requestKey = `${session.account}:${generation}:${publicKey}`;
    const refreshing = refreshedKey.current !== requestKey;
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
          refreshing,
          failed: false,
        });
      } catch {
        if (controller.signal.aborted) return;
        setState({ generation, publicKey, refreshing, failed: !refreshing });
      }
      if (!refreshing || controller.signal.aborted) return;
      try {
        const refreshed = await browseSocial(
          session,
          { kind: "profile", public_key: publicKey, refresh: true },
          controller.signal,
        );
        if (!controller.signal.aborted) {
          refreshedKey.current = requestKey;
          setState({
            generation,
            publicKey,
            view: refreshed,
            refreshing: false,
            failed: false,
          });
        }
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
  }, [enabled, focused, publicKey, session, status]);

  const currentState =
    enabled &&
    session &&
    status === "active" &&
    state?.generation === session.generation &&
    state.publicKey === publicKey
      ? state
      : undefined;
  const relationship = currentState?.view?.relationship;
  const loading =
    enabled &&
    focused &&
    !relationship &&
    (status === "starting" ||
      (status === "active" && (!currentState || currentState.refreshing)));
  const sharedCount = relationship?.mutual_connections ?? 0;
  const [sharedPreview, setSharedPreview] = useState<{
    session: SocialSessionHandle;
    publicKey: string;
    keys: string[];
  }>();
  useEffect(() => {
    if (!session || !focused || sharedCount === 0 || currentState?.refreshing)
      return;
    const controller = new AbortController();
    void browseSocial(
      session,
      {
        kind: "connections",
        public_key: publicKey,
        direction: "shared",
        after: null,
      },
      controller.signal,
    )
      .then((page) => {
        if (!controller.signal.aborted)
          setSharedPreview({
            session,
            publicKey,
            keys: page.public_keys.slice(0, 2),
          });
      })
      .catch(() => {});
    return () => controller.abort();
  }, [currentState?.refreshing, focused, publicKey, session, sharedCount]);
  const sharedKeys =
    sharedPreview?.session === session && sharedPreview?.publicKey === publicKey
      ? sharedPreview.keys
      : undefined;
  return {
    currentState,
    focused,
    loading,

    relationship,
    session,
    sharedKeys,
    status,
  };
}

export function SocialProfileHeader({
  publicKey,
  profile,
  active,
}: {
  publicKey: string;
  profile: ReturnType<typeof useSocialProfileHeader>;
  active: boolean;
}) {
  const { currentState, loading, relationship, sharedKeys, status } = profile;
  const { t, i18n } = useTranslation("socialBrowse");
  const navigation = useSocialNavigation();
  const currentProfile = currentState?.view?.profile;
  const locale = i18n.resolvedLanguage;
  const numbers = useMemo(
    () => ({
      compact: new Intl.NumberFormat(locale, {
        notation: "compact",
        maximumFractionDigits: 1,
      }),
      full: new Intl.NumberFormat(locale),
    }),
    [locale],
  );
  return (
    <View style={styles.profileHeader}>
      {relationship ? (
        <>
          <View style={styles.connectionActions}>
            {(["following", "followers"] as const).map((direction) => {
              const count =
                direction === "following"
                  ? relationship.following_count
                  : relationship.followers_count;
              const key = `${direction}Count` as const;
              return (
                <Pressable
                  key={direction}
                  accessibilityRole="button"
                  accessibilityLabel={t(key, {
                    total: numbers.full.format(count),
                  })}
                  onPress={() => navigation.connections(publicKey, direction)}
                  style={styles.connectionStat}
                >
                  <Ink kind="label" style={styles.connectionNumber}>
                    {(count < 1000 ? numbers.full : numbers.compact).format(
                      count,
                    )}
                  </Ink>
                  <Ink kind="label" muted>
                    {t(direction)}
                  </Ink>
                </Pressable>
              );
            })}
          </View>
          {relationship.mutual_connections > 0 && (
            <SharedConnectionsPreview
              keys={sharedKeys}
              total={relationship.mutual_connections}
              active={active && profile.focused}
              onPress={() => navigation.connections(publicKey, "shared")}
            />
          )}
        </>
      ) : null}
      {currentState?.failed ? (
        <Ink muted>
          {currentProfile ? t("profileRefreshFailed") : t("profileUnavailable")}
        </Ink>
      ) : null}
      {loading ? (
        <View
          accessible
          accessibilityLabel={t("loading")}
          accessibilityState={{ busy: true }}
          style={styles.profilePlaceholder}
        >
          <View style={styles.connectionActions}>
            <View style={styles.connectionPlaceholder} />
            <View style={styles.connectionPlaceholder} />
          </View>
        </View>
      ) : null}
      {status === "failed" && !currentProfile ? (
        <Ink muted>{t("profileUnavailable")}</Ink>
      ) : null}
    </View>
  );
}

function SharedConnectionsPreview({
  keys,
  total,
  active,
  onPress,
}: {
  keys?: readonly string[];
  total: number;
  active: boolean;
  onPress: () => void;
}) {
  const { t } = useTranslation("socialBrowse");
  const [firstKey = "", secondKey = ""] = keys ?? [];
  const first = usePublicProfile(firstKey, active && Boolean(firstKey));
  const second = usePublicProfile(secondKey, active && Boolean(secondKey));
  const firstPhoto = useAvatar(firstKey, false);
  const secondPhoto = useAvatar(secondKey, false);
  const firstName = first?.name?.trim();
  const secondName = second?.name?.trim();
  const names = [firstName, secondName].filter(Boolean);
  const text =
    names.length === 2 && total === 2
      ? t("followedByTwo", { first: firstName, second: secondName })
      : names[0] && total === 1
        ? t("followedByOne", { name: names[0] })
        : names[0]
          ? t("followedByMore", { name: names[0], remaining: total - 1 })
          : t("sharedConnections", { mutuals: total });
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={text}
      onPress={onPress}
      style={styles.sharedConnections}
    >
      {!firstKey && <Icon name="people" size={22} />}
      {firstKey && (
        <View style={styles.sharedAvatars}>
          <View style={styles.sharedAvatar}>
            <PersonAvatar
              publicKey={firstKey}
              name={firstName ?? ""}
              hasName={Boolean(firstName)}
              photo={firstPhoto}
              size="xs"
            />
          </View>
          {secondKey && (
            <View style={[styles.sharedAvatar, styles.overlappingAvatar]}>
              <PersonAvatar
                publicKey={secondKey}
                name={secondName ?? ""}
                hasName={Boolean(secondName)}
                photo={secondPhoto}
                size="xs"
              />
            </View>
          )}
        </View>
      )}
      <Ink kind="caption" muted style={styles.sharedConnectionsText}>
        {text}
      </Ink>
    </Pressable>
  );
}

export function SocialConnectionsScreen({
  publicKey,
  direction,
  active,
}: {
  publicKey: string;
  direction: SocialConnectionDirection;
  active: boolean;
}) {
  const { session, status } = useSocialSession();
  const { t } = useTranslation("socialBrowse");
  const navigation = useSocialNavigation();
  const [page, setPage] = useState<
    (SocialConnections & { owner: string }) | undefined
  >();
  const [failedOwner, setFailedOwner] = useState<string>();
  const [loadingOwner, setLoadingOwner] = useState<string>();
  const controller = useRef<AbortController | null>(null);
  const owner = `${session?.generation ?? "inactive"}:${publicKey}:${direction}`;
  const failed = failedOwner === owner;
  const visiblePage = !failed && page?.owner === owner ? page : undefined;
  const loading = loadingOwner === owner;
  const pending =
    active && session && status === "active" && !visiblePage && !failed;
  const load = useCallback(
    (after: string | null, append: boolean) => {
      if (!session || status !== "active") return;
      controller.current?.abort();
      const request = new AbortController();
      controller.current = request;
      void browseSocial(
        session,
        { kind: "connections", public_key: publicKey, direction, after },
        request.signal,
      )
        .then((next) => {
          if (request.signal.aborted) return;
          setFailedOwner(undefined);
          setPage((current) => {
            const previous =
              current?.owner === owner ? current.public_keys : [];
            return {
              ...next,
              owner,
              public_keys: append
                ? [...new Set([...previous, ...next.public_keys])]
                : next.public_keys,
            };
          });
        })
        .catch(() => {
          if (!request.signal.aborted) setFailedOwner(owner);
        })
        .finally(() => {
          if (!request.signal.aborted)
            setLoadingOwner((current) =>
              current === owner ? undefined : current,
            );
        });
    },
    [direction, owner, publicKey, session, status],
  );
  useEffect(() => {
    if (!active || !session || status !== "active") {
      controller.current?.abort();
      return;
    }
    void load(null, false);
    return () => controller.current?.abort();
  }, [active, load, session, status]);

  const renderConnection = useCallback(
    ({ item }: { item: string }) => (
      <SocialConnectionRow
        publicKey={item}
        onPress={() => navigation.onProfile(item)}
      />
    ),
    [navigation],
  );
  return (
    <LegendList
      style={styles.flatList}
      contentContainerStyle={styles.connectionList}
      data={visiblePage?.public_keys ?? []}
      dataKey={owner}
      keyExtractor={(key) => key}
      renderItem={renderConnection}
      showsVerticalScrollIndicator={false}
      maintainVisibleContentPosition={{ data: true }}
      ListHeaderComponent={
        <Ink kind="caption" muted>
          {t("connectionsLocalOnly")}
        </Ink>
      }
      ListEmptyComponent={
        visiblePage && !loading ? (
          <QuietState icon="people" title={t("noConnections")} />
        ) : status === "failed" ? (
          <QuietState icon="warning" title={t("profileUnavailable")} />
        ) : null
      }
      ListFooterComponent={
        failed ? (
          <CompactAction
            icon="refresh"
            label={t("retry")}
            onPress={() => {
              setLoadingOwner(owner);
              void load(null, false);
            }}
            disabled={loading}
          />
        ) : loading || pending || (!session && status !== "failed") ? (
          visiblePage ? (
            <LoadingStatus label={t("loading")} />
          ) : (
            <LoadingSkeleton layout="posts" showStatus label={t("loading")} />
          )
        ) : visiblePage?.next_cursor ? (
          <CompactAction
            icon="expand"
            label={t("loadMore")}
            onPress={() => {
              setLoadingOwner(owner);
              void load(visiblePage.next_cursor, true);
            }}
          />
        ) : visiblePage?.limited ? (
          <Ink kind="caption" muted>
            {t("limitedConnections")}
          </Ink>
        ) : null
      }
    />
  );
}

function SocialConnectionRow({
  publicKey,
  onPress,
}: {
  publicKey: string;
  onPress: () => void;
}) {
  const { name } = usePersonIdentity(publicKey);
  const photo = useAvatar(publicKey, false);
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={name}
      onPress={onPress}
      style={styles.connectionRow}
    >
      <PersonAvatar
        publicKey={publicKey}
        name={name}
        photo={photo}
        hasName={Boolean(name)}
        size="md"
      />
      <Ink numberOfLines={1}>{name}</Ink>
    </Pressable>
  );
}

export function SocialDiscoveryHeader({
  refreshKey = 0,
  active,
}: {
  refreshKey?: number;
  active: boolean;
}) {
  const { session, status } = useSocialSession();
  const relays = useSocialRelays();
  const { t } = useTranslation("socialBrowse");
  const navigation = useSocialNavigation();
  const [discovery, setDiscovery] = useState<SocialDiscoveryResult | null>(
    null,
  );
  const [discoveryGeneration, setDiscoveryGeneration] = useState<string>();

  useEffect(() => {
    if (!active || !session || status !== "active") return;
    const controller = new AbortController();
    void browseSocial(session, { kind: "discover" }, controller.signal)
      .then((value) => {
        if (!controller.signal.aborted) {
          setDiscovery(value);
          setDiscoveryGeneration(session.generation);
        }
      })
      .catch(() => {});
    return () => controller.abort();
  }, [active, refreshKey, relays, session, status]);

  const currentDiscovery =
    session && status === "active" && discoveryGeneration === session.generation
      ? discovery
      : null;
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
  if (!suggestions.length) return null;
  return (
    <View style={styles.discovery}>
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
    </View>
  );
}

function SocialNotificationRow({
  notification,
  dateFormatter,
  onPress,
}: {
  notification: NotificationRecord;
  dateFormatter: Intl.DateTimeFormat;
  onPress: (notification: NotificationRecord) => void;
}) {
  const { t } = useTranslation("socialBrowse");
  const { name } = usePersonIdentity(notification.author);
  const createdAt = new Date(notification.created_at * 1000);
  const date = Number.isFinite(createdAt.getTime())
    ? dateFormatter.format(createdAt)
    : t("unknownDate");
  return (
    <Pressable
      accessibilityRole="button"
      onPress={() => onPress(notification)}
      style={[styles.notification, !notification.read && styles.unread]}
    >
      <Avatar
        name={name}
        publicKey={notification.author}
        autoLoad={false}
        size="sm"
      />
      <View style={styles.profileCopy}>
        <Ink kind="label">{name}</Ink>
        <Ink>{t(notificationLabelKey(notification.kind))}</Ink>
        <Ink muted>{t("notificationDate", { date })}</Ink>
      </View>
      {!notification.read ? <View style={styles.unreadDot} /> : null}
    </Pressable>
  );
}

export function SocialNotificationsScreen() {
  const { session, status } = useSocialSession();
  const { social } = useLocal();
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
  const loaded = useRef({ generation: "", count: 32 });
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    if (pageGeneration && page)
      loaded.current = {
        generation: pageGeneration,
        count: Math.max(32, page.notifications.length),
      };
  }, [page, pageGeneration]);

  const load = useCallback(
    async (
      active: SocialSessionHandle,
      cursor: string | null,
      signal: AbortSignal,
    ): Promise<SocialNotificationPage | undefined> => {
      setLoading(true);
      try {
        const value: SocialNotificationPage = await browseSocial(
          active,
          {
            kind: "notifications",
            cursor,
            limit:
              cursor || loaded.current.generation !== active.generation
                ? 32
                : loaded.current.count,
          },
          signal,
        );
        if (!signal.aborted) {
          setFailedGeneration((generation) =>
            generation === active.generation ? undefined : generation,
          );
          setPageGeneration(active.generation);
          setPage((current) => {
            if (!cursor) return value;
            if (
              current?.revision !== value.revision ||
              current.next_cursor !== cursor
            )
              return current;
            const seen = new Set(current.notifications.map((item) => item.id));
            const notifications = [
              ...current.notifications,
              ...value.notifications.filter((item) => !seen.has(item.id)),
            ].slice(0, 256);
            return {
              ...value,
              notifications,
              next_cursor:
                notifications.length === 256 ? null : value.next_cursor,
            };
          });
        }
        return value;
      } catch {
        if (!signal.aborted) {
          setPage(null);
          setFailedGeneration(active.generation);
        }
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
      const initial = await load(session, null, controller.signal);
      let revision = initial?.revision;
      while (!controller.signal.aborted && revision !== undefined) {
        try {
          revision = await browseSocial(
            session,
            { kind: "observe_notifications", revision },
            controller.signal,
          );
          if (!controller.signal.aborted) {
            pagination.current?.abort();
            pagination.current = undefined;
            revision = (await load(session, null, controller.signal))?.revision;
          }
        } catch {
          if (!controller.signal.aborted) {
            setPage(null);
            setFailedGeneration(session.generation);
          }
          break;
        }
      }
    })();
    return () => {
      controller.abort();
      pagination.current?.abort();
      pagination.current = undefined;
    };
  }, [attempt, focused, load, session, status]);

  const pageValue =
    focused &&
    session &&
    status === "active" &&
    pageGeneration === session.generation
      ? page
      : null;
  const failed =
    status === "failed" ||
    (session !== null && failedGeneration === session.generation);
  const pageLoading = session !== null && status === "active" && loading;
  const markReadAndOpen = useCallback(
    (notification: NotificationRecord) => {
      if (!focused || !session || social.getState().session !== session) return;
      if (!notification.read) {
        void browseSocial(session, {
          kind: "mark_read",
          ids: [notification.id],
        }).catch(() => {});
      }
      if (notification.target) navigation.onTarget(notification.target);
      else navigation.onProfile(notification.author);
    },
    [focused, navigation, session, social],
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
    ({ item }: { item: NotificationRecord }) => (
      <SocialNotificationRow
        notification={item}
        dateFormatter={dateFormatter}
        onPress={markReadAndOpen}
      />
    ),
    [dateFormatter, markReadAndOpen],
  );

  return (
    <LegendList
      style={styles.flatList}
      data={pageValue?.notifications ?? []}
      dataKey={pageGeneration ?? "inactive"}
      keyExtractor={notificationKey}
      getItemType={notificationItemType}
      recycleItems
      showsVerticalScrollIndicator={false}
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
        failed && session ? (
          <CompactAction
            icon="refresh"
            label={t("retry")}
            onPress={() => setAttempt((value) => value + 1)}
          />
        ) : pageValue?.next_cursor ? (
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
          {initialLoading && !inventory && items.length === 0 ? (
            <LoadingSkeleton layout="posts" showStatus label={t("loading")} />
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
    gap: space.xs,
  },
  profilePlaceholder: { minHeight: 32, justifyContent: "center" },
  connectionPlaceholder: {
    width: 69,
    height: 14,
    borderRadius: radius.round,
    backgroundColor: colors.line,
  },
  connectionActions: {
    flexDirection: "row",
    flexWrap: "wrap",
    columnGap: space.md,
  },
  connectionStat: {
    flexDirection: "row",
    alignItems: "center",
    gap: space.xs,
    minHeight: 32,
  },
  connectionNumber: { fontWeight: "700" },
  sharedConnections: {
    flexDirection: "row",
    alignItems: "center",
    gap: space.sm,
    minHeight: 36,
  },
  sharedConnectionsText: { flexShrink: 1 },
  sharedAvatars: { flexDirection: "row", alignItems: "center" },
  sharedAvatar: {
    borderRadius: radius.round,
    borderWidth: 2,
    borderColor: colors.background,
  },
  overlappingAvatar: { marginStart: -8 },
  connectionList: {
    flexGrow: 1,
    paddingHorizontal: space.lg,
    paddingVertical: space.md,
    gap: space.xs,
  },
  connectionRow: {
    minHeight: 56,
    flexDirection: "row",
    alignItems: "center",
    gap: space.md,
    paddingHorizontal: space.sm,
  },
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
