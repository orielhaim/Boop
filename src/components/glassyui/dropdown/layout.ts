import type { GlassBox } from "react-native-liquid-engine";

export type DropdownAlignment = "auto" | "start" | "center" | "end";
export type DropdownPlacement = "auto" | "above" | "below" | "overlap";
export interface MenuViewport {
  width: number;
  height: number;
  insets: { left: number; right: number; top: number; bottom: number };
  keyboard: number;
}
export interface MenuSize {
  width: number;
  height: number;
  alignment?: DropdownAlignment;
  placement?: DropdownPlacement;
  gap?: number;
  rtl: boolean;
}

export const menuInset = 7;
const sideInset = 12;

const clamp = (n: number, low: number, high: number) => {
  "worklet";
  return Math.max(low, Math.min(high, n));
};

/** Yoga resolves intrinsic row widths between these bounds, including adornments. */
export function dropdownWidthLimits(
  usableWidth: number,
  minimum = 156,
  maximum = 328,
) {
  const room = Math.max(1, usableWidth - 2 * sideInset);
  const maxWidth = Number.isFinite(maximum) ? clamp(maximum, 1, room) : room;
  const minWidth = clamp(Number.isFinite(minimum) ? minimum : 156, 1, maxWidth);
  return { minWidth, maxWidth };
}

/** All rectangles are local to the overlay. Insets and the IME occlude overlapping space. */
export function placeDropdown(
  anchor: GlassBox,
  menu: MenuSize,
  viewport: MenuViewport,
) {
  "worklet";
  const { insets } = viewport;
  const left = insets.left + sideInset;
  const top = insets.top + 8;
  const right = viewport.width - insets.right - sideInset;
  const bottom =
    viewport.height - Math.max(insets.bottom, viewport.keyboard) - 8;
  if (!(
    anchor.width > 0 &&
    anchor.height > 0 &&
    menu.width > 0 &&
    menu.height > 0 &&
    right > left &&
    bottom > top &&
    anchor.x < viewport.width - insets.right &&
    anchor.x + anchor.width > insets.left &&
    anchor.y < bottom + 8 &&
    anchor.y + anchor.height > insets.top
  ))
    return null;
  // Standalone buttons can lend their footprint to the panel. Adjacent
  // menus always leave their toolbar or field in the normal layout.
  const gap =
    menu.placement === "overlap" ? -anchor.height : Math.max(0, menu.gap ?? 8);
  const below = bottom - anchor.y - anchor.height - gap;
  const above = anchor.y - top - gap;
  const wantAbove =
    menu.placement === "above" ||
    (menu.placement !== "below" && below < menu.height && above > below);
  const minHeight = Math.min(menu.height, 96);
  const up = wantAbove
    ? above >= minHeight || above >= below
    : below < minHeight && above > below;
  const available = up ? above : below;
  // In split-screen or with a tall keyboard the panel can overlap its own
  // control to keep at least one row reachable. It always stays in the viewport.
  const height = Math.min(
    menu.height,
    bottom - top,
    Math.max(minHeight, available),
  );
  const width = Math.min(menu.width, right - left);
  const center = anchor.x + anchor.width / 2;
  const atRight =
    menu.alignment === "end"
      ? !menu.rtl
      : menu.alignment === "start"
        ? menu.rtl
        : center > (left + right) / 2;
  const x =
    menu.alignment === "center"
      ? center - width / 2
      : atRight
        ? anchor.x + anchor.width - width
        : anchor.x;
  const y = up ? anchor.y - gap - height : anchor.y + anchor.height + gap;
  return {
    x: clamp(x, left, right - width),
    y: clamp(y, top, bottom - height),
    width,
    height,
    above: up,
    scrollable: height < menu.height,
  };
}

export interface HitRow {
  top: number;
  height: number;
  selectable: boolean;
}

export function dropdownHitRows(
  entries: readonly {
    separator?: boolean;
    disabled?: boolean;
  }[],
  frames: readonly { top: number; height: number }[],
) {
  if (entries.length !== frames.length) return [];
  return entries.map((item, index) => ({
    ...frames[index],
    selectable: !item.separator && !item.disabled,
  }));
}

/** Inverse projection. A moving, deformed menu keeps the hit test under the finger. */
export function rowAt(
  rows: readonly HitRow[],
  panel: GlassBox,
  contentHeight: number,
  scroll: number,
  x: number,
  y: number,
) {
  "worklet";
  if (
    panel.width <= 0 ||
    panel.height <= 0 ||
    x < panel.x ||
    x >= panel.x + panel.width ||
    y < panel.y ||
    y >= panel.y + panel.height
  )
    return -1;
  const offset = ((y - panel.y) * contentHeight) / panel.height + scroll;
  let lo = 0;
  let hi = rows.length - 1;
  while (lo <= hi) {
    const i = (lo + hi) >>> 1;
    const row = rows[i];
    if (offset < row.top) hi = i - 1;
    else if (offset >= row.top + row.height) lo = i + 1;
    else return row.selectable ? i : -1;
  }
  return -1;
}
