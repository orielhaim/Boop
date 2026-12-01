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
  { label: "notes", kinds: [1] },
  { label: "pictures", kinds: [20] },
  { label: "videos", kinds: [21, 22, 34235, 34236] },
  { label: "articles", kinds: [30023] },
  { label: "polls", kinds: [1068] },
  { label: "reposts", kinds: [6, 16] },
  { label: "comments", kinds: [1111] },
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
        {contentTypes.map(({ label, kinds }) => (
          <PreferenceToggle
            key={label}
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
