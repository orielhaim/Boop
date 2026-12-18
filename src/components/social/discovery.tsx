import { useCallback, useEffect, useMemo, useState } from "react";
import { Pressable, ScrollView, View } from "react-native";
import { StyleSheet } from "react-native-unistyles";
import { useTranslation } from "react-i18next";
import { Avatar, Icon, Ink, tapFeedback } from "@/components/ui/kit";
import {
  browseSocial,
  type SocialDiscoveryResult,
  type SocialSessionHandle,
  type SocialProfile,
} from "@/core/social/native";
import { useLocal } from "@/services/local-context";
import { useTheme } from "@/theme";
import { useSocialNavigation } from "./navigation";
import { useSocialRelays, useSocialSession } from "./use-window";

type Suggestion =
  | { kind: "profile"; key: string; label: string; profile: SocialProfile }
  | { kind: "topic"; key: string; label: string }
  | { kind: "community"; key: string; label: string };

function suggestionsFor(data: SocialDiscoveryResult, account: string) {
  const items: Suggestion[] = [];
  for (const { profile } of data.candidates) {
    const label = profile.display_name?.trim() || profile.name?.trim();
    if (!label || profile.public_key === account) continue;
    items.push({ kind: "profile", key: profile.public_key, label, profile });
    if (items.length === 5) break;
  }
  for (const { hashtag } of data.topics)
    items.push({ kind: "topic", key: hashtag, label: "#" + hashtag });
  for (const { coordinate, name } of data.communities)
    items.push({ kind: "community", key: coordinate, label: name });
  return items;
}

type Discovery = {
  session: SocialSessionHandle;
  key: string;
  items: Suggestion[];
};

// The home screen owns the session result. A virtualized list header may be
// recycled or detached many times without invalidating the user's suggestions.
export function useDiscoveryShelf(active: boolean) {
  const { session, status } = useSocialSession();
  const relays = useSocialRelays();
  const [revision, setRevision] = useState(0);
  const [result, setResult] = useState<Discovery>();
  const key = useMemo(
    () => JSON.stringify([relays, revision]),
    [relays, revision],
  );
  const current =
    status === "active" && session && result?.session === session
      ? result
      : undefined;
  const refresh = useCallback(() => setRevision((value) => value + 1), []);
  useEffect(() => {
    if (!active || status !== "active" || !session || current?.key === key)
      return;
    const controller = new AbortController();
    void browseSocial(session, { kind: "discover" }, controller.signal)
      .then((data) => {
        if (!controller.signal.aborted)
          setResult({
            session,
            key,
            items: suggestionsFor(data, session.account),
          });
      })
      .catch(() => {
        /* The profile and library shortcuts remain available offline. */
      });
    return () => controller.abort();
  }, [active, current?.key, key, session, status]);
  const items = current?.items;
  const header = useMemo(() => <DiscoveryShelf items={items} />, [items]);
  return {
    header,
    refresh,
    hasPeople: Boolean(items?.some((item) => item.kind === "profile")),
  };
}

function DiscoveryShelf({ items }: { items?: Suggestion[] }) {
  const { t } = useTranslation("social");
  const { t: browse } = useTranslation("socialBrowse");
  const { identity, initialProfile } = useLocal();
  const navigation = useSocialNavigation();
  const { colors } = useTheme();

  function choose(item: Suggestion) {
    tapFeedback();
    switch (item.kind) {
      case "profile":
        navigation.onProfile(item.key, item.profile);
        break;
      case "topic":
        navigation.onHashtag(item.key);
        break;
      case "community":
        navigation.openFeed(
          { kind: "community", coordinate: item.key },
          item.label,
        );
        break;
    }
  }

  return (
    <View style={styles.bar}>
      <ScrollView
        horizontal
        showsHorizontalScrollIndicator={false}
        contentContainerStyle={styles.shelf}
        accessibilityLabel={browse("discoverSuggestions")}
      >
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={t("myProfile")}
          onPress={() => {
            tapFeedback();
            navigation.onProfile(identity.publicKey);
          }}
          style={chipStyle}
        >
          <Avatar
            publicKey={identity.publicKey}
            name={initialProfile.name || identity.publicKey}
            autoLoad={false}
            size="sm"
          />
          <Ink kind="label" numberOfLines={1} style={styles.label}>
            {t("profileShortcut")}
          </Ink>
        </Pressable>
        {items?.map((item) => (
          <Pressable
            key={item.kind + ":" + item.key}
            accessibilityRole="button"
            accessibilityLabel={item.label}
            accessibilityHint={browse(`suggestionKind.${item.kind}`)}
            onPress={() => choose(item)}
            style={chipStyle}
          >
            {item.kind === "profile" ? (
              <Avatar
                publicKey={item.key}
                name={item.label}
                autoLoad={false}
                size="sm"
              />
            ) : (
              <Icon
                name={item.kind === "topic" ? "hashtag" : "people"}
                size={20}
                color={colors.accent}
              />
            )}
            <Ink kind="label" numberOfLines={1} style={styles.label}>
              {item.label}
            </Ink>
          </Pressable>
        ))}
        <Pressable
          accessibilityRole="button"
          onPress={() => {
            tapFeedback();
            navigation.library();
          }}
          style={chipStyle}
        >
          <Icon name="archive" size={21} color={colors.accent} />
          <Ink kind="label" numberOfLines={1} style={styles.label}>
            {t("library")}
          </Ink>
        </Pressable>
      </ScrollView>
    </View>
  );
}

const chipStyle = ({ pressed }: { pressed: boolean }) => [
  styles.chip,
  pressed && styles.pressed,
];
const styles = StyleSheet.create(({ colors, space }) => ({
  bar: { paddingVertical: space.xs },
  shelf: { alignItems: "center", paddingHorizontal: space.md, gap: space.sm },
  chip: {
    flexDirection: "row",
    alignItems: "center",
    minHeight: 46,
    maxWidth: 218,
    paddingStart: space.sm,
    paddingEnd: space.md,
    paddingVertical: space.xs,
    gap: space.sm,
    borderRadius: 24,
    backgroundColor: colors.grouped,
  },
  label: { flexShrink: 1 },
  pressed: { backgroundColor: colors.selected, transform: [{ scale: 0.98 }] },
}));
