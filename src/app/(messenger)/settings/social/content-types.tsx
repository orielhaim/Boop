import { useTranslation } from "react-i18next";
import {
  SocialSettingsScreen,
  useSocialSettings,
} from "@/components/settings/social-settings-state";
import {
  ListGroup,
  PreferenceToggle,
  SettingsDescription,
} from "@/components/ui/list-group";

const contentTypes = [
  { label: "notes", icon: "chat", kinds: [1] },
  { label: "pictures", icon: "media", kinds: [20] },
  { label: "videos", icon: "play", kinds: [21, 22, 34235, 34236] },
  { label: "articles", icon: "documentFile", kinds: [30023] },
  { label: "polls", icon: "poll", kinds: [1068] },
  { label: "reposts", icon: "repeat", kinds: [6, 16] },
  { label: "comments", icon: "quote", kinds: [1111] },
] as const;

export default function SocialContentTypes() {
  const { t } = useTranslation("social");
  const { settings, busy, update } = useSocialSettings();
  return (
    <SocialSettingsScreen title={t("settings.contentTypes")}>
      <SettingsDescription>
        {t("settings.contentTypesHelp")}
      </SettingsDescription>
      <ListGroup>
        {contentTypes.map(({ label, icon, kinds }) => (
          <PreferenceToggle
            key={label}
            icon={icon}
            title={t(`settings.kind.${label}`)}
            value={kinds.every(
              (kind) => !settings?.moderation.excluded_kinds.includes(kind),
            )}
            disabled={busy}
            onChange={(show) =>
              void update({
                kind: "moderation_update",
                change: {
                  kind: "excluded_kinds",
                  event_kinds: [...kinds],
                  excluded: !show,
                },
              })
            }
          />
        ))}
      </ListGroup>
    </SocialSettingsScreen>
  );
}
