import { router } from "expo-router";
import type { ReactNode } from "react";
import { View } from "react-native";
import { StyleSheet } from "react-native-unistyles";
import { GlassBackButton, backButtonSize } from "@/components/ui/back-button";
import { Ink } from "@/components/ui/kit";
import { space } from "@/theme";

export type ScreenHeaderProps = {
  title: string;
  action?: ReactNode;
  onBack?: () => void;
  showBack?: boolean;
};

export function ScreenHeader({
  title,
  action,
  onBack,
  showBack = true,
}: ScreenHeaderProps) {
  return (
    <View style={styles.row}>
      <View style={styles.side}>
        {showBack && (
          <GlassBackButton
            elevation="none"
            onPress={
              onBack ??
              (() => {
                if (router.canGoBack()) router.back();
                else router.replace("/");
              })
            }
          />
        )}
      </View>
      <Ink
        kind="heading"
        accessibilityRole="header"
        numberOfLines={2}
        style={styles.title}
      >
        {title}
      </Ink>
      <View style={[styles.side, styles.trailing]}>{action}</View>
    </View>
  );
}

const styles = StyleSheet.create({
  row: {
    minHeight: 56,
    flexDirection: "row",
    alignItems: "center",
    paddingHorizontal: space.lg,
    gap: space.sm,
  },
  side: { flex: 1, minWidth: backButtonSize, alignItems: "flex-start" },
  trailing: { alignItems: "flex-end" },
  title: { flexShrink: 1, textAlign: "center", paddingVertical: space.xs },
});
