import { createContext, type ReactNode, useContext, useMemo } from "react";
import { useSharedValue, type SharedValue } from "react-native-reanimated";
import { springConfig, useGlassTravel } from "react-native-liquid-engine";
import type { TabIntent } from "./tab-travel";

type DockMotion = {
  profileOpen: SharedValue<boolean>;
  selectedIndex: SharedValue<number>;
  selectedName: SharedValue<string | undefined>;
  socialSelected: SharedValue<number>;
  committedRoute: SharedValue<string | undefined>;
  pageIntent: SharedValue<TabIntent | undefined>;
  slide: ReturnType<typeof useGlassTravel>;
  dragging: SharedValue<boolean>;
  dragVelocity: SharedValue<number>;
};

const DockMotionContext = createContext<DockMotion | null>(null);

export function DockMotionProvider({ children }: { children: ReactNode }) {
  const profileOpen = useSharedValue(false);
  const selectedIndex = useSharedValue(0);
  const selectedName = useSharedValue<string | undefined>(undefined);
  const socialSelected = useSharedValue(0);
  const committedRoute = useSharedValue<string | undefined>(undefined);
  const pageIntent = useSharedValue<TabIntent | undefined>(undefined);
  const slide = useGlassTravel(0);
  const dragging = useSharedValue(false);
  const dragVelocity = useSharedValue(0);
  const motion = useMemo(
    () => ({
      profileOpen,
      selectedIndex,
      selectedName,
      socialSelected,
      committedRoute,
      pageIntent,
      slide,
      dragging,
      dragVelocity,
    }),
    [
      committedRoute,
      dragging,
      dragVelocity,
      pageIntent,
      profileOpen,
      selectedIndex,
      selectedName,
      socialSelected,
      slide,
    ],
  );

  return (
    <DockMotionContext.Provider value={motion}>
      {children}
    </DockMotionContext.Provider>
  );
}

export function useDockMotion() {
  const motion = useContext(DockMotionContext);
  if (!motion) throw new Error("DockMotionProvider is missing");
  return motion;
}

// The finger and selected artwork have different mass from the traveling lens.
export const LENS_SPRING = springConfig(0.294, 0.668);
export const TINT_SPRING = springConfig(0.35, 1);

export function animateDockSelection(
  motion: Pick<DockMotion, "slide">,
  index: number,
  reduceMotion: boolean,
  velocity?: number,
) {
  "worklet";
  const { slide } = motion;
  if (!reduceMotion && velocity === undefined && slide.target.get() === index)
    return;
  const distance = Math.abs(slide.state.get().value - index);
  // Keep a quick detent, but leave room for the eye to follow a multi-slot jump.
  const response = 0.34 + 0.08 * Math.max(0, Math.min(1, distance - 1));
  slide.moveTo(
    index,
    reduceMotion ? undefined : { response, dampingRatio: 0.935 },
    velocity,
  );
}
