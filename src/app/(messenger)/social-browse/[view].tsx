import { router, useIsFocused, useLocalSearchParams } from "expo-router";
import { useMemo } from "react";
import { View } from "react-native";
import { StyleSheet } from "react-native-unistyles";
import { useTranslation } from "react-i18next";
import { z } from "zod";
import { FeatureScreen } from "@/components/navigation/feature-screen";
import { ScreenHeader } from "@/components/navigation/screen-header";
import {
  SocialConnectionsScreen,
  SocialLibraryScreen,
  SocialNotificationsScreen,
  SocialSearchScreen,
} from "@/components/social/browse-screens";
import { SocialFeed } from "@/components/social/following";
import { SocialListEditor } from "@/components/social/list-editor";
import { SocialEmptyState } from "@/components/social/empty-state";
import { SocialNotificationSettings } from "@/components/social/notification-settings";
import { SocialTermsGate } from "@/components/social/terms";
import { useSocialNavigation } from "@/components/social/navigation";
import { Screen } from "@/components/ui/kit";
import { CompactAction } from "@/components/ui/messenger-ui";
import { feedSourceSchema, hexId } from "@/core/social/wire";

const targetSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("event"), id: hexId }),
  z.object({
    kind: z.literal("address"),
    coordinate: z.string().min(1).max(512),
  }),
  z.object({
    kind: z.literal("external"),
    identifier: z.string().min(1).max(512),
  }),
]);

function routeValue<T extends z.ZodType>(
  input: unknown,
  schema: T,
): z.output<T> | undefined {
  if (typeof input !== "string" || input.length > 4096) return;
  try {
    const parsed = schema.safeParse(JSON.parse(input));
    if (parsed.success) return parsed.data;
  } catch {
    return undefined;
  }
}

export default function SocialBrowseRoute() {
  return (
    <FeatureScreen feature="social">
      <SocialTermsGate>
        <SocialBrowse />
      </SocialTermsGate>
    </FeatureScreen>
  );
}

function SocialBrowse() {
  const { view, source, target, reply, title, key, direction } =
    useLocalSearchParams();
  const focused = useIsFocused();
  const { t } = useTranslation("social");
  const { t: browse } = useTranslation("socialBrowse");
  const navigation = useSocialNavigation();
  const feed = useMemo(() => routeValue(source, feedSourceSchema), [source]);
  const thread = useMemo(() => routeValue(target, targetSchema), [target]);
  const replyId = hexId.safeParse(reply);
  const connectionKey = hexId.safeParse(key);
  const connectionDirection = z
    .enum(["following", "followers", "shared"])
    .safeParse(direction);
  if (
    view === "connections" &&
    connectionKey.success &&
    connectionDirection.success
  ) {
    return (
      <Screen
        scroll={false}
        navigationHeader={
          <ScreenHeader
            title={
              connectionDirection.data === "shared"
                ? browse("sharedConnectionsTitle")
                : browse(connectionDirection.data)
            }
          />
        }
      >
        <SocialConnectionsScreen
          publicKey={connectionKey.data}
          direction={connectionDirection.data}
          active={focused}
        />
      </Screen>
    );
  }
  if (view === "notification-settings") {
    return (
      <Screen navigationHeader={<ScreenHeader title={t("alerts.settings")} />}>
        <SocialNotificationSettings />
      </Screen>
    );
  }
  if (view === "manage-lists") {
    return (
      <Screen
        scroll={false}
        navigationHeader={<ScreenHeader title={t("listEditor.title")} />}
      >
        <SocialListEditor />
      </Screen>
    );
  }
  if (view === "search" || view === "notifications" || view === "library") {
    return (
      <Screen
        scroll={false}
        navigationHeader={
          <ScreenHeader
            title={t(view)}
            action={
              view === "library" ? (
                <CompactAction
                  icon="edit"
                  iconOnly
                  label={t("listEditor.title")}
                  onPress={() =>
                    router.push({
                      pathname: "/social-browse/[view]",
                      params: { view: "manage-lists" },
                    })
                  }
                />
              ) : view === "notifications" ? (
                <CompactAction
                  icon="settings"
                  iconOnly
                  label={t("alerts.settings")}
                  onPress={() =>
                    router.push({
                      pathname: "/social-browse/[view]",
                      params: { view: "notification-settings" },
                    })
                  }
                />
              ) : undefined
            }
          />
        }
      >
        {view === "search" ? (
          <SocialSearchScreen />
        ) : view === "notifications" ? (
          <SocialNotificationsScreen />
        ) : (
          <SocialLibraryScreen />
        )}
      </Screen>
    );
  }

  let heading = t("title");
  let body = <SocialEmptyState scene="unavailable" />;
  if (view === "feed" && feed) {
    heading =
      typeof title === "string" && title ? title.slice(0, 120) : t("title");
    body = (
      <SocialFeed
        feed={feed}
        active={focused}
        header={
          feed.kind === "bookmarks" && feed.identifier === null ? (
            <View style={styles.bookmarkActions}>
              <CompactAction
                icon="lock"
                label={browse("privateBookmarks")}
                onPress={() =>
                  navigation.openFeed(
                    { kind: "private_bookmarks", identifier: null },
                    browse("privateBookmarks"),
                  )
                }
              />
              <CompactAction
                icon="archive"
                label={t("library")}
                onPress={navigation.library}
              />
            </View>
          ) : undefined
        }
      />
    );
  } else if (view === "thread" && thread) {
    heading = t("post.title");
    body = <SocialFeed thread={thread} reply={replyId.data} active={focused} />;
  }
  return (
    <Screen scroll={false} navigationHeader={<ScreenHeader title={heading} />}>
      {body}
    </Screen>
  );
}

const styles = StyleSheet.create(({ space }) => ({
  bookmarkActions: {
    flexDirection: "row",
    flexWrap: "wrap",
    justifyContent: "center",
    gap: space.sm,
    marginVertical: space.sm,
    paddingHorizontal: space.lg,
  },
}));
