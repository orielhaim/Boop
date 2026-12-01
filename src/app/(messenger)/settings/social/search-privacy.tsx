import { Linking } from "react-native";
import { useTranslation } from "react-i18next";
import {
  SocialSettingsScreen,
  useSocialRelaySearch,
  useSocialSettings,
} from "@/components/settings/social-settings-state";
import { socialContentPolicyUrl } from "@/components/social/terms";
import { useDialog } from "@/components/ui/dialog";
import {
  ListGroup,
  ListRow,
  PreferenceToggle,
  SettingsDescription,
} from "@/components/ui/list-group";
import { useLocal } from "@/services/local-context";

export default function SocialSearchPrivacy() {
  const { t } = useTranslation("social");
  const { t: browse } = useTranslation("socialBrowse");
  const { session } = useSocialSettings();
  const { social, setSocialRelaySearch } = useLocal();
  const enabled = useSocialRelaySearch();
  const dialog = useDialog();

  async function change(next: boolean) {
    if (!session) return;
    if (next) {
      const selection = await dialog.show({
        title: t("settings.allowRelaySearch"),
        message: browse("searchRelayConsentDetail"),
        actions: [
          { label: browse("cancel"), tone: "cancel" },
          { label: t("settings.allow"), tone: "primary" },
        ],
      });
      if (selection !== 1) return;
    }
    if (social.getState().session !== session) return;
    try {
      setSocialRelaySearch(next);
    } catch {
      void dialog.show({ title: t("settings.saveFailed"), tone: "error" });
    }
  }

  return (
    <SocialSettingsScreen title={t("settings.searchPrivacy")}>
      <ListGroup title={t("search")}>
        <PreferenceToggle
          title={t("settings.allowRelaySearch")}
          value={enabled}
          onChange={(next) => void change(next)}
        />
      </ListGroup>
      <SettingsDescription>{t("settings.relaySearchHelp")}</SettingsDescription>
      <ListGroup title={t("settings.privacy")}>
        <ListRow
          title={t("terms.read")}
          icon="info"
          onPress={() => {
            void Linking.openURL(socialContentPolicyUrl).catch(() =>
              dialog.show({ title: t("terms.openFailed"), tone: "error" }),
            );
          }}
        />
      </ListGroup>
      <SettingsDescription>{t("settings.privacyHelp")}</SettingsDescription>
    </SocialSettingsScreen>
  );
}
