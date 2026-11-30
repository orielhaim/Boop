import { useCallback, useMemo, useRef } from "react";
import type { LayoutRectangle } from "react-native";
import { Gesture } from "react-native-gesture-handler";
import {
  useAnimatedScrollHandler,
  useAnimatedStyle,
  useSharedValue,
  withSpring,
} from "react-native-reanimated";
import { scheduleOnRN } from "react-native-worklets";

type HitRow = Pick<LayoutRectangle, "y" | "height">;
const plateSpring = { damping: 24, stiffness: 365, mass: 0.75 };
const jellySpring = { damping: 14, stiffness: 195, mass: 1 };
const dragFollow = { damping: 45.4, stiffness: 1218, mass: 1 };
export const menuPlateInset = 8;
export const menuPlateLightSize = 120;

export function useMenuDrag({
  rows,
  width,
  height,
  scrollable,
  reduceMotion,
  onSelect,
  onMove,
}: {
  rows: readonly (string | null)[];
  width: number;
  height: number;
  scrollable: boolean;
  reduceMotion: boolean;
  onSelect: (index: number) => void;
  onMove: () => void;
}) {
  const layouts = useRef<Record<string, HitRow>>({});
  const bounds = useSharedValue<Record<string, HitRow>>({});
  const offset = useSharedValue(0);
  const index = useSharedValue(-1);
  const top = useSharedValue(0);
  const rowHeight = useSharedValue(0);
  const visibility = useSharedValue(0);
  const light = useSharedValue({ x: 0, y: 0 });
  const lightStrength = useSharedValue(0);
  const leanX = useSharedValue(0);
  const leanY = useSharedValue(0);

  const onRowLayout = useCallback(
    (key: string, { y, height }: HitRow) => {
      const previous = layouts.current[key];
      if (previous?.y === y && previous.height === height) return;
      layouts.current = { ...layouts.current, [key]: { y, height } };
      bounds.set(layouts.current);
    },
    [bounds],
  );

  const onScroll = useAnimatedScrollHandler(({ contentOffset }) => {
    offset.set(contentOffset.y);
  });
  const resetScroll = useCallback(() => offset.set(0), [offset]);

  const gesture = useMemo(() => {
    const update = (x: number, y: number, dx: number, dy: number) => {
      "worklet";
      light.set({ x, y });
      lightStrength.set(1);
      if (!reduceMotion) {
        leanX.set(withSpring(dx, dragFollow));
        leanY.set(withSpring(dy, dragFollow));
      }
      const scrollY = y + offset.get();
      const measured = bounds.get();
      let selected = -1;
      let target: HitRow | undefined;
      const previous = index.get();
      const tolerance = previous >= 0 ? 12 : 0;
      if (x >= -tolerance && x <= width + tolerance && y >= 0 && y <= height) {
        for (let i = 0; i < rows.length; i++) {
          const key = rows[i];
          const row = key === null ? undefined : measured[key];
          if (row && scrollY >= row.y && scrollY < row.y + row.height) {
            selected = i;
            target = row;
            break;
          }
        }
      }
      if (selected === previous) return;
      index.set(selected);
      visibility.set(
        reduceMotion
          ? Number(Boolean(target))
          : withSpring(Number(Boolean(target)), plateSpring),
      );
      if (!target) return;
      const nextTop = target.y + 2;
      const nextHeight = Math.max(0, target.height - 4);
      top.set(
        reduceMotion || previous < 0
          ? nextTop
          : withSpring(nextTop, plateSpring),
      );
      rowHeight.set(
        reduceMotion || previous < 0
          ? nextHeight
          : withSpring(nextHeight, plateSpring),
      );
      scheduleOnRN(onMove);
    };

    return Gesture.Pan()
      .enabled(rows.some((key) => key !== null))
      .maxPointers(1)
      .activateAfterLongPress(scrollable ? 170 : 0)
      .onTouchesDown(({ changedTouches }) => {
        const touch = changedTouches[0];
        if (!touch) return;
        light.set({ x: touch.x, y: touch.y });
        lightStrength.set(reduceMotion ? 1 : withSpring(1, plateSpring));
      })
      .onStart(({ x, y }) => update(x, y, 0, 0))
      .onUpdate(({ x, y, translationX, translationY }) =>
        update(x, y, translationX, translationY),
      )
      .onEnd((_event, success) => {
        const selected = index.get();
        if (success && selected >= 0) scheduleOnRN(onSelect, selected);
      })
      .onFinalize(() => {
        index.set(-1);
        visibility.set(reduceMotion ? 0 : withSpring(0, plateSpring));
        lightStrength.set(reduceMotion ? 0 : withSpring(0, plateSpring));
        leanX.set(reduceMotion ? 0 : withSpring(0, jellySpring));
        leanY.set(reduceMotion ? 0 : withSpring(0, jellySpring));
      });
  }, [
    bounds,
    height,
    index,
    leanX,
    leanY,
    light,
    lightStrength,
    offset,
    onMove,
    onSelect,
    reduceMotion,
    rowHeight,
    rows,
    scrollable,
    top,
    visibility,
    width,
  ]);

  const plate = useAnimatedStyle(() => ({
    top: top.get(),
    height: rowHeight.get(),
    borderRadius: rowHeight.get() / 2,
    opacity: Math.min(1, Math.max(0, visibility.get())),
  }));
  const plateLight = useAnimatedStyle(() => {
    const touch = light.get();
    return {
      opacity: Math.min(1, Math.max(0, lightStrength.get())),
      transform: [
        { translateX: touch.x - menuPlateInset - menuPlateLightSize / 2 },
        {
          translateY:
            touch.y + offset.get() - top.get() - menuPlateLightSize / 2,
        },
      ],
    };
  });

  return {
    gesture,
    leanX,
    leanY,
    light,
    lightStrength,
    onRowLayout,
    onScroll,
    resetScroll,
    plate,
    plateLight,
  };
}
