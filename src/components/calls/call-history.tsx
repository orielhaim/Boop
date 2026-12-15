import { useCalendars } from "expo-localization";
import { router } from "expo-router";
import { useTranslation } from "react-i18next";
import { StyleSheet } from "react-native-unistyles";
import Animated from "react-native-reanimated";
import { Card, Icon, Row, Section, tapFeedback } from "@/components/ui/kit";
import { IllustratedEmptyState } from "@/components/ui/illustrated-empty-state";
import { RelayConfigurationNotice } from "@/components/ui/relay-configuration-notice";
import { useTabBarClearance } from "@/components/ui/tab-bar-insets";
import { PersonAvatar } from "@/components/people/person-avatar";
import { usePerson } from "@/components/people/use-person";
import { useAvatarVisibility } from "@/core/avatars/use-avatar";
import { useDialog } from "@/components/ui/dialog";
import { recentCallDestination } from "@/core/calling/history";
import { nameOrAddress } from "@/db/contacts";
import type { callHistory } from "@/db/schema";
import { namespaces, resolveLanguage } from "@/i18n";
import { formatDateTime, isolateText } from "@/i18n/format";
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
  const visibleAvatars = useAvatarVisibility<(typeof calls)[number]>((entry) =>
    entry.groupId || entry.participantKeys.length > 1 ? "" : entry.peerKey,
  );
  const { colors, reduceMotion } = useTheme();
  const dockClearance = useTabBarClearance();

  return (
    <Animated.FlatList
      {...visibleAvatars}
      data={calls}
      keyExtractor={(entry) => entry.id}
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
          {calls.length > 0 && <Section>{t("calls:recents")}</Section>}
        </>
      }
      renderItem={({ item: entry }) => (
        <CallHistoryRow
          entry={entry}
          label={t(outcomes[entry.outcome])}
          date={formatDateTime(
            entry.startedAt,
            locale,
            typeof calendar?.uses24hourClock === "boolean"
              ? !calendar.uses24hourClock
              : undefined,
          )}
          participantCount={t("calls:participantCount", {
            count: Math.max(1, entry.participantKeys.length) + 1,
          })}
          colors={colors}
        />
      )}
      ListEmptyComponent={
        <IllustratedEmptyState
          artwork={<CallSignalArtwork />}
          title={t("calls:noRecents")}
          detail={t("calls:emptyHistory")}
        />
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
  const unsuccessful =
    entry.outcome !== "answered" && entry.outcome !== "completed";
  const detail = `${group ? `${participantCount} · ` : ""}${label} · ${isolateText(date)}`;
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
    <Card>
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
        accessibilityLabel={
          group
            ? t(
                destination.kind === "group"
                  ? "calls:openGroup"
                  : "calls:viewParticipants",
              )
            : t("calls:callPerson", {
                name: isolateText(name),
              })
        }
        onPress={open}
        trailing={
          <Icon
            name={unsuccessful ? "missed" : entry.direction}
            color={unsuccessful ? colors.danger : colors.accent}
          />
        }
      />
    </Card>
  );
}

const styles = StyleSheet.create({
  list: {
    paddingHorizontal: space.lg,
    paddingTop: space.sm,
    gap: space.xs,
  },
  emptyList: { flexGrow: 1 },
});
