import { useCallback, useLayoutEffect, useRef } from "react";
import {
  cancelAnimation,
  Easing,
  ReduceMotion,
  useDerivedValue,
  useSharedValue,
  withTiming,
} from "react-native-reanimated";
import { scheduleOnRN, scheduleOnUI } from "react-native-worklets";
import {
  restingGlassMotion,
  retargetGlassMotion,
  sampleGlassMotion,
  type GlassMorphTuning,
  type GlassTransition,
} from "./motion";

/** One UI clock per transfer. A stale completion can never retire a newer transition. */
export function useGlassMorph(
  expanded: boolean,
  {
    reduceMotion = false,
    tuning,
    onRest,
  }: {
    reduceMotion?: boolean;
    tuning?: GlassMorphTuning;
    onRest?: (expanded: boolean) => void;
  } = {},
) {
  const clock = useSharedValue(0);
  const timeline = useSharedValue<GlassTransition | null>(null);
  const settled = useSharedValue(false);
  const epoch = useRef(0);
  const latest = useRef({ onRest, tuning });
  useLayoutEffect(() => {
    latest.current = { onRest, tuning };
  });
  const finish = useCallback((id: number, value: boolean) => {
    if (id === epoch.current) latest.current.onRest?.(value);
  }, []);
  useLayoutEffect(() => {
    const id = ++epoch.current;
    const options = latest.current.tuning;
    scheduleOnUI(() => {
      "worklet";
      const previous = timeline.get();
      const time = clock.get();
      cancelAnimation(clock);
      if (reduceMotion || (!previous && settled.get() === expanded)) {
        settled.set(expanded);
        timeline.set(null);
        scheduleOnRN(finish, id, expanded);
        return;
      }
      const track = retargetGlassMotion(expanded, previous, time, options);
      timeline.set(track);
      clock.set(0);
      clock.set(
        withTiming(
          track.duration,
          {
            duration: track.duration * 1000,
            easing: Easing.linear,
            reduceMotion: ReduceMotion.Never,
          },
          (complete) => {
            if (complete) {
              settled.set(expanded);
              timeline.set(null);
              scheduleOnRN(finish, id, expanded);
            }
          },
        ),
      );
    });
    return () => {
      epoch.current = id + 1;
      cancelAnimation(clock);
    };
  }, [clock, expanded, finish, reduceMotion, settled, timeline]);
  return useDerivedValue(() => {
    const track = timeline.get();
    return track
      ? sampleGlassMotion(track, clock.get())
      : restingGlassMotion(settled.get());
  });
}
