import { LinearGradient } from "expo-linear-gradient";
import { useEffect } from "react";
import { View } from "react-native";
import Animated, {
  useAnimatedStyle,
  useSharedValue,
  withSpring,
} from "react-native-reanimated";
import { StyleSheet } from "react-native-unistyles";
import { spring, useTheme } from "@/theme";
import { Icon, type IconName } from "./icon";

// A small stack of documents drops into its folder when the empty view opens.
export function FileStackArtwork({ icon }: { icon: IconName }) {
  const { colors, reduceMotion } = useTheme();
  const progress = useSharedValue(reduceMotion ? 1 : 0);
  useEffect(() => {
    progress.set(reduceMotion ? 1 : withSpring(1, { ...spring, damping: 15 }));
  }, [progress, reduceMotion]);
  const papers = useAnimatedStyle(() => ({
    transform: [
      { translateY: -15 * (1 - progress.get()) },
      { rotate: `${(1 - progress.get()) * -6}deg` },
    ],
  }));
  return (
    <View
      style={styles.scene}
      pointerEvents="none"
      accessibilityElementsHidden
      importantForAccessibility="no-hide-descendants"
    >
      <View style={[styles.star, styles.left]}>
        <Icon name="add" size={17} color={colors.accent} />
      </View>
      <View style={[styles.star, styles.right]}>
        <Icon name="add" size={12} color={colors.accent} />
      </View>
      <View style={styles.back} />
      <Animated.View style={[styles.pages, papers]}>
        <View style={[styles.page, styles.far]} />
        <View style={[styles.page, styles.near]}>
          <View style={styles.line} />
          <View style={[styles.line, styles.short]} />
        </View>
      </Animated.View>
      <LinearGradient
        colors={[colors.grouped, colors.raised]}
        style={styles.folder}
      >
        <View style={styles.stamp}>
          <Icon name={icon} size={29} weight="duotone" />
        </View>
      </LinearGradient>
    </View>
  );
}
const styles = StyleSheet.create(({ space, colors, radius, glass }) => ({
  scene: {
    width: 206,
    height: 140,
    justifyContent: "flex-end",
    alignItems: "center",
    direction: "ltr",
  },
  back: {
    position: "absolute",
    width: 132,
    height: 86,
    bottom: 11,
    backgroundColor: colors.accent + "40",
    borderRadius: radius.control,
  },
  pages: { position: "absolute", width: 124, height: 118, top: 10 },
  page: {
    position: "absolute",
    backgroundColor: colors.grouped,
    borderWidth: 1,
    borderColor: colors.line,
    borderRadius: radius.input,
    height: 96,
    width: 87,
    padding: space.md,
    gap: space.xs,
  },
  far: {
    left: 9,
    top: 9,
    backgroundColor: colors.selected,
    transform: [{ rotate: "-15deg" }],
  },
  near: { left: 32, top: 2, transform: [{ rotate: "9deg" }] },
  line: {
    height: 5,
    width: "90%",
    backgroundColor: colors.selected,
    borderRadius: radius.round,
  },
  short: { width: "55%" },
  folder: {
    width: 138,
    height: 77,
    marginBottom: 10,
    borderRadius: radius.group,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: colors.line,
    justifyContent: "center",
    alignItems: "center",
    boxShadow: glass.shadow,
  },
  stamp: {
    width: 50,
    height: 50,
    borderRadius: radius.control,
    justifyContent: "center",
    alignItems: "center",
    backgroundColor: colors.selected,
  },
  star: { position: "absolute", opacity: 0.52 },
  left: { left: 10, top: 30, transform: [{ rotate: "12deg" }] },
  right: { right: 9, top: 58, transform: [{ rotate: "-10deg" }] },
}));
