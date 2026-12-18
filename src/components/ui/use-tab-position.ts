import { useLayoutEffect } from "react";
import { useSharedValue, withSpring } from "react-native-reanimated";
import { motion, useTheme } from "@/theme";

// Own the position above independently mounted pages, so a newly visited
// page continues the same transition as a previously visible one.
export function useTabPosition(index: number) {
  const { reduceMotion } = useTheme();
  const position = useSharedValue(index);
  useLayoutEffect(() => {
    position.set(reduceMotion ? index : withSpring(index, motion.travel));
  }, [index, position, reduceMotion]);
  return position;
}
