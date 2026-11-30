import {
  STRIP_INSET,
  resolveDockPrimaryIndex,
  resolveDockStripFrame,
  resolvePrimaryDockItem,
  type resolveDockFrame,
} from "./dock-geometry";

type DockFrame = ReturnType<typeof resolveDockFrame>;
export type DockDestination =
  { section: "primary"; name: string } | { section: "social"; name: "social" };

export function dockDestinationAt({
  x,
  y,
  frame,
  stripWidth,
  rtl,
  primary,
  previousPrimary,
}: {
  x: number;
  y: number;
  frame: DockFrame;
  stripWidth: number;
  rtl: boolean;
  primary: readonly string[];
  previousPrimary: string | undefined;
}): DockDestination | undefined {
  "worklet";
  const { nav, social, progress } = frame;
  if (
    social &&
    x >= social.x &&
    x < social.x + social.width &&
    y >= social.y &&
    y < social.y + social.height
  ) {
    return { section: "social", name: "social" };
  }
  if (
    x < nav.x ||
    x >= nav.x + nav.width ||
    y < nav.y ||
    y >= nav.y + nav.height
  )
    return undefined;

  if (progress > 0.5) {
    const name = resolvePrimaryDockItem(previousPrimary, primary);
    return name ? { section: "primary", name } : undefined;
  }
  const strip = resolveDockStripFrame(
    nav,
    stripWidth,
    1 - 0.45 * progress,
    rtl,
    STRIP_INSET,
  );
  const index = resolveDockPrimaryIndex(x, 0, strip, primary.length);
  const name = primary[index];
  return name ? { section: "primary", name } : undefined;
}
