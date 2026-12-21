import { useCallback, useMemo } from "react";
import {
  cancelAnimation,
  Easing,
  ReduceMotion,
  useDerivedValue,
  useSharedValue,
  withSpring,
  withTiming,
} from "react-native-reanimated";
import {
  glassTravel,
  sampleGlassTravel,
  springConfig,
  type GlassTravel,
  type SpringResponse,
} from "./motion";

/** A single UI-thread coordinate, transferable between touch and spring
 * control. Velocity is sampled analytically, even on the retarget frame. */
export function useGlassTravel(initial: number) {
  const target = useSharedValue(initial);
  const direct = useSharedValue(initial);
  const trajectory = useSharedValue<GlassTravel | null>(null);
  const clock = useSharedValue(0);
  const state = useDerivedValue(() => {
    const travel = trajectory.get();
    return travel
      ? sampleGlassTravel(travel, clock.get())
      : { value: direct.get(), velocity: 0 };
  });
  const follow = useCallback(
    (position: number, spring?: SpringResponse) => {
      "worklet";
      const travel = trajectory.get();
      if (travel) {
        cancelAnimation(clock);
        direct.set(sampleGlassTravel(travel, clock.get()).value);
        trajectory.set(null);
      }
      direct.set(
        spring
          ? withSpring(
              position,
              springConfig(spring.response, spring.dampingRatio),
            )
          : position,
      );
    },
    [clock, direct, trajectory],
  );
  const moveTo = useCallback(
    (destination: number, spring?: SpringResponse, velocity?: number) => {
      "worklet";
      const current = trajectory.get();
      const start = current
        ? sampleGlassTravel(current, clock.get())
        : { value: direct.get(), velocity: 0 };
      const launch = velocity === undefined ? start : { ...start, velocity };
      cancelAnimation(clock);
      cancelAnimation(direct);
      target.set(destination);
      if (!spring || (launch.value === destination && launch.velocity === 0)) {
        trajectory.set(null);
        direct.set(destination);
        return;
      }
      const travel = glassTravel(launch, destination, spring);
      trajectory.set(travel);
      clock.set(0);
      clock.set(
        withTiming(travel.duration, {
          duration: travel.duration * 1000,
          easing: Easing.linear,
          reduceMotion: ReduceMotion.Never,
        }),
      );
    },
    [clock, direct, target, trajectory],
  );
  return useMemo(
    () => ({ target, state, follow, moveTo }),
    [follow, moveTo, state, target],
  );
}
