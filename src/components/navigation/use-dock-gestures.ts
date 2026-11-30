import { useCallback, useMemo } from "react";
import { Platform } from "react-native";
import { Gesture } from "react-native-gesture-handler";
import {
  cancelAnimation,
  type SharedValue,
  useSharedValue,
  withSpring,
} from "react-native-reanimated";
import { scheduleOnRN, scheduleOnUI } from "react-native-worklets";
import { tapFeedback } from "@/components/ui/kit";
import type { resolveDockFrame } from "./dock-geometry";
import { dockDestinationAt, type DockDestination } from "./dock-input";
import {
  animateDockSelection,
  LENS_SPRING,
  setDockProfile,
  setMinimized,
  type useDockMotion,
} from "./dock-motion";

export function useDockGestures({
  frame,
  motion,
  primary,
  socialEnabled,
  stripWidth,
  rtl,
  reduceMotion,
  press,
  onSelect,
}: {
  frame: { get(): ReturnType<typeof resolveDockFrame> };
  motion: ReturnType<typeof useDockMotion>;
  primary: readonly string[];
  socialEnabled: boolean;
  stripWidth: number;
  rtl: boolean;
  reduceMotion: boolean;
  press: SharedValue<number>;
  onSelect: (name: string) => void;
}) {
  const tapTarget = useSharedValue<DockDestination | undefined>(undefined);
  const dragTarget = useSharedValue<string | undefined>(undefined);
  const dragOriginX = useSharedValue(0);
  const detent = useSharedValue(-1);

  const select = useCallback(
    (name: string, velocity?: number) => {
      "worklet";
      const index = primary.indexOf(name);
      if (index < 0 && !(socialEnabled && name === "social")) return;
      setDockProfile(motion, false, reduceMotion);
      setMinimized(motion, 0, reduceMotion);
      if (index >= 0)
        animateDockSelection(motion, index, reduceMotion, velocity);
      motion.pageIntent.set(name);
      scheduleOnRN(onSelect, name);
    },
    [motion, onSelect, primary, reduceMotion, socialEnabled],
  );

  const gesture = useMemo(() => {
    const itemWidth = Math.max(1, stripWidth / primary.length);
    const hit = (x: number, y: number) => {
      "worklet";
      return dockDestinationAt({
        x,
        y,
        frame: frame.get(),
        stripWidth,
        rtl,
        primary,
        previousPrimary: motion.selectedName.get(),
      });
    };
    const lift = (next: number) => {
      "worklet";
      press.set(reduceMotion ? next : withSpring(next, LENS_SPRING));
    };

    const tap = Gesture.Tap()
      .enabled(Platform.OS !== "web")
      .maxDistance(14)
      .onTouchesDown(({ changedTouches, numberOfTouches }, manager) => {
        const touch = changedTouches[0];
        const target =
          touch && numberOfTouches === 1 ? hit(touch.x, touch.y) : undefined;
        tapTarget.set(target);
        if (!target) manager.fail();
      })
      .onEnd((_event, success) => {
        const target = tapTarget.get();
        if (!success || !target) return;
        lift(0);
        if (
          target.section === "primary" &&
          motion.minimized.get() > 0.5 &&
          !motion.profileOpen.get() &&
          motion.committedRoute.get() !== "social"
        ) {
          setMinimized(motion, 0, reduceMotion);
        } else select(target.name);
      });

    const pan = Gesture.Pan()
      .maxPointers(1)
      .activeOffsetX([-10, 10])
      .failOffsetY([-14, 14])
      .onTouchesDown(({ changedTouches, numberOfTouches }, manager) => {
        const touch = changedTouches[0];
        const target =
          touch && numberOfTouches === 1 ? hit(touch.x, touch.y) : undefined;
        dragTarget.set(target?.section === "primary" ? target.name : undefined);
        if (target?.section !== "primary") {
          manager.fail();
        } else if (frame.get().progress < 0.5) {
          lift(1);
        }
      })
      .onStart(({ absoluteX }) => {
        const index = primary.indexOf(dragTarget.get() ?? "");
        if (index < 0) return;
        setMinimized(motion, 0, reduceMotion);
        cancelAnimation(motion.slideIndex);
        dragOriginX.set(absoluteX);
        detent.set(index);
        motion.dragging.set(true);
        motion.slideIndex.set(index);
        lift(1);
      })
      .onUpdate(({ absoluteX, velocityX }) => {
        const origin = primary.indexOf(dragTarget.get() ?? "");
        if (!motion.dragging.get() || origin < 0) return;
        const index = Math.min(
          Math.max(origin + (absoluteX - dragOriginX.get()) / itemWidth, 0),
          primary.length - 1,
        );
        motion.slideIndex.set(index);
        motion.dragVelocity.set(velocityX);
        const next = Math.round(index);
        if (next !== detent.get()) {
          detent.set(next);
          scheduleOnRN(tapFeedback);
        }
      })
      .onFinalize(({ velocityX }, success) => {
        lift(0);
        if (!motion.dragging.get()) return;
        motion.dragging.set(false);
        const velocity = velocityX / itemWidth;
        motion.dragVelocity.set(reduceMotion ? 0 : withSpring(0, LENS_SPRING));
        const live = primary.includes(dragTarget.get() ?? "");
        const index = Math.min(
          Math.max(Math.round(motion.slideIndex.get() + velocity * 0.08), 0),
          primary.length - 1,
        );
        const name = primary[index];
        if (success && live && name) select(name, velocity * 0.35);
        else
          animateDockSelection(
            motion,
            motion.selectedIndex.get(),
            reduceMotion,
            0,
          );
      });

    return Gesture.Race(pan, tap);
  }, [
    detent,
    dragOriginX,
    dragTarget,
    frame,
    motion,
    press,
    primary,
    reduceMotion,
    rtl,
    select,
    stripWidth,
    tapTarget,
  ]);

  return {
    gesture,
    select: useCallback((name: string) => scheduleOnUI(select, name), [select]),
  };
}
