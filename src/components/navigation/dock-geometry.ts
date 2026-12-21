// Proportions follow the MIT-licensed Expandable Bottom Tabs reference.
import { arrangeSocial } from "@/core/features/navigation";

export const EXPANDED_HEIGHT = 62;
export const DOCK_GAP = 10;
export const SCREEN_INSET = 16;
export const STRIP_INSET = 4;
export const MIN_TAB_TOUCH_SIZE = 48;
export const AVATAR_SIZE = 46;
export const AVATAR_INSET = (EXPANDED_HEIGHT - AVATAR_SIZE) / 2;
export const MAX_DOCK_WIDTH = 560;
export const MORPH_SPRING = { damping: 20, mass: 0.9, stiffness: 260 };

export function resolveDockWidth(
  available: number,
  primaryItemCount: number,
  socialEnabled: boolean,
) {
  const itemCount = Math.max(primaryItemCount, 1);
  const fixedSections = EXPANDED_HEIGHT * (socialEnabled ? 2 : 1);
  const gaps = DOCK_GAP * (socialEnabled ? 2 : 1);
  const minimumWidth =
    itemCount * MIN_TAB_TOUCH_SIZE + STRIP_INSET * 2 + fixedSections + gaps;
  const preferredWidth = Math.max(available - SCREEN_INSET * 2, minimumWidth);
  const width = Math.min(MAX_DOCK_WIDTH, available, preferredWidth);
  return {
    width: Math.max(0, width),
    primaryItemWidth: Math.max(
      0,
      (width - fixedSections - gaps - STRIP_INSET * 2) / itemCount,
    ),
  };
}

export type DockSectionPlacement = "before" | "after";
export type DockSection = "primary" | "social" | "profile";

export type DockExpansion = { social: number; profile: number };

export function dockExpansion(section: DockSection): DockExpansion {
  "worklet";
  return {
    social: Number(section === "social"),
    profile: Number(section === "profile"),
  };
}

export function interpolateDockExpansion(
  from: DockExpansion,
  to: DockSection,
  progress: number,
): DockExpansion {
  "worklet";
  const target = dockExpansion(to);
  const t = Math.min(Math.max(progress, 0), 1);
  return {
    social: from.social * (1 - t) + target.social * t,
    profile: from.profile * (1 - t) + target.profile * t,
  };
}

export function dockSectionsCanMerge(
  from: DockSection,
  to: DockSection,
  hasSocial: boolean,
  placement: DockSectionPlacement,
) {
  "worklet";
  if (from === to) return false;
  if (!hasSocial) return from !== "social" && to !== "social";
  const leading = placement === "before" ? "social" : "primary";
  return !(
    (from === leading && to === "profile") ||
    (to === leading && from === "profile")
  );
}

export function dockOutgoingSection(from: DockExpansion, to: DockSection) {
  "worklet";
  const primary = to === "primary" ? 0 : 1 - (from.social + from.profile);
  const social = to === "social" ? 0 : from.social;
  const profile = to === "profile" ? 0 : from.profile;
  if (primary > 0 && primary >= social && primary >= profile) return "primary";
  if (social > 0 && social >= profile) return "social";
  if (profile > 0) return "profile";
}

export type DockRect = {
  x: number;
  y: number;
  width: number;
  height: number;
  radius: number;
};

export type DockStripFrame = { x: number; width: number };

export function resolveDockStripFrame(
  nav: Pick<DockRect, "x" | "width">,
  progress = 0,
): DockStripFrame {
  "worklet";
  const diameter = Math.max(
    0,
    Math.min(EXPANDED_HEIGHT, nav.width) - STRIP_INSET * 2,
  );
  const inset = STRIP_INSET + diameter * progress * 0.5;
  return {
    x: nav.x + inset,
    width: Math.max(0, nav.width - 2 * inset),
  };
}

export function resolveDockPrimaryIndex(
  absoluteX: number,
  stageLeft: number,
  strip: DockStripFrame,
  itemCount: number,
): number {
  "worklet";
  if (itemCount <= 0 || strip.width <= 0) return -1;
  const width = strip.width / itemCount;
  return Math.min(
    itemCount - 1,
    Math.max(0, Math.floor((absoluteX - stageLeft - strip.x) / width)),
  );
}

export function resolveDockThumbFrame(
  nav: DockRect,
  itemCount: number,
  index: number,
  progress: number,
  dragStretch: number,
  thumbHeight: number,
  press: number,
): DockRect {
  "worklet";
  // The slot centers converge at the center of the folded button. The
  // selection keeps both round end caps while the straight section shortens.
  const strip = resolveDockStripFrame(nav, progress);
  const itemWidth = strip.width / Math.max(1, itemCount);
  const center = strip.x + (index + 0.5) * itemWidth;
  const left = nav.x + STRIP_INSET;
  const right = nav.x + nav.width - STRIP_INSET;
  const capWidth = strip.x - left;
  const halfWidth = Math.max(
    0,
    Math.min(
      (itemWidth + dragStretch) / 2 + capWidth,
      center - left,
      right - center,
    ),
  );
  const height = Math.max(0, thumbHeight + 4 * press);
  return {
    x: center - halfWidth,
    y: nav.y + (nav.height - height) / 2,
    width: halfWidth * 2,
    height,
    radius: Math.min(halfWidth, height / 2),
  };
}

export function resolvePrimaryDockItem<T extends string>(
  preferredName: string | undefined,
  availableNames: readonly T[],
) {
  "worklet";
  return (
    availableNames.find((name) => name === preferredName) ?? availableNames[0]
  );
}

export function dockPhysicalOrder<T extends string>(
  primaryNames: readonly T[],
  socialEnabled: boolean,
  socialPlacement: DockSectionPlacement,
  rtl: boolean,
): (T | "social")[] {
  const logical = arrangeSocial<T | "social">(
    primaryNames,
    socialEnabled ? "social" : undefined,
    socialPlacement,
  );
  return rtl ? logical.reverse() : logical;
}

export function dockLensIntensity(
  position: number,
  touchOrigin: number,
  pressure: number,
) {
  "worklet";
  const distance = Math.abs(position - touchOrigin);
  const lift = Math.min(1, Math.max(0, pressure));
  return {
    surface: lift,
    content: Math.min(lift, 0.28 + distance * 1.4),
  };
}

export function dockSelectionWeight(
  index: number,
  target: number,
  finger?: number,
) {
  "worklet";
  // A tap crosses intermediate slots without temporarily selecting them.
  if (finger === undefined) return Number(index === target);
  const distance = Math.min(1, Math.abs(finger - index));
  return 1 - distance * distance * (3 - 2 * distance);
}

export function resolveDockFrame(
  width: number,
  expansion: DockExpansion,
  rtl: boolean,
  socialEnabled = false,
  socialPlacement: DockSectionPlacement = "after",
) {
  "worklet";
  const focus = expansion.profile;
  const socialFocus = socialEnabled ? expansion.social : 0;
  // Only fold the tab strip when another section takes up the released width.
  const progress = Math.min(1, focus + socialFocus);
  const height = EXPANDED_HEIGHT;
  const socialWidth = socialEnabled ? EXPANDED_HEIGHT : 0;
  const sectionCount = socialEnabled ? 3 : 2;
  const fixedWidth = EXPANDED_HEIGHT * (socialEnabled ? 2 : 1);
  const gaps = DOCK_GAP * (sectionCount - 1);
  const collapsedStrip = Math.max(0, width - fixedWidth - gaps);
  const navWidth =
    collapsedStrip +
    (Math.min(EXPANDED_HEIGHT, collapsedStrip) - collapsedStrip) * progress;
  const profileWidth = Math.max(
    0,
    EXPANDED_HEIGHT + (collapsedStrip - EXPANDED_HEIGHT) * focus,
  );
  const expandedSocialWidth =
    socialWidth + Math.max(0, collapsedStrip - EXPANDED_HEIGHT) * socialFocus;
  const logicalSocialBefore = socialEnabled && socialPlacement === "before";
  const profileStart = width - profileWidth;
  const navStart = logicalSocialBefore ? expandedSocialWidth + DOCK_GAP : 0;
  const socialStart = logicalSocialBefore ? 0 : navStart + navWidth + DOCK_GAP;
  const nav = {
    x: rtl ? width - navStart - navWidth : navStart,
    y: 0,
    width: navWidth,
    height,
    radius: height / 2,
  };
  const social = socialEnabled
    ? {
        x: rtl ? width - socialStart - expandedSocialWidth : socialStart,
        y: 0,
        width: expandedSocialWidth,
        height,
        radius: height / 2,
      }
    : undefined;
  const profile = {
    x: rtl ? 0 : profileStart,
    y: 0,
    width: profileWidth,
    height,
    radius: height / 2,
  };
  return {
    nav,
    ...(social ? { social } : {}),
    profile,
    focus,
    socialFocus,
    progress,
  };
}
