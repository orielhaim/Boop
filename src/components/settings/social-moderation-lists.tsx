import { router, useIsFocused } from "expo-router";
import {
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { useTranslation } from "react-i18next";
import { Pressable, View } from "react-native";
import Animated, { FadeIn, LinearTransition } from "react-native-reanimated";
import { useTheme } from "@/theme";
import { LoadingStatus } from "@/components/ui/loading-status";
import { StyleSheet } from "react-native-unistyles";
import { GlassInput } from "@/components/glassyui/glass-input";
import {
  SocialSettingsScreen,
  useSocialSettings,
} from "@/components/settings/social-settings-state";
import {
  Action,
  Avatar,
  Empty,
  Icon,
  Ink,
  Search,
  tapFeedback,
} from "@/components/ui/kit";
import {
  ListGroup,
  ListRow,
  SettingsDescription,
} from "@/components/ui/list-group";
import { usePrivacy } from "@/components/ui/privacy-actions";
import { toNpub } from "@/core/identity/keys";
import type { SocialModerationUpdate } from "@/core/social/mutations";
import {
  browseSocial,
  type SocialContentReference,
  type SocialProfile,
  type SocialSessionHandle,
} from "@/core/social/native";
import { useLocal } from "@/services/local-context";

type ListName = Extract<SocialModerationUpdate, { kind: "list_entry" }>["list"];
type ListProps = {
  values: string[];
  busy: boolean;
  change: (value: string, present: boolean) => Promise<boolean>;
};
type CachedListProps = ListProps & {
  session: SocialSessionHandle;
  focused: boolean;
  focusRevision: number;
};
type HiddenPreview = NonNullable<SocialContentReference["preview"]>;

const pageSize = 24;
const profileBatchSize = 32;
const titleKeys = {
  muted_authors: "mutedAccounts",
  muted_words: "mutedWords",
  muted_hashtags: "mutedHashtags",
  hidden_events: "hiddenPosts",
} as const satisfies Record<ListName, string>;

export function MutedAccountsScreen() {
  return <ModerationListScreen list="muted_authors" />;
}

export function MutedWordsScreen() {
  return <ModerationListScreen list="muted_words" />;
}

export function MutedHashtagsScreen() {
  return <ModerationListScreen list="muted_hashtags" />;
}

export function HiddenPostsScreen() {
  return <ModerationListScreen list="hidden_events" />;
}

function ModerationListScreen({ list }: { list: ListName }) {
  const { t } = useTranslation("social", { keyPrefix: "moderationLists" });
  const { lock } = useLocal();
  const focused = useIsFocused();
  const [focus, setFocus] = useState({ focused, revision: 0 });
  if (focus.focused !== focused) {
    setFocus({
      focused,
      revision: focused ? focus.revision + 1 : focus.revision,
    });
  }
  const active = useSyncExternalStore(lock.subscribe, () => {
    const state = lock.getState();
    return state.active && !state.locked;
  });
  const { settings, session, busy, update } = useSocialSettings();

  function change(value: string, present: boolean) {
    if (!focused || !active) return Promise.resolve(false);
    return update({
      kind: "moderation_update",
      change: { kind: "list_entry", list, value, present },
    });
  }

  return (
    <SocialSettingsScreen title={t(titleKeys[list])}>
      {settings && session && active && (
        <ModerationList
          key={`${session.account}:${session.generation}:${list}`}
          list={list}
          session={session}
          focused={focused}
          focusRevision={focus.revision}
          values={settings.moderation[list]}
          busy={busy}
          change={change}
        />
      )}
    </SocialSettingsScreen>
  );
}

function ModerationList({
  list,
  ...props
}: CachedListProps & { list: ListName }) {
  switch (list) {
    case "muted_authors":
      return <MutedAccounts {...props} />;
    case "hidden_events":
      return <HiddenPosts {...props} />;
    case "muted_words":
    case "muted_hashtags":
      return <MutedTerms {...props} hashtags={list === "muted_hashtags"} />;
  }
}

function ShowMore({ onPress }: { onPress: () => void }) {
  const { t } = useTranslation("social", { keyPrefix: "moderationLists" });
  return (
    <Action variant="soft" onPress={onPress}>
      {t("loadMore")}
    </Action>
  );
}

function MutedTerms({
  values,
  busy,
  change,
  hashtags,
}: ListProps & { hashtags: boolean }) {
  const { t } = useTranslation("social", { keyPrefix: "moderationLists" });
  const { colors, reduceMotion } = useTheme();
  const [input, setInput] = useState("");
  const [limit, setLimit] = useState(pageSize);
  const entries = [...new Set(values)];
  const value = input.trim();
  const placeholder = t(hashtags ? "hashtagPlaceholder" : "wordPlaceholder");
  const term = hashtags ? value.replace(/^[#＃﹟]+/u, "") : value;
  const canAdd = !!term && !entries.includes(term);

  async function add() {
    if (!canAdd || busy) return;
    if (await change(value, true))
      setInput((current) => (current.trim() === value ? "" : current));
  }

  return (
    <>
      <GlassInput
        value={input}
        onChangeText={setInput}
        placeholder={placeholder}
        leading={
          <Icon
            name={hashtags ? "hashtag" : "bellOff"}
            size={19}
            color={colors.muted}
          />
        }
        accessibilityLabel={placeholder}
        autoCapitalize="none"
        autoCorrect={false}
        editable={!busy}
        onSubmitEditing={() => void add()}
        submitBehavior="submit"
        returnKeyType="done"
        endAction={
          <Pressable
            accessibilityLabel={t("add")}
            accessibilityRole="button"
            accessibilityState={{ disabled: !canAdd || busy }}
            onPress={() => {
              tapFeedback();
              void add();
            }}
            disabled={!canAdd || busy}
            style={({ pressed }) => [styles.add, pressed && styles.pressed]}
          >
            <View style={[styles.plus, (!canAdd || busy) && styles.disabled]}>
              <Icon
                name="add"
                size={18}
                color={colors.outgoingInk}
                weight="bold"
              />
            </View>
          </Pressable>
        }
      />
      {entries.length ? (
        <View style={styles.terms}>
          {entries.slice(0, limit).map((entry) => {
            const label = hashtags ? `#${entry}` : entry;
            return (
              <Animated.View
                key={entry}
                style={styles.item}
                entering={reduceMotion ? undefined : fade}
                layout={reduceMotion ? undefined : move}
              >
                <Pressable
                  disabled={busy}
                  accessibilityRole="button"
                  accessibilityLabel={t("removeValue", { value: label })}
                  accessibilityState={{ disabled: busy }}
                  onPress={() => {
                    tapFeedback();
                    void change(entry, false);
                  }}
                  style={({ pressed }) => [
                    styles.term,
                    pressed && styles.pressed,
                  ]}
                >
                  <Ink kind="label" style={styles.label}>
                    {label}
                  </Ink>
                  <Icon name="close" size={16} color={colors.muted} />
                </Pressable>
              </Animated.View>
            );
          })}
        </View>
      ) : (
        <Empty
          icon={hashtags ? "hashtag" : "bellOff"}
          title={t(hashtags ? "noMutedHashtags" : "noMutedWords")}
        />
      )}
      {entries.length > limit && (
        <ShowMore onPress={() => setLimit(limit + pageSize)} />
      )}
    </>
  );
}

function useCachedMutedProfiles(
  session: SocialSessionHandle,
  values: string[],
  focused: boolean,
  focusRevision: number,
) {
  const [resolved, setResolved] = useState<{
    scope: string;
    focusRevision: number;
    profiles: Map<string, SocialProfile>;
    loading: boolean;
  }>();
  const scope = values.join(",");
  useLayoutEffect(() => {
    if (!scope || !focused) return;
    const request = new AbortController();
    const keys = scope.split(",");
    void (async () => {
      const profiles = new Map<string, SocialProfile>();
      for (let begin = 0; begin < keys.length; begin += profileBatchSize) {
        const rows = await browseSocial(
          session,
          {
            kind: "muted_accounts",
            public_keys: keys.slice(begin, begin + profileBatchSize),
          },
          request.signal,
        ).catch(() => []);
        if (request.signal.aborted) return;
        for (const row of rows) profiles.set(row.public_key, row);
        setResolved({
          scope,
          focusRevision,
          profiles: new Map(profiles),
          loading: begin + profileBatchSize < keys.length,
        });
      }
    })();
    return () => request.abort();
  }, [focusRevision, focused, scope, session]);
  return resolved?.scope === scope && resolved.focusRevision === focusRevision
    ? resolved
    : { profiles: undefined, loading: Boolean(scope) };
}

function MutedAccounts({
  values,
  busy,
  change,
  session,
  focused,
  focusRevision,
}: CachedListProps) {
  const { t } = useTranslation("social", { keyPrefix: "moderationLists" });
  const { isBlocked } = usePrivacy();
  const [search, setSearch] = useState("");
  const [limit, setLimit] = useState(pageSize);
  const { profiles, loading } = useCachedMutedProfiles(
    session,
    values,
    focused,
    focusRevision,
  );
  const query = search.trim().toLocaleLowerCase();
  const accounts = useMemo(
    () => values.map((key) => ({ key, address: toNpub(key) })),
    [values],
  );
  const matches = accounts
    .map(({ key, address }) => {
      const blocked = isBlocked(key);
      const profile = blocked ? undefined : profiles?.get(key);
      const handle = profile?.name?.trim();
      const name = profile?.display_name?.trim() || handle;
      return { key, name, handle, address, blocked };
    })
    .filter(({ key, name, handle, address }) =>
      [key, name, handle, handle && `@${handle}`, address].some((value) =>
        value?.toLocaleLowerCase().includes(query),
      ),
    );

  return (
    <>
      {values.length > 0 && (
        <SettingsDescription>{t("mutedAccountsHelp")}</SettingsDescription>
      )}
      {values.length > 0 && (
        <Search
          value={search}
          onChangeText={(value) => {
            setSearch(value);
            setLimit(pageSize);
          }}
          placeholder={t("searchMutedAccounts")}
          accessibilityLabel={t("searchMutedAccounts")}
          autoCapitalize="none"
        />
      )}
      {matches.length ? (
        <ListGroup>
          {matches
            .slice(0, limit)
            .map(({ key, name, handle, address, blocked }) => {
              const shortAddress = `${address.slice(0, 18)}…`;
              const title = name || t("unknownAccount");
              return (
                <ListRow
                  key={key}
                  title={title}
                  detail={handle ? `@${handle}` : shortAddress}
                  detailLines={1}
                  leading={
                    <Avatar
                      name={name ?? ""}
                      publicKey={key}
                      autoLoad={false}
                      size="sm"
                    />
                  }
                  onTitlePress={
                    blocked
                      ? undefined
                      : () =>
                          router.push({
                            pathname: "/person/[key]",
                            params: { key },
                          })
                  }
                  trailing={
                    <Action
                      variant="soft"
                      size="sm"
                      accessibilityLabel={t("unmuteAccount", {
                        account: name || shortAddress,
                      })}
                      disabled={busy}
                      onPress={() => void change(key, false)}
                    >
                      {t("unmute")}
                    </Action>
                  }
                />
              );
            })}
        </ListGroup>
      ) : !values.length ? (
        <Empty
          icon="person"
          title={t("noMutedAccounts")}
          detail={t("mutedAccountsHelp")}
        />
      ) : loading ? (
        <LoadingStatus label={t("loadingAccounts")} />
      ) : (
        <Empty compact icon="search" title={t("noMatchingAccounts")} />
      )}
      {matches.length > limit && (
        <ShowMore onPress={() => setLimit(limit + pageSize)} />
      )}
    </>
  );
}

function useCachedHiddenPosts(
  session: SocialSessionHandle,
  values: string[],
  focused: boolean,
  focusRevision: number,
) {
  const cache = useRef(new Map<string, HiddenPreview | null>());
  const [resolved, setResolved] = useState<{
    focusRevision: number;
    previews: Map<string, HiddenPreview | null>;
  }>();
  const scope = values.join(",");
  useLayoutEffect(() => {
    if (!focused) {
      cache.current.clear();
      return;
    }
    const request = new AbortController();
    const events = new Set(scope ? scope.split(",") : []);
    for (const id of cache.current.keys()) {
      if (!events.has(id)) cache.current.delete(id);
    }
    void (async () => {
      for (const id of events) {
        if (cache.current.has(id)) continue;
        const row = await browseSocial(
          session,
          {
            kind: "hidden_post",
            event_id: id,
          },
          request.signal,
        ).catch(() => null);
        if (request.signal.aborted) return;
        const preview =
          row?.preview?.visibility === "visible" && row.preview.id === id
            ? row.preview
            : null;
        cache.current.set(id, preview);
        setResolved({ focusRevision, previews: new Map(cache.current) });
      }
    })();
    return () => request.abort();
  }, [focusRevision, focused, scope, session]);
  return resolved?.focusRevision === focusRevision
    ? resolved.previews
    : undefined;
}

function HiddenPosts({
  values,
  busy,
  change,
  session,
  focused,
  focusRevision,
}: CachedListProps) {
  const { t } = useTranslation("social", { keyPrefix: "moderationLists" });
  const { isBlocked } = usePrivacy();
  const [limit, setLimit] = useState(pageSize);
  const visible = values.slice(0, limit);
  const previews = useCachedHiddenPosts(
    session,
    visible,
    focused,
    focusRevision,
  );

  return (
    <>
      {visible.length > 0 && (
        <SettingsDescription>{t("hiddenPostsHelp")}</SettingsDescription>
      )}
      {visible.length ? (
        <ListGroup>
          {visible.map((id) => {
            const preview = previews?.get(id);
            return (
              <HiddenPostRow
                key={id}
                id={id}
                preview={
                  preview && isBlocked(preview.author.public_key)
                    ? null
                    : preview
                }
                busy={busy}
                unhide={() => void change(id, false)}
              />
            );
          })}
        </ListGroup>
      ) : (
        <Empty
          icon="eyeOff"
          title={t("noHiddenPosts")}
          detail={t("hiddenPostsHelp")}
        />
      )}
      {values.length > limit && (
        <ShowMore onPress={() => setLimit(limit + pageSize)} />
      )}
    </>
  );
}

function HiddenPostRow({
  id,
  preview,
  busy,
  unhide,
}: {
  id: string;
  preview: HiddenPreview | null | undefined;
  busy: boolean;
  unhide: () => void;
}) {
  const { t } = useTranslation("social", { keyPrefix: "moderationLists" });
  const [expired, setExpired] = useState<number>();
  const deadline = preview?.expires_at;
  useEffect(() => {
    if (deadline == null) return;
    let timer: ReturnType<typeof setTimeout>;
    function schedule(at: number) {
      const remaining = at * 1_000 - Date.now();
      if (remaining <= 0) setExpired(at);
      else
        timer = setTimeout(
          () => schedule(at),
          Math.min(remaining, 2_147_483_647),
        );
    }
    timer = setTimeout(() => schedule(deadline), 0);
    return () => clearTimeout(timer);
  }, [deadline]);
  const readable =
    deadline !== undefined && expired === deadline ? null : preview;
  const author =
    readable &&
    (readable.author.display_name ||
      readable.author.name ||
      t("unknownAccount"));
  const shortId = id.slice(0, 8);

  return (
    <ListRow
      title={
        author || t(preview === undefined ? "loadingPost" : "unavailablePost")
      }
      detail={
        readable
          ? [readable.title, readable.excerpt].filter(Boolean).join("\n")
          : shortId
      }
      trailing={
        <Action
          variant="soft"
          size="sm"
          accessibilityLabel={
            author
              ? t("unhidePost", { author })
              : t("unhideUnavailablePost", { id: shortId })
          }
          disabled={busy}
          onPress={unhide}
        >
          {t("unhide")}
        </Action>
      }
    />
  );
}

const fade = FadeIn.duration(125);
const move = LinearTransition.duration(160);
const styles = StyleSheet.create(({ space, colors, radius }) => ({
  terms: { flexDirection: "row", flexWrap: "wrap", gap: space.sm },
  item: { maxWidth: "100%" },
  term: {
    flexDirection: "row",
    minHeight: 48,
    paddingHorizontal: space.lg,
    alignItems: "center",
    paddingVertical: space.sm,
    gap: space.sm,
    backgroundColor: colors.grouped,
    borderRadius: radius.group,
  },
  label: { flexShrink: 1 },
  add: {
    width: 44,
    height: 44,
    alignItems: "center",
    justifyContent: "center",
  },
  plus: {
    width: 34,
    height: 34,
    borderRadius: radius.round,
    alignItems: "center",
    justifyContent: "center",
    backgroundColor: colors.outgoing,
  },
  pressed: { opacity: 0.72 },
  disabled: { opacity: 0.4 },
}));
