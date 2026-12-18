import { useCalendars } from "expo-localization";
import { router } from "expo-router";
import { useTranslation } from "react-i18next";
import { StyleSheet } from "react-native-unistyles";
import Animated from "react-native-reanimated";
import { useLayoutEffect, useMemo, useState } from "react";
import { Pressable, View } from "react-native";
import { CountBadge } from "@/components/kinetik/count-badge";
import { Action, Icon, Ink, Row, tapFeedback } from "@/components/ui/kit";
import { useTabFabVisibility } from "@/components/navigation/tab-fab-visibility";
import { useIdentitySheet } from "@/components/people/identity-sheet";
import { IllustratedEmptyState } from "@/components/ui/illustrated-empty-state";
import { RelayConfigurationNotice } from "@/components/ui/relay-configuration-notice";
import { useTabBarClearance } from "@/components/ui/tab-bar-insets";
import { PersonAvatar } from "@/components/people/person-avatar";
import { usePerson } from "@/components/people/use-person";
import { useAvatarVisibility } from "@/core/avatars/use-avatar";
import { useDialog } from "@/components/ui/dialog";
import { callHistoryRows, recentCallDestination } from "@/core/calling/history";
import { nameOrAddress } from "@/db/contacts";
import type { callHistory } from "@/db/schema";
import { namespaces, resolveLanguage } from "@/i18n";
import { formatDuration, isolateText } from "@/i18n/format";
import { useChatsEnabled, useLocal } from "@/services/local-context";
import { useCallHistory } from "./use-call-history";
import { space, useTheme } from "@/theme";
import { CallSignalArtwork } from "./call-signal-artwork";

const outcomes = {
  answered: "calls:answered",
  completed: "calls:completed",
  missed: "calls:missed",
  rejected: "calls:declined",
  failed: "calls:failed",
  cancelled: "calls:cancelled",
  busy: "calls:busy",
  unanswered: "calls:unanswered",
  "remote-disconnected": "calls:disconnected",
} as const;

export function CallHistory({
  onScroll,
}: {
  onScroll?: React.ComponentProps<typeof Animated.FlatList>["onScroll"];
}) {
  const { t, i18n } = useTranslation(namespaces);
  const locale = resolveLanguage(i18n.resolvedLanguage);
  const calendar = useCalendars()[0];
  const calls = useCallHistory();
  const [missedOnly, setMissedOnly] = useState(false);
  const missed = useMemo(
    () => calls.filter((call) => call.outcome === "missed"),
    [calls],
  );
  const filtered = missedOnly && missed.length > 0;
  const rows = useMemo(
    () => callHistoryRows(filtered ? missed : calls),
    [calls, filtered, missed],
  );
  const day = useMemo(
    () =>
      new Intl.DateTimeFormat(locale, {
        weekday: "short",
        day: "numeric",
        month: "long",
        year: "numeric",
      }),
    [locale],
  );
  const hour12 =
    typeof calendar?.uses24hourClock === "boolean"
      ? !calendar.uses24hourClock
      : undefined;
  const clock = useMemo(
    () => new Intl.DateTimeFormat(locale, { timeStyle: "short", hour12 }),
    [locale, hour12],
  );
  const showIdentitySheet = useIdentitySheet();
  const setCallsVisible = useTabFabVisibility()?.setCallsVisible;
  useLayoutEffect(() => {
    setCallsVisible?.(calls.length > 0);
  }, [calls.length, setCallsVisible]);
  const visibleAvatars = useAvatarVisibility<(typeof rows)[number]>(
    ({ entry }) =>
      entry.groupId || entry.participantKeys.length > 1 ? "" : entry.peerKey,
  );
  const { colors, reduceMotion } = useTheme();
  const dockClearance = useTabBarClearance();

  return (
    <Animated.FlatList
      {...visibleAvatars}
      data={rows}
      keyExtractor={({ entry }) => entry.id}
      onScroll={reduceMotion ? undefined : onScroll}
      scrollEventThrottle={16}
      initialNumToRender={8}
      maxToRenderPerBatch={8}
      windowSize={3}
      contentContainerStyle={[
        styles.list,
        calls.length === 0 && styles.emptyList,
        {
          paddingBottom:
            dockClearance + (calls.length === 0 ? space.sm : space.lg),
        },
      ]}
      ListHeaderComponent={
        <>
          <RelayConfigurationNotice feature="calls" />
          {calls.length > 0 && (
            <View style={styles.toolbar}>
              <Ink
                kind="heading"
                accessibilityRole="header"
                style={styles.heading}
              >
                {t("calls:recents")}
              </Ink>
              {missed.length > 0 && (
                <Pressable
                  accessibilityRole="button"
                  accessibilityState={{ selected: filtered }}
                  accessibilityLabel={t("calls:missed") + ", " + missed.length}
                  onPress={() => {
                    tapFeedback();
                    setMissedOnly(!filtered);
                  }}
                  style={({ pressed }) => [
                    styles.filter,
                    filtered && styles.selected,
                    pressed && styles.pressed,
                  ]}
                >
                  <Icon name={filtered ? "check" : "missed"} size={18} />
                  <Ink kind="control" style={styles.filterLabel}>
                    {t("calls:missed")}
                  </Ink>
                  <CountBadge count={missed.length} size="compact" />
                </Pressable>
              )}
            </View>
          )}
        </>
      }
      renderItem={({ item: { entry, first, last } }) => (
        <>
          {first && (
            <Ink
              muted
              kind="section"
              accessibilityRole="header"
              style={styles.day}
            >
              {day.format(entry.startedAt)}
            </Ink>
          )}
          <View
            style={[styles.call, first && styles.first, last && styles.last]}
          >
            {!first && <View style={styles.divider} />}
            <CallHistoryRow
              entry={entry}
              label={t(outcomes[entry.outcome])}
              date={clock.format(entry.startedAt)}
              participantCount={t("calls:participantCount", {
                count: Math.max(1, entry.participantKeys.length) + 1,
              })}
              colors={colors}
            />
          </View>
        </>
      )}
      ListEmptyComponent={
        <IllustratedEmptyState
          artwork={<CallSignalArtwork />}
          title={t("calls:noRecents")}
          detail={t("calls:emptyHistory")}
        >
          <Action
            variant="prominent"
            onPress={() => showIdentitySheet("newCall")}
            style={styles.start}
          >
            <Icon name="phone" color={colors.outgoingInk} size={20} />
            {t("calls:newCall")}
          </Action>
        </IllustratedEmptyState>
      }
    />
  );
}

function CallHistoryRow({
  entry,
  label,
  date,
  participantCount,
  colors,
}: {
  entry: typeof callHistory.$inferSelect;
  label: string;
  date: string;
  participantCount: string;
  colors: ReturnType<typeof useTheme>["colors"];
}) {
  const { t } = useTranslation(namespaces);
  const dialog = useDialog();
  const { contacts, profiles } = useLocal();
  const destination = recentCallDestination(entry, useChatsEnabled());
  const group = destination.kind !== "direct";
  const { contact, profile, photo, name } = usePerson(
    group ? "" : entry.peerKey,
    false,
  );
  const missed = entry.outcome === "missed";
  const duration =
    entry.durationSeconds > 0
      ? isolateText(formatDuration(entry.durationSeconds))
      : "";
  const detail = [group && participantCount, label, duration]
    .filter(Boolean)
    .join(" · ");
  const direction = t(
    entry.direction === "incoming" ? "calls:incoming" : "calls:outgoing",
  );
  const action = group
    ? t(
        destination.kind === "group"
          ? "calls:openGroup"
          : "calls:viewParticipants",
      )
    : t("calls:callPerson", { name: isolateText(name) });
  const open = () => {
    tapFeedback();
    switch (destination.kind) {
      case "direct":
        router.push({
          pathname: "/call/[key]",
          params: { key: destination.peer },
        });
        break;
      case "group":
        router.push({
          pathname: "/chat/[key]",
          params: { key: `marmot-${destination.group}`, view: "call" },
        });
        break;
      case "participants":
        void dialog.show({
          title: t("calls:participants"),
          actions: [
            { label: t("common:cancel"), tone: "cancel" },
            ...destination.keys.map((key) => ({
              label: isolateText(
                nameOrAddress(
                  contacts.get(key)?.name || profiles.profile(key)?.name,
                  key,
                ),
              ),
              onSelect: () =>
                router.push({ pathname: "/person/[key]", params: { key } }),
            })),
          ],
        });
        break;
    }
  };

  return (
    <Row
      title={group ? t("calls:groupCall") : name}
      leading={
        group ? (
          <Icon name="people" size={32} color={colors.accent} />
        ) : (
          <PersonAvatar
            publicKey={entry.peerKey}
            name={name}
            photo={photo}
            hasName={Boolean(contact?.name || profile?.name)}
          />
        )
      }
      leadingAction={
        group
          ? undefined
          : {
              label: t("contacts:openProfile", { name: isolateText(name) }),
              onPress: () =>
                router.push({
                  pathname: "/person/[key]",
                  params: { key: entry.peerKey },
                }),
            }
      }
      detail={detail}
      accessibilityLabel={[
        action,
        direction,
        isolateText(date),
        group && detail,
      ]
        .filter(Boolean)
        .join(", ")}
      onPress={open}
      trailing={
        <View style={styles.time}>
          <Ink
            kind="caption"
            muted
            style={[styles.clock, missed && styles.missed]}
          >
            {isolateText(date)}
          </Ink>
          <Icon
            name={missed ? "missed" : entry.direction}
            size={17}
            color={
              missed || entry.outcome === "failed"
                ? colors.danger
                : colors.accent
            }
          />
        </View>
      }
    />
  );
}

const styles = StyleSheet.create(({ colors, radius }) => ({
  toolbar: {
    flexDirection: "row",
    gap: space.sm,
    alignItems: "center",
    minHeight: 48,
  },
  heading: { flex: 1 },
  filter: {
    flexDirection: "row",
    gap: space.sm,
    alignItems: "center",
    backgroundColor: colors.grouped,
    paddingHorizontal: space.md,
    minHeight: 48,
    maxWidth: "60%",
    borderRadius: radius.round,
  },
  filterLabel: { flexShrink: 1 },
  selected: { backgroundColor: colors.selected },
  pressed: { opacity: 0.7 },
  day: {
    paddingHorizontal: space.md,
    paddingTop: space.md,
    paddingBottom: space.sm,
  },
  call: { backgroundColor: colors.grouped, overflow: "hidden" },
  divider: {
    height: StyleSheet.hairlineWidth,
    backgroundColor: colors.line,
    marginStart: 76,
    marginEnd: space.lg,
  },
  first: {
    borderTopLeftRadius: radius.group,
    borderTopRightRadius: radius.group,
  },
  last: {
    borderBottomLeftRadius: radius.group,
    borderBottomRightRadius: radius.group,
  },
  time: { alignItems: "flex-end", gap: space.xs, maxWidth: "40%" },
  clock: { fontVariant: ["tabular-nums"] },
  missed: { color: colors.danger },
  start: { alignSelf: "center" },
  list: {
    paddingHorizontal: space.lg,
    paddingTop: space.sm,
  },
  emptyList: { flexGrow: 1 },
}));
