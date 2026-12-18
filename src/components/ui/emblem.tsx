import { LinearGradient } from "expo-linear-gradient";
import { View } from "react-native";
import Animated, { FadeInUp } from "react-native-reanimated";
import { StyleSheet } from "react-native-unistyles";
import { useTheme } from "@/theme";
import { Icon, type IconName } from "./icon";

const arrive = FadeInUp.duration(200);

export function Emblem({
  icon,
  compact = false,
}: {
  icon: IconName;
  compact?: boolean;
}) {
  const { colors, reduceMotion, reduceTransparency } = useTheme();
  const size = compact ? 50 : 72;
  const tone = icon === "warning" ? colors.warning : colors.accent;
  return (
    <Animated.View
      pointerEvents="none"
      accessibilityElementsHidden
      importantForAccessibility="no-hide-descendants"
      entering={reduceMotion ? undefined : arrive}
      style={[styles.stage, { height: size + (compact ? 10 : 30) }]}
    >
      {!compact && !reduceTransparency && (
        <>
          <View style={[styles.ring, { borderColor: tone + "2A" }]}>
            <View
              style={[styles.satellite, { backgroundColor: tone + "66" }]}
            />
          </View>
          <View style={styles.star}>
            <Icon name="add" size={14} color={tone} weight="bold" />
          </View>
        </>
      )}
      <LinearGradient
        colors={[
          colors.grouped,
          reduceTransparency ? colors.grouped : colors.selected,
        ]}
        start={{ x: 0.15, y: 0 }}
        end={{ x: 0.85, y: 1 }}
        style={[
          styles.face,
          { height: size, width: size, borderRadius: size * 0.35 },
        ]}
      >
        <Icon
          name={icon}
          weight="duotone"
          size={compact ? 26 : 36}
          color={tone}
        />
      </LinearGradient>
    </Animated.View>
  );
}

const styles = StyleSheet.create(({ glass, colors, radius }) => ({
  stage: {
    alignItems: "center",
    justifyContent: "center",
    width: "100%",
    maxWidth: 172,
    alignSelf: "center",
  },
  face: {
    justifyContent: "center",
    alignItems: "center",
    borderCurve: "continuous",
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: colors.line,
    boxShadow: glass.shadow,
  },
  ring: {
    position: "absolute",
    width: 144,
    height: 51,
    borderRadius: radius.round,
    borderWidth: 1,
    transform: [{ rotate: "-14deg" }],
  },
  satellite: {
    position: "absolute",
    width: 7,
    height: 7,
    borderRadius: radius.round,
    start: 9,
    top: 2,
  },
  star: {
    position: "absolute",
    end: 24,
    top: 12,
    opacity: 0.72,
    transform: [{ rotate: "16deg" }],
  },
}));
