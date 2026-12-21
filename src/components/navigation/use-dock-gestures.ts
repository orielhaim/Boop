import { useCallback, useMemo } from "react";
import { Platform } from "react-native";
import { Gesture } from "react-native-gesture-handler";
import { useSharedValue, withSpring } from "react-native-reanimated";
import { scheduleOnRN, scheduleOnUI } from "react-native-worklets";
import { springConfig } from "react-native-liquid-engine";
import { tapFeedback } from "@/components/ui/kit";
import type { resolveDockFrame } from "./dock-geometry";
import { dockDestinationAt, type DockDestination } from "./dock-input";
import {
  animateDockSelection,
  LENS_SPRING,
  type useDockMotion,
} from "./dock-motion";

const followFinger = { response: 0.062, dampingRatio: 1 };
const filterVelocity = springConfig(0.115, 1);

export function useDockGestures({
  frame,
  motion,
  primary,
  socialEnabled,
  stripWidth,
  reduceMotion,
  onSelect,
}: {
  frame: { get(): ReturnType<typeof resolveDockFrame> };
  motion: ReturnType<typeof useDockMotion>;
  primary: readonly string[];
  socialEnabled: boolean;
  stripWidth: number;
  reduceMotion: boolean;
  onSelect: (name: string) => void;
}) {
  const tapTarget = useSharedValue<DockDestination | undefined>(undefined);
  const dragTarget = useSharedValue<string | undefined>(undefined);
  const dragOriginX = useSharedValue(0);
  const dragIndex = useSharedValue(0);
  const detent = useSharedValue(-1);
  const pointer = useSharedValue({ x: 0, y: 0 });
  const press = useSharedValue(0);
  const touchOrigin = useSharedValue(0);

  const select = useCallback(
    (name: string, velocity?: number) => {
      "worklet";
      const index = primary.indexOf(name);
      if (index < 0 && !(socialEnabled && name === "social")) return;
      // A tap can interrupt a finger's spring recovery. It must carry
      // neither pressure nor a content lens across intermediate tabs.
      if (velocity === undefined) press.set(0);
      motion.profileOpen.set(false);
      if (index >= 0)
        animateDockSelection(motion, index, reduceMotion, velocity);
      motion.pageIntent.set({ name, confirmed: false });
      scheduleOnRN(onSelect, name);
    },
    [motion, onSelect, press, primary, reduceMotion, socialEnabled],
  );

  const gesture = useMemo(() => {
    const itemWidth = Math.max(1, stripWidth / primary.length);
    const hit = (x: number, y: number) => {
      "worklet";
      return dockDestinationAt({
        x,
        y,
        frame: frame.get(),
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
        select(target.name);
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
        if (target?.section !== "primary" || frame.get().progress >= 0.5)
          manager.fail();
      })
      .onStart(({ absoluteX, x, y }) => {
        const index = primary.indexOf(dragTarget.get() ?? "");
        if (index < 0) return;
        pointer.set({ x, y });
        touchOrigin.set(index);
        dragOriginX.set(absoluteX);
        dragIndex.set(index);
        detent.set(index);
        motion.dragging.set(true);
        motion.slide.follow(index, reduceMotion ? undefined : followFinger);
        lift(1);
      })
      .onUpdate(({ absoluteX, velocityX, x, y }) => {
        const origin = primary.indexOf(dragTarget.get() ?? "");
        if (!motion.dragging.get() || origin < 0) return;
        const index = Math.min(
          Math.max(origin + (absoluteX - dragOriginX.get()) / itemWidth, 0),
          primary.length - 1,
        );
        dragIndex.set(index);
        motion.slide.follow(index, reduceMotion ? undefined : followFinger);
        if (!reduceMotion) pointer.set({ x, y });
        motion.dragVelocity.set(
          reduceMotion ? 0 : withSpring(velocityX, filterVelocity),
        );
        const next = Math.round(index);
        if (next !== detent.get()) {
          detent.set(next);
          scheduleOnRN(tapFeedback);
        }
      })
      .onFinalize(({ velocityX }, success) => {
        if (!motion.dragging.get()) return;
        lift(0);
        motion.dragging.set(false);
        const velocity = velocityX / itemWidth;
        motion.dragVelocity.set(reduceMotion ? 0 : withSpring(0, LENS_SPRING));
        const live = primary.includes(dragTarget.get() ?? "");
        const index = Math.min(
          Math.max(Math.round(dragIndex.get() + velocity * 0.08), 0),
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
    dragIndex,
    dragOriginX,
    dragTarget,
    frame,
    motion,
    pointer,
    press,
    primary,
    reduceMotion,
    select,
    stripWidth,
    tapTarget,
    touchOrigin,
  ]);

  return {
    gesture,
    pointer,
    press,
    touchOrigin,
    select: useCallback((name: string) => scheduleOnUI(select, name), [select]),
  };
}
