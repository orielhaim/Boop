import { type ReactNode, useSyncExternalStore } from "react";
import { Linking } from "react-native";
import { useTranslation } from "react-i18next";
import { ScreenHeader } from "@/components/navigation/screen-header";
import { useDialog } from "@/components/ui/dialog";
import { Empty, Screen } from "@/components/ui/kit";
import {
  ListGroup,
  ListRow,
  SettingsDescription,
} from "@/components/ui/list-group";
import { useLocal } from "@/services/local-context";

export const socialContentPolicyUrl =
  "https://boop.orielhaim.com/social-policy";

export function useSocialTermsAccepted() {
  const { socialTerms } = useLocal();
  return useSyncExternalStore(socialTerms.subscribe, socialTerms.getState);
}

export function SocialTermsGate({
  children,
  tab = false,
}: {
  children: ReactNode;
  tab?: boolean;
}) {
  const { t } = useTranslation("social");
  const { acceptSocialTerms } = useLocal();
  const accepted = useSocialTermsAccepted();
  const dialog = useDialog();
  if (accepted) return children;
  return (
    <Screen
      tab={tab}
      navigationHeader={tab ? undefined : <ScreenHeader title={t("title")} />}
    >
      <Empty
        icon="social"
        title={t("terms.title")}
        detail={t("terms.detail")}
      />
      <SettingsDescription>{t("terms.summary")}</SettingsDescription>
      <ListGroup>
        <ListRow
          title={t("terms.read")}
          icon="info"
          onPress={() => {
            void Linking.openURL(socialContentPolicyUrl).catch(() =>
              dialog.show({ title: t("terms.openFailed"), tone: "error" }),
            );
          }}
        />
        <ListRow
          title={t("terms.accept")}
          icon="check"
          onPress={() => {
            try {
              acceptSocialTerms();
            } catch {
              void dialog.show({ title: t("terms.saveFailed"), tone: "error" });
            }
          }}
        />
      </ListGroup>
    </Screen>
  );
}
