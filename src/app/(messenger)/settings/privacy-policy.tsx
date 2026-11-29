import { ScreenHeader } from "@/components/navigation/screen-header";
import { Ink, Screen, Section } from "@/components/ui/kit";
import { ListGroup, ListRow } from "@/components/ui/list-group";
import { namespaces } from "@/i18n";
import { useTranslation } from "react-i18next";

export default function PrivacyPolicy() {
  const { t } = useTranslation(namespaces);

  return (
    <Screen
      navigationHeader={<ScreenHeader title={t("security:privacyPolicy")} />}
    >
      <Ink kind="caption">{t("security:privacyPolicyIntro")}</Ink>

      <Section>{t("security:privacyPolicyEncryptionTitle")}</Section>
      <Ink>{t("security:privacyPolicyEncryptionBody")}</Ink>

      <Section>{t("security:privacyPolicyStorageTitle")}</Section>
      <Ink>{t("security:privacyPolicyStorageBody")}</Ink>

      <Section>{t("security:privacyPolicyNetworkTitle")}</Section>
      <Ink>{t("security:privacyPolicyNetworkBody")}</Ink>

      <Section>{t("security:privacyPolicyTelemetryTitle")}</Section>
      <Ink>{t("security:privacyPolicyTelemetryBody")}</Ink>

      <ListGroup title={t("security:privacyPolicySummary")}>
        <ListRow
          title={t("security:privacyPolicyNoAds")}
          icon="lock"
        />
        <ListRow
          title={t("security:privacyPolicyLocalKeys")}
          icon="key"
        />
      </ListGroup>
    </Screen>
  );
}
