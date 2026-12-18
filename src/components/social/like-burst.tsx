import { useEffect } from "react";
import { View } from "react-native";
import { StyleSheet } from "react-native-unistyles";
import Animated, {
  interpolate,
  useAnimatedStyle,
  useSharedValue,
  withTiming,
} from "react-native-reanimated";
import { Icon } from "@/components/ui/icon";

// Mounted only for a local like, so ordinary scrolling has no animation work.
export function LikeBurst({ color }: { color: string }) {
  const progress = useSharedValue(0);
  useEffect(() => {
    progress.set(withTiming(1, { duration: 330 }));
  }, [progress]);
  const heart = useAnimatedStyle(() => ({
    transform: [
      {
        scale: interpolate(
          progress.get(),
          [0, 0.24, 0.65, 1],
          [0.86, 1.26, 0.96, 1],
        ),
      },
    ],
  }));
  const rays = useAnimatedStyle(() => ({
    opacity: interpolate(progress.get(), [0, 0.18, 0.5, 1], [0, 1, 0.7, 0]),
    transform: [
      { scale: 0.58 + progress.get() * 0.68 },
      { rotate: `${progress.get() * 18}deg` },
    ],
  }));
  return (
    <View style={styles.mark} pointerEvents="none">
      <Animated.View style={[styles.rays, rays]}>
        {Array.from({ length: 6 }, (_, index) => (
          <View
            key={index}
            style={[
              styles.spoke,
              { transform: [{ rotate: `${index * 60}deg` }] },
            ]}
          >
            <View style={[styles.spark, { backgroundColor: color }]} />
          </View>
        ))}
      </Animated.View>
      <Animated.View style={heart}>
        <Icon name="heart" size={20} weight="fill" color={color} />
      </Animated.View>
    </View>
  );
}

const styles = StyleSheet.create({
  mark: {
    width: 20,
    height: 20,
    alignItems: "center",
    justifyContent: "center",
  },
  rays: { position: "absolute", width: 34, height: 34 },
  spoke: { ...StyleSheet.absoluteFillObject, alignItems: "center" },
  spark: { width: 2.5, height: 4, borderRadius: 2 },
});
