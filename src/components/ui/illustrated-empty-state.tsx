import type { ReactNode } from "react";
import { View, type ViewProps } from "react-native";
import { StyleSheet } from "react-native-unistyles";
import { Ink } from "./kit";

export function IllustratedEmptyState({
  artwork,
  title,
  detail,
  compact = false,
  style,
  onLayout,
  children,
}: Pick<ViewProps, "style" | "onLayout"> & {
  artwork: ReactNode;
  title: string;
  detail?: string;
  compact?: boolean;
  children?: ReactNode;
}) {
  return (
    <View
      onLayout={onLayout}
      style={[styles.container, compact && styles.compact, style]}
    >
      <View
        accessibilityElementsHidden
        importantForAccessibility="no-hide-descendants"
        pointerEvents="none"
        style={[styles.artwork, compact && styles.compactArt]}
      >
        {artwork}
      </View>
      <View style={styles.copy}>
        <Ink
          textBreakStrategy="balanced"
          kind={compact ? "section" : "heading"}
          accessibilityRole="header"
          style={styles.text}
        >
          {title}
        </Ink>
        {detail && (
          <Ink
            kind={compact ? "description" : "body"}
            textBreakStrategy="balanced"
            muted
            style={styles.text}
          >
            {detail}
          </Ink>
        )}
      </View>
      {children}
    </View>
  );
}

const styles = StyleSheet.create(({ space }) => ({
  container: {
    flexGrow: 1,
    alignItems: "center",
    justifyContent: "center",
    gap: space.lg,
    paddingHorizontal: space.sm,
    paddingVertical: space.xl,
  },
  artwork: {
    width: "100%",
    maxWidth: 240,
    height: 152,
    alignItems: "center",
    justifyContent: "center",
  },
  compact: { gap: space.sm, paddingHorizontal: space.lg },
  compactArt: { height: 88, transform: [{ scale: 0.58 }] },
  copy: { width: "100%", maxWidth: 320, gap: space.sm },
  text: { textAlign: "center" },
}));
