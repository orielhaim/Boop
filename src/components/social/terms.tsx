import { type ReactNode, useSyncExternalStore } from "react";
import { ScrollView, View } from "react-native";
import { StyleSheet } from "react-native-unistyles";
import { BoopLinkRow } from "@/components/ui/boop-link-row";
import { useTheme } from "@/theme";
import { SocialEmptyState } from "./empty-state";
import { useTranslation } from "react-i18next";
import { ScreenHeader } from "@/components/navigation/screen-header";
import { useDialog } from "@/components/ui/dialog";
import { Action, Icon, Screen } from "@/components/ui/kit";
import { ListGroup, ListRow } from "@/components/ui/list-group";
import { useLocal } from "@/services/local-context";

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
  const { colors } = useTheme();
  const dialog = useDialog();
  if (accepted) return children;
  return (
    <Screen
      scroll={false}
      topInset
      navigationHeader={tab ? undefined : <ScreenHeader title={t("title")} />}
    >
      <ScrollView contentContainerStyle={styles.content}>
        <SocialEmptyState
          scene="community"
          title={t("terms.title")}
          detail={t("terms.detail")}
        />
        <ListGroup>
          <ListRow
            title={t("terms.respect")}
            detail={t("terms.summary")}
            detailLines={0}
            icon="people"
          />
          <ListRow
            title={t("terms.report")}
            detail={t("terms.reportHelp")}
            detailLines={0}
            icon="report"
          />
          <ListRow
            title={t("terms.public")}
            detail={t("terms.publicHelp")}
            detailLines={0}
            icon="connection"
          />
          <BoopLinkRow page="social" />
        </ListGroup>
      </ScrollView>
      <View style={styles.footer}>
        <Action
          style={styles.accept}
          variant="prominent"
          onPress={() => {
            try {
              acceptSocialTerms();
            } catch {
              void dialog.show({ title: t("terms.saveFailed"), tone: "error" });
            }
          }}
        >
          {t("terms.accept")}
          <Icon name="continue" size={20} color={colors.outgoingInk} />
        </Action>
      </View>
    </Screen>
  );
}

const styles = StyleSheet.create(({ space }) => ({
  content: {
    width: "100%",
    maxWidth: 720,
    alignSelf: "center",
    paddingHorizontal: space.lg,
    gap: space.md,
    paddingBottom: space.md,
  },
  footer: {
    alignSelf: "center",
    width: "100%",
    maxWidth: 720,
    paddingHorizontal: space.lg,
    paddingVertical: space.sm,
  },
  accept: { alignSelf: "stretch" },
}));
