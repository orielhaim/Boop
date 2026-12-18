import { TabSlot, type TabSlotProps } from "expo-router/ui";
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
} from "react";
import { AppState, type ViewStyle } from "react-native";
import { StyleSheet } from "react-native-unistyles";
import Animated, {
  cancelAnimation,
  Easing,
  type SharedValue,
  useAnimatedReaction,
  useAnimatedStyle,
  useSharedValue,
  withTiming,
} from "react-native-reanimated";
import { scheduleOnRN, scheduleOnUI } from "react-native-worklets";
import { useDockMotion } from "./dock-motion";
import { nextTabTravel, tabToFocus, type TabFrame } from "./tab-travel";

export function DirectionalTabs({
  active,
  onHandoff,
  focused,
  order,
  style,
  reduceMotion,
  frame,
  progress,
}: {
  active: string | undefined;
  onHandoff: (name: string) => void;
  focused: boolean;
  order: string[];
  style: ViewStyle;
  reduceMotion: boolean;
  frame: SharedValue<TabFrame>;
  progress: SharedValue<number>;
}) {
  const orderKey = useMemo(() => order.join("\u0000"), [order]);
  const previousOrderKey = useRef(orderKey);
  const { pageIntent, committedRoute } = useDockMotion();
  const foreground = useSharedValue(true);
  const ready = useSharedValue<readonly string[]>([]);

  useLayoutEffect(() => {
    const orderChanged = previousOrderKey.current !== orderKey;
    previousOrderKey.current = orderKey;
    scheduleOnUI(() => {
      "worklet";
      committedRoute.set(active);
      if (!focused || orderChanged || pageIntent.get()?.name === active)
        pageIntent.set(undefined);
      if (orderChanged) {
        ready.set(ready.get().filter((name) => order.includes(name)));
        cancelAnimation(progress);
        progress.set(1);
        frame.set({ to: active, sign: 1 });
      }
    });
  }, [
    active,
    committedRoute,
    focused,
    frame,
    order,
    orderKey,
    pageIntent,
    progress,
    ready,
  ]);

  useAnimatedReaction(
    () => {
      const instant = reduceMotion || !foreground.get();
      const requested = pageIntent.get()?.name;
      return {
        instant,
        to:
          !instant && requested && ready.get().includes(requested)
            ? requested
            : committedRoute.get(),
      };
    },
    ({ to, instant }) => {
      const travel = nextTabTravel(
        frame.get(),
        progress.get(),
        to,
        order,
        instant,
      );
      if (travel.kind === "unchanged") return;
      cancelAnimation(progress);
      frame.set(travel.frame);
      progress.set(travel.kind === "settle" ? 1 : travel.start);
      if (travel.kind === "slide")
        progress.set(
          withTiming(1, {
            duration: 205 * (1 - travel.start),
            easing: Easing.bezier(0.25, 0.04, 0.22, 1),
          }),
        );
    },
  );
  useAnimatedReaction(
    () => {
      const intent = pageIntent.get();
      if (!intent?.confirmed) return;
      return tabToFocus(
        intent,
        frame.get(),
        progress.get(),
        !reduceMotion && foreground.get() && ready.get().includes(intent.name),
      );
    },
    (name, previous) => {
      if (name && name !== previous) scheduleOnRN(onHandoff, name);
    },
  );

  useEffect(() => {
    const listener = AppState.addEventListener("change", (state) => {
      foreground.set(state === "active");
      if (state === "active") return;
      scheduleOnUI(() => {
        "worklet";
        pageIntent.set(undefined);
        cancelAnimation(progress);
        progress.set(1);
      });
    });
    return () => listener.remove();
  }, [foreground, pageIntent, progress]);

  const markReady = useCallback(
    (name: string) => {
      scheduleOnUI(() => {
        "worklet";
        if (!ready.get().includes(name)) ready.set([...ready.get(), name]);
      });
    },
    [ready],
  );

  const render = useCallback<NonNullable<TabSlotProps["renderFn"]>>(
    (descriptor, { isFocused }) => {
      const { name } = descriptor.route;
      if (!order.includes(name)) return null;
      return (
        <TabScene
          key={descriptor.route.key}
          name={name}
          focused={focused && isFocused}
          frame={frame}
          progress={progress}
          markReady={markReady}
        >
          {descriptor.render()}
        </TabScene>
      );
    },
    [focused, frame, markReady, order, progress],
  );

  return (
    <TabSlot
      detachInactiveScreens={false}
      renderFn={render}
      style={[styles.clip, style]}
    />
  );
}

function TabScene({
  name,
  focused,
  frame,
  progress,
  markReady,
  children,
}: {
  name: string;
  focused: boolean;
  frame: SharedValue<TabFrame>;
  progress: SharedValue<number>;
  markReady: (name: string) => void;
  children: React.ReactNode;
}) {
  const motion = useAnimatedStyle(() => {
    const { from, to, sign } = frame.get();
    const value = progress.get();
    const incoming = to === name;
    const outgoing = from === name && value < 1;
    return {
      opacity: incoming || outgoing ? 1 : 0,
      transform: [
        {
          translateX: `${sign * (incoming ? 1 - value : -value) * 100}%`,
        },
      ],
    };
  });
  return (
    <Animated.View
      pointerEvents={focused ? "auto" : "none"}
      onLayout={() => markReady(name)}
      accessibilityElementsHidden={!focused}
      importantForAccessibility={focused ? "auto" : "no-hide-descendants"}
      style={[StyleSheet.absoluteFill, motion]}
    >
      {children}
    </Animated.View>
  );
}

const styles = StyleSheet.create({
  clip: { overflow: "hidden" },
});
