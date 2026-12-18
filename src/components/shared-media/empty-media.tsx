import { LinearGradient } from "expo-linear-gradient";
import { useEffect } from "react";
import { useTranslation } from "react-i18next";
import { View } from "react-native";
import Animated, {
  useAnimatedStyle,
  useSharedValue,
  withSpring,
} from "react-native-reanimated";
import Svg, { Circle, Path } from "react-native-svg";
import { StyleSheet } from "react-native-unistyles";
import { openingPalette } from "@/components/opening/brand";
import { FileStackArtwork } from "@/components/ui/file-stack-artwork";
import { IllustratedEmptyState } from "@/components/ui/illustrated-empty-state";
import { Icon } from "@/components/ui/kit";
import type { MediaCategory } from "@/core/marmot/shared-media";
import { motion, useTheme } from "@/theme";

function PhotoPrints() {
  const { theme, colors, reduceMotion } = useTheme();
  const ink = openingPalette[theme];
  const fan = useSharedValue(reduceMotion ? 1 : 0);
  useEffect(() => {
    fan.set(reduceMotion ? 1 : withSpring(1, motion.settle));
  }, [fan, reduceMotion]);
  const rear = useAnimatedStyle(() => ({
    transform: [
      { translateX: -29 * fan.get() },
      { rotate: `${-12 * fan.get()}deg` },
    ],
  }));
  const front = useAnimatedStyle(() => ({
    transform: [
      { translateX: 25 * fan.get() },
      { translateY: 8 * fan.get() },
      { rotate: `${9 * fan.get()}deg` },
    ],
  }));
  return (
    <View style={styles.prints}>
      <Animated.View style={[styles.print, rear]}>
        <LinearGradient colors={[ink.bright, ink.edge]} style={styles.photo}>
          <View style={styles.play}>
            <Icon name="play" color={colors.onMedia} size={21} weight="fill" />
          </View>
        </LinearGradient>
      </Animated.View>
      <Animated.View style={[styles.print, front]}>
        <LinearGradient colors={[ink.haze, ink.bright]} style={styles.photo}>
          <Svg width="100%" height="100%" viewBox="0 0 108 86">
            <Circle cx={79} cy={24} r={11} fill={ink.glint} />
            <Path d="M0 68 L27 34 Q31 29 35 34 L67 74 L0 86Z" fill={ink.edge} />
            <Path
              d="M0 79 Q28 66 46 68 L63 48 Q68 42 73 48 L108 83 V86H0Z"
              fill={ink.deep}
            />
            <Path d="M0 79 Q62 78 108 59 V86H0Z" fill={colors.outgoing} />
          </Svg>
        </LinearGradient>
      </Animated.View>
    </View>
  );
}

function AudioArt({ voice }: { voice: boolean }) {
  const { colors, reduceMotion } = useTheme();
  const reveal = useSharedValue(reduceMotion ? 1 : 0);
  useEffect(() => {
    reveal.set(
      reduceMotion ? 1 : withSpring(1, { ...motion.settle, damping: 14 }),
    );
  }, [reduceMotion, reveal]);
  const appear = useAnimatedStyle(() => ({
    transform: [{ scaleY: 0.08 + reveal.get() * 0.92 }],
  }));
  return (
    <View style={styles.audio}>
      <View style={styles.track} />
      <View style={styles.disk}>
        <Icon
          name={voice ? "microphone" : "audio"}
          size={46}
          weight="duotone"
        />
      </View>
      <View style={styles.recording}>
        <Icon name="play" weight="fill" size={19} color={colors.outgoingInk} />
        <Animated.View style={[styles.wave, appear]}>
          {[
            5, 10, 17, 12, 6, 24, 18, 11, 6, 14, 19, 26, 17, 9, 6, 13, 8, 5,
          ].map((height, index) => (
            <View
              key={index}
              style={[styles.bar, { height, opacity: index > 10 ? 0.54 : 1 }]}
            />
          ))}
        </Animated.View>
      </View>
    </View>
  );
}

export function EmptyMedia({
  category,
  compact,
  title,
}: {
  category: MediaCategory;
  compact: boolean;
  title?: string;
}) {
  const { t } = useTranslation("messages");
  return (
    <IllustratedEmptyState
      compact={compact}
      artwork={
        category === "visual" ? (
          <PhotoPrints />
        ) : category === "files" ? (
          <FileStackArtwork icon="file" />
        ) : (
          <AudioArt key={category} voice={category === "voice"} />
        )
      }
      title={title ?? t(`sharedMedia.emptyCategory.${category}`)}
      detail={compact ? undefined : t(`sharedMedia.categoryHelp.${category}`)}
    />
  );
}

const styles = StyleSheet.create(({ colors, radius, glass, space }) => ({
  prints: {
    width: 200,
    height: 150,
    alignItems: "center",
    justifyContent: "center",
    direction: "ltr",
  },
  print: {
    position: "absolute",
    backgroundColor: colors.grouped,
    padding: 6,
    paddingBottom: 14,
    borderRadius: radius.group,
    boxShadow: glass.shadow,
  },
  play: { marginRight: 53 },
  photo: {
    width: 108,
    height: 86,
    overflow: "hidden",
    borderRadius: radius.input,
    justifyContent: "center",
    alignItems: "center",
  },
  audio: {
    width: 206,
    height: 140,
    direction: "ltr",
    alignItems: "center",
    justifyContent: "center",
  },
  track: {
    position: "absolute",
    width: 194,
    height: 72,
    borderRadius: radius.round,
    borderColor: colors.line,
    borderWidth: 1,
    transform: [{ rotate: "-18deg" }],
  },
  disk: {
    width: 98,
    height: 98,
    borderRadius: radius.round,
    alignItems: "center",
    justifyContent: "center",
    backgroundColor: colors.selected,
    borderWidth: 6,
    borderColor: colors.grouped,
    marginBottom: space.lg,
    boxShadow: glass.shadow,
  },
  recording: {
    position: "absolute",
    bottom: 6,
    flexDirection: "row",
    alignItems: "center",
    gap: space.sm,
    backgroundColor: colors.outgoing,
    paddingVertical: space.sm,
    paddingHorizontal: space.lg,
    borderRadius: radius.round,
    boxShadow: glass.shadow,
  },
  wave: { flexDirection: "row", gap: 2, alignItems: "center" },
  bar: {
    width: 3,
    borderRadius: radius.round,
    backgroundColor: colors.outgoingInk,
  },
}));
