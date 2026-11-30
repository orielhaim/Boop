import { GaussianBlurView } from "expo-backdrop";
import type { ReactNode } from "react";
import { Platform, StyleSheet, type ViewProps } from "react-native";
import Animated, {
  useAnimatedProps,
  useAnimatedStyle,
  type AnimatedProps,
  type SharedValue,
} from "react-native-reanimated";

const AnimatedBlur = Animated.createAnimatedComponent(GaussianBlurView);

export function DockMorph({
  clarity,
  blur = 18,
  fade = true,
  minScale,
  reduceMotion,
  children,
  style,
  ...props
}: Omit<ViewProps, "style"> & {
  style?: AnimatedProps<ViewProps>["style"];
  clarity: SharedValue<number>;
  blur?: number;
  fade?: boolean;
  minScale: number;
  reduceMotion: boolean;
  children: ReactNode;
}) {
  const appearance = useAnimatedStyle(() => {
    const value = clarity.get();
    return {
      opacity: fade ? value : 1,
      transform: [
        { scale: reduceMotion ? 1 : minScale + (1 - minScale) * value },
      ],
    };
  });
  const animatedProps = useAnimatedProps(() => {
    const value = clarity.get();
    const radius = blur * (1 - value);
    return {
      blurRadius:
        reduceMotion || radius <= 0.02 || (fade && value <= 0.01) ? 0 : radius,
    };
  });
  return (
    <Animated.View {...props} style={[style, appearance]}>
      {reduceMotion || Platform.OS === "web" ? (
        children
      ) : (
        <AnimatedBlur animatedProps={animatedProps} style={styles.content}>
          {children}
        </AnimatedBlur>
      )}
    </Animated.View>
  );
}

const styles = StyleSheet.create({ content: { flex: 1 } });
