import { useCallback, useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { ActivityIndicator, Pressable, View } from "react-native";
import Animated, {
  Easing,
  useAnimatedStyle,
  useDerivedValue,
  useSharedValue,
  withTiming,
} from "react-native-reanimated";
import { Canvas, Fill, Shader, Skia, type Uniforms } from "react-native-skia";
import { StyleSheet } from "react-native-unistyles";
import { scheduleOnRN } from "react-native-worklets";
import { Icon, Ink, tapFeedback } from "@/components/ui/kit";
import { motion, useTheme } from "@/theme";

// One draw call. The opaque field fractures in a wave from the point of
// contact. Two layers of grains drift along the wave and fade behind it.
// No clocks or per-particle views run while scrolling past a hidden image.
const effect = Skia.RuntimeEffect.Make(`
uniform float2 extent;
uniform float2 origin;
uniform float progress;

float hash21(float2 p) {
  float3 v = fract(p.xyx * float3(0.1031, 0.11369, 0.13787));
  v += dot(v, v.yzx + 19.19);
  return fract((v.x + v.y) * v.z);
}

float dust(float2 p, float size, float drift) {
  float2 cell = floor(p / size);
  float seed = hash21(cell);
  float2 offset = float2(seed, hash21(cell + 31.5)) - 0.5;
  float2 delta = (fract(p / size) - 0.5 - offset * 0.73) * size;
  float radius = (0.28 + seed * seed * 0.87) * (1.0 + drift * 0.72);
  return (1.0 - smoothstep(radius - 0.42, radius + 0.42, length(delta))) * (0.28 + 0.72 * seed);
}

half4 main(float2 p) {
  float2 v = p - origin;
  float distanceToTap = length(v);
  float2 radial = v / max(distanceToTap, 0.01);
  float2 tangent = float2(-radial.y, radial.x);
  float farthest = length(max(origin, extent - origin));
  float wave = progress * (farthest + 110.0) - 25.0;
  float noise = hash21(floor(p / 2.35)) - 0.5;
  float d = distanceToTap - wave + 21.0 * noise + 4.0 * sin(p.x * 0.11 + p.y * 0.083);
  float solid = smoothstep(-11.0, 6.0, d);
  float front = (1.0 - smoothstep(0.0, 48.0, abs(d + 8.0))) * smoothstep(0.0, 0.08, progress);
  float2 wind = radial * 34.0 + tangent * (12.0 * sin(distanceToTap * 0.04));
  float grains = dust(p - wind * front, 5.2, front) +
    0.78 * dust(p + 45.0 - (wind + tangent * 12.0) * front * 0.52, 3.5, front);
  float sparks = clamp(grains * (0.52 + front), 0.0, 1.0);
  float alpha = max(solid, sparks * smoothstep(-56.0, -12.0, d));
  float tone = 0.335 + 0.08 * noise + 0.11 * (1.0 - p.y / max(extent.y, 1.0));
  float3 base = float3(tone - 0.025, tone, tone + 0.055);
  float3 color = mix(base, float3(0.94, 0.97, 1.0), sparks);
  return half4(color * alpha, alpha);
}
`);

// A verified file can still take several frames to decode. Only the decoder
// for the current URI may uncover this surface. A rejected image has its own
// error UI so it never leaves a permanently spinning cover.
export function useSpoilerFrame(uri: string | undefined) {
  const [frame, setFrame] = useState<{ uri: string; failed: boolean }>();
  const onDisplay = useCallback(() => {
    if (uri) setFrame({ uri, failed: false });
  }, [uri]);
  const onError = useCallback(() => {
    if (uri) setFrame({ uri, failed: true });
  }, [uri]);
  return {
    onDisplay,
    onError,
    ready: !!frame && frame.uri === uri,
    failed: !!frame && frame.uri === uri && frame.failed,
  };
}

export function SpoilerPlaceholder() {
  const { colors } = useTheme();
  return (
    <View pointerEvents="none" style={[styles.cover, styles.opaque]}>
      <Icon name="eyeOff" size={22} color={colors.onMedia} />
    </View>
  );
}

export function ImageSpoiler({
  hidden,
  ready = true,
  canReveal = true,
  onReveal,
}: {
  hidden: boolean;
  ready?: boolean;
  canReveal?: boolean;
  onReveal(): void | false;
}) {
  const { t } = useTranslation("messages");
  const { colors, reduceMotion } = useTheme();
  const [size, setSize] = useState({ width: 0, height: 0 });
  const [touch, setTouch] = useState<{ x: number; y: number }>();
  const progress = useSharedValue(0);
  const actionable = canReveal && ready;
  const appear = useSharedValue(0);
  useEffect(() => {
    if (!actionable) appear.set(0);
    else
      appear.set(reduceMotion ? 1 : withTiming(1, { duration: motion.image }));
  }, [actionable, appear, reduceMotion]);
  const uniforms = useDerivedValue<Uniforms>(() => ({
    extent: [size.width, size.height],
    origin: [touch?.x ?? size.width / 2, touch?.y ?? size.height / 2],
    progress: canReveal ? progress.get() : 0,
  }));
  const badge = useAnimatedStyle(() => ({
    opacity: appear.get() * Math.max(0, 1 - progress.get() * 6),
    transform: [{ scale: 0.9 + 0.1 * appear.get() - 0.16 * progress.get() }],
  }));
  if (touch && !canReveal) setTouch(undefined);
  useEffect(() => {
    if (!canReveal) {
      progress.set(0);
      return;
    }
    if (!touch || hidden || !ready) return;
    if (reduceMotion || !effect) return;
    // A constant-speed wave keeps the particle front visible across the
    // entire photo, including on the first frame after a slow decode.
    progress.set(
      withTiming(
        1,
        { duration: motion.themeReveal, easing: Easing.linear },
        (finished) => {
          if (finished) scheduleOnRN(setTouch, undefined);
        },
      ),
    );
  }, [canReveal, hidden, progress, ready, reduceMotion, touch]);
  if (!hidden && (!touch || (ready && (reduceMotion || !effect)))) return null;
  const waiting = canReveal && !ready;
  return (
    <View
      style={[
        styles.cover,
        (hidden || waiting || !effect || reduceMotion) && styles.opaque,
      ]}
      pointerEvents={actionable ? "auto" : "none"}
      onLayout={({ nativeEvent: { layout } }) => {
        const { width, height } = layout;
        setSize((previous) =>
          previous.width === width && previous.height === height
            ? previous
            : { width, height },
        );
      }}
    >
      {effect && !reduceMotion && size.width > 0 && size.height > 0 && (
        <Canvas style={StyleSheet.absoluteFill} pointerEvents="none">
          <Fill>
            <Shader source={effect} uniforms={uniforms} />
          </Fill>
        </Canvas>
      )}
      {waiting && <ActivityIndicator color={colors.onMedia} />}
      {actionable && (
        <Pressable
          style={styles.reveal}
          accessibilityRole="button"
          accessibilityLabel={t("revealSpoiler")}
          delayLongPress={400}
          onLongPress={() => {}}
          onPress={(event) => {
            event.stopPropagation();
            if (touch || !hidden) return;
            const { locationX, locationY } = event.nativeEvent;
            if (onReveal() === false) return;
            tapFeedback();
            progress.set(0);
            setTouch({ x: locationX, y: locationY });
          }}
        >
          <Animated.View pointerEvents="none" style={[styles.badge, badge]}>
            <Icon name="eyeOff" size={19} color={colors.onMedia} />
            {size.width >= 138 && (
              <Ink kind="caption" numberOfLines={1} style={styles.label}>
                {t("spoiler")}
              </Ink>
            )}
          </Animated.View>
        </Pressable>
      )}
    </View>
  );
}

const styles = StyleSheet.create(({ colors, space, radius }) => ({
  cover: {
    ...StyleSheet.absoluteFillObject,
    alignItems: "center",
    justifyContent: "center",
    overflow: "hidden",
  },
  reveal: {
    ...StyleSheet.absoluteFillObject,
    alignItems: "center",
    justifyContent: "center",
  },
  opaque: { backgroundColor: "#59606c" },
  badge: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "center",
    backgroundColor: "rgba(21,26,35,0.70)",
    borderRadius: radius.round,
    paddingVertical: space.sm,
    paddingHorizontal: space.md,
    gap: space.xs,
  },
  label: { flexShrink: 1, color: colors.onMedia, fontWeight: "600" },
}));
