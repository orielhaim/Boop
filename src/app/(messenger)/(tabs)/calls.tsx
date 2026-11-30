import { useMinimizeOnScroll } from "@/components/navigation/dock-motion";
import { FeatureScreen } from "@/components/navigation/feature-screen";
import { useTranslation } from "react-i18next";
import { View } from "react-native";
import { StyleSheet } from "react-native-unistyles";
import { CallHistory } from "@/components/calls/call-history";
import { Screen } from "@/components/ui/kit";
import { CompactHeader } from "@/components/ui/messenger-ui";
import { space } from "@/theme";

export default function Calls() {
  return (
    <FeatureScreen feature="calls">
      <CallsTab />
    </FeatureScreen>
  );
}

function CallsTab() {
  const { t } = useTranslation("navigation");
  const onScroll = useMinimizeOnScroll();

  return (
    <Screen tab scroll={false}>
      <View style={styles.header}>
        <CompactHeader title={t("calls")} />
      </View>
      <CallHistory onScroll={onScroll} />
    </Screen>
  );
}

const styles = StyleSheet.create({
  header: { paddingHorizontal: space.lg, paddingBottom: space.sm },
});
