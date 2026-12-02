import { useTranslation } from "react-i18next";
import {
  SocialSettingsScreen,
  useSocialSettings,
} from "@/components/settings/social-settings-state";
import {
  ListGroup,
  ListRow,
  SettingsDescription,
} from "@/components/ui/list-group";
import { discoverEngagementLevel } from "@/core/social/mutations";

export default function EngagementSettings() {
  const { t } = useTranslation("social");
  const { settings, update, busy } = useSocialSettings();
  return (
    <SocialSettingsScreen title={t("settings.engagement")}>
      <SettingsDescription>{t("settings.engagementHelp")}</SettingsDescription>
      <ListGroup>
        {discoverEngagementLevel.options.map((level) => (
          <ListRow
            key={level}
            title={t(`settings.level.${level}`)}
            detail={t(`settings.levelHelp.${level}`)}
            detailLines={4}
            selected={settings?.discover_engagement === level}
            disabled={busy}
            onPress={() => {
              if (settings?.discover_engagement !== level)
                void update({ kind: "set_discover_engagement", level });
            }}
          />
        ))}
      </ListGroup>
    </SocialSettingsScreen>
  );
}
