import { useEffect } from "react";
import { View } from "react-native";
import Animated, {
  useAnimatedStyle,
  useSharedValue,
  withSequence,
  withSpring,
  withTiming,
} from "react-native-reanimated";
import { StyleSheet } from "react-native-unistyles";
import { Icon } from "@/components/ui/kit";
import { spring, useTheme } from "@/theme";

const wave = [
  4, 12, 20, 34, 22, 44, 27, 16, 8, 13, 20, 27, 23, 16, 8, 13, 24, 15, 30, 39,
  22, 14, 8, 4,
];

export function CallSignalArtwork({ feedback = true }: { feedback?: boolean }) {
  const { colors, reduceMotion } = useTheme();
  const energy = useSharedValue(feedback ? 1 : 0.35);
  const tilt = useSharedValue(0);
  useEffect(() => {
    energy.set(
      reduceMotion
        ? feedback
          ? 1
          : 0.35
        : withSpring(feedback ? 1 : 0.35, spring),
    );
    tilt.set(
      !reduceMotion && feedback
        ? withSequence(
            withTiming(-9, { duration: 80 }),
            withTiming(7, { duration: 95 }),
            withSpring(0, spring),
          )
        : 0,
    );
  }, [feedback, reduceMotion, tilt, energy]);
  const signal = useAnimatedStyle(() => ({
    transform: [{ scaleY: energy.get() }],
  }));
  const receiver = useAnimatedStyle(() => ({
    transform: [{ rotate: `${tilt.get()}deg` }],
  }));

  return (
    <View style={styles.scene}>
      <View style={[styles.ring, styles.outerRing]}>
        <View style={[styles.marker, styles.firstMarker]} />
        <View style={[styles.marker, styles.secondMarker]} />
      </View>
      <View style={[styles.ring, styles.innerRing]} />
      <View style={styles.axis} />
      <Animated.View style={[styles.waveform, signal]}>
        {wave.map((height, index) => (
          <View
            key={index}
            style={[styles.bar, { height }, height >= 20 && styles.strongBar]}
          />
        ))}
      </Animated.View>
      <Animated.View style={[styles.receiver, receiver]}>
        <View style={styles.receiverFace}>
          <Icon name="phone" size={32} weight="duotone" color={colors.accent} />
        </View>
      </Animated.View>
    </View>
  );
}

const styles = StyleSheet.create(({ colors, radius }) => ({
  scene: {
    width: "100%",
    maxWidth: 228,
    height: 152,
    alignItems: "center",
    justifyContent: "center",
  },
  ring: {
    position: "absolute",
    borderWidth: 1,
    borderColor: colors.line,
    borderRadius: radius.round,
  },
  outerRing: { width: 140, height: 140 },
  innerRing: { width: 102, height: 102, backgroundColor: colors.recessed },
  marker: {
    position: "absolute",
    width: 7,
    height: 7,
    borderRadius: radius.round,
    backgroundColor: colors.selected,
    borderWidth: 1,
    borderColor: colors.line,
  },
  firstMarker: { top: 12, end: 24 },
  secondMarker: { bottom: 13, start: 23 },
  axis: {
    position: "absolute",
    width: "94%",
    height: 1,
    backgroundColor: colors.line,
  },
  waveform: {
    width: "94%",
    flexDirection: "row",
    justifyContent: "space-between",
    alignItems: "center",
  },
  bar: { width: 3, borderRadius: radius.round, backgroundColor: colors.line },
  strongBar: { backgroundColor: colors.accent, opacity: 0.22 },
  receiver: {
    position: "absolute",
    width: 74,
    height: 74,
    borderWidth: 1,
    borderBottomWidth: 3,
    borderColor: colors.line,
    borderRadius: radius.round,
    alignItems: "center",
    justifyContent: "center",
    backgroundColor: colors.raised,
  },
  receiverFace: {
    width: 58,
    height: 58,
    borderRadius: radius.round,
    alignItems: "center",
    justifyContent: "center",
    backgroundColor: colors.selected,
  },
}));
