import type { ReactNode } from "react";
import type { ViewProps } from "react-native";
import Animated, {
  useAnimatedStyle,
  type AnimatedProps,
  type SharedValue,
} from "react-native-reanimated";

export function DockMorph({
  clarity,
  minScale,
  reduceMotion,
  children,
  style,
  ...props
}: Omit<ViewProps, "style"> & {
  style?: AnimatedProps<ViewProps>["style"];
  clarity: SharedValue<number>;
  minScale: number;
  reduceMotion: boolean;
  children: ReactNode;
}) {
  const appearance = useAnimatedStyle(() => {
    const value = clarity.get();
    return {
      opacity: value,
      transform: [
        { scale: reduceMotion ? 1 : minScale + (1 - minScale) * value },
      ],
    };
  });
  return (
    <Animated.View {...props} style={[style, appearance]}>
      {children}
    </Animated.View>
  );
}
