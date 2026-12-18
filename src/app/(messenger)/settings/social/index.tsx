import { router } from "expo-router";
import { useTranslation } from "react-i18next";
import { SettingsMenuRow } from "@/components/settings/menu-row";
import {
  SocialSettingsScreen,
  useSocialSettings,
} from "@/components/settings/social-settings-state";
import { useDialog } from "@/components/ui/dialog";
import {
  ListGroup,
  ListRow,
  PreferenceToggle,
} from "@/components/ui/list-group";

export default function SocialSettings() {
  const { t } = useTranslation("social");
  const { t: browse } = useTranslation("socialBrowse");
  const { t: security } = useTranslation("security");
  const { session, settings, busy, update } = useSocialSettings();
  const dialog = useDialog();
  const moderation = settings?.moderation;

  async function reset() {
    if (!session || busy) return;
    const choice = await dialog.show({
      title: browse("resetPersonalizationTitle"),
      message: browse("resetPersonalizationDetail"),
      tone: "danger",
      actions: [
        { label: browse("cancel"), tone: "cancel" },
        { label: browse("resetPersonalization"), tone: "danger" },
      ],
    });
    if (choice === 1) await update({ kind: "personalization_reset" });
  }

  return (
    <SocialSettingsScreen title={t("title")}>
      {settings && moderation && (
        <>
          <ListGroup title={t("discover")}>
            <PreferenceToggle
              title={t("settings.personalizedFeed")}
              icon="compass"
              detail={browse("personalizationDetail")}
              value={settings.personalization_enabled}
              disabled={busy}
              onChange={(enabled) =>
                void update({ kind: "personalization_enable", enabled })
              }
            />
            <ListRow
              title={browse("resetPersonalization")}
              icon="refresh"
              disabled={busy}
              onPress={() => void reset()}
            />
            <ListRow
              title={t("settings.engagement")}
              icon="poll"
              value={t(`settings.level.${settings.discover_engagement}`)}
              onPress={() => router.push("/settings/social/engagement")}
            />
          </ListGroup>
          <ListGroup title={t("settings.content")}>
            <PreferenceToggle
              title={t("moderation.filterSpam")}
              icon="lock"
              value={moderation.filter_spam}
              disabled={busy}
              onChange={(enabled) =>
                void update({
                  kind: "moderation_update",
                  change: { kind: "filter_spam", enabled },
                })
              }
            />
            <SettingsMenuRow
              title={t("moderation.sensitiveMedia")}
              icon="eyeOff"
              value={moderation.sensitive_media}
              options={[
                { value: "Show", label: t("moderation.sensitive_show") },
                { value: "Warn", label: t("moderation.sensitive_warn") },
                { value: "Hide", label: t("moderation.sensitive_hide") },
              ]}
              disabled={busy}
              onChange={(policy) =>
                void update({
                  kind: "moderation_update",
                  change: { kind: "sensitive_media", policy },
                })
              }
            />
            <SettingsMenuRow
              title={t("moderation.socialDistance")}
              icon="people"
              value={moderation.max_social_distance ?? 0}
              options={[
                { value: 0, label: t("moderation.distance_all") },
                { value: 1, label: t("moderation.distance_1") },
                { value: 2, label: t("moderation.distance_2") },
              ]}
              disabled={busy}
              onChange={(value) =>
                void update({
                  kind: "moderation_update",
                  change: {
                    kind: "social_distance",
                    maximum: value === 0 ? null : value,
                  },
                })
              }
            />
            <ListRow
              title={t("settings.contentTypes")}
              icon="filters"
              onPress={() => router.push("/settings/social/content-types")}
            />
          </ListGroup>
          <ListGroup title={t("settings.moderation")}>
            <ListRow
              title={t("moderationLists.mutedAccounts")}
              icon="person"
              onPress={() => router.push("/settings/social/muted-accounts")}
            />
            <ListRow
              title={t("moderationLists.mutedWords")}
              icon="quote"
              onPress={() => router.push("/settings/social/muted-words")}
            />
            <ListRow
              title={t("moderationLists.mutedHashtags")}
              icon="hashtag"
              onPress={() => router.push("/settings/social/muted-hashtags")}
            />
            <ListRow
              title={t("moderationLists.hiddenPosts")}
              icon="eyeOff"
              onPress={() => router.push("/settings/social/hidden-posts")}
            />
            <ListRow
              title={security("blockedUsers")}
              icon="lock"
              onPress={() => router.push("/settings/privacy/blocked")}
            />
          </ListGroup>
          <ListGroup>
            <ListRow
              title={t("notifications")}
              icon="bell"
              onPress={() => router.push("/settings/social/notifications")}
            />
            <ListRow
              title={t("settings.searchPrivacy")}
              icon="search"
              onPress={() => router.push("/settings/social/search-privacy")}
            />
          </ListGroup>
        </>
      )}
    </SocialSettingsScreen>
  );
}
