export type AnchoredRect = {
  x: number;
  y: number;
  width: number;
  height: number;
};

export type AnchoredPlacementInput = {
  anchor: AnchoredRect;
  overlay: { width: number; height: number };
  viewport: { width: number; height: number };
  insets?: { top?: number; right?: number; bottom?: number; left?: number };
  /** The top edge of a visible keyboard, in window coordinates. */
  keyboardTop?: number;
  direction?: "ltr" | "rtl";
  side?: "bottom" | "top" | "start" | "end";
  align?: "start" | "center" | "end";
  offset?: number;
  edgePadding?: number;
};

export type AnchoredPlacement = {
  x: number;
  y: number;
  side: "bottom" | "top" | "start" | "end";
  maxHeight: number;
  maxWidth: number;
};

/** Places an overlay in window coordinates, flipping and clamping it to the usable viewport. */
export function placeAnchoredOverlay({
  anchor,
  overlay,
  viewport,
  insets = {},
  keyboardTop,
  direction = "ltr",
  side: requestedSide = "bottom",
  align = "start",
  offset = 6,
  edgePadding = 8,
}: AnchoredPlacementInput): AnchoredPlacement {
  const left = (insets.left ?? 0) + edgePadding;
  const right = viewport.width - (insets.right ?? 0) - edgePadding;
  const top = (insets.top ?? 0) + edgePadding;
  const bottom = Math.max(
    top,
    Math.min(
      viewport.height - (insets.bottom ?? 0) - edgePadding,
      keyboardTop ?? Infinity,
    ),
  );
  const width = Math.max(0, right - left);
  const height = Math.max(0, bottom - top);
  let side = requestedSide;
  if (requestedSide === "bottom" || requestedSide === "top") {
    const below = Math.max(0, bottom - (anchor.y + anchor.height + offset));
    const above = Math.max(0, anchor.y - offset - top);
    if (requestedSide === "bottom" && below < overlay.height && above > below) {
      side = "top";
    } else if (
      requestedSide === "top" &&
      above < overlay.height &&
      below > above
    ) {
      side = "bottom";
    }
  } else {
    const startIsLeft = (requestedSide === "start") !== (direction === "rtl");
    const before = startIsLeft
      ? anchor.x - offset - left
      : right - anchor.x - anchor.width - offset;
    const after = startIsLeft
      ? right - anchor.x - anchor.width - offset
      : anchor.x - offset - left;
    if (before < overlay.width && after > before) {
      side = requestedSide === "start" ? "end" : "start";
    }
  }

  const availableWidth =
    side === "start"
      ? (side === "start") !== (direction === "rtl")
        ? anchor.x - offset - left
        : right - anchor.x - anchor.width - offset
      : side === "end"
        ? (side === "end") !== (direction === "rtl")
          ? anchor.x - offset - left
          : right - anchor.x - anchor.width - offset
        : width;
  const availableHeight =
    side === "bottom"
      ? bottom - anchor.y - anchor.height - offset
      : side === "top"
        ? anchor.y - offset - top
        : height;
  const maxWidth = Math.min(overlay.width, Math.max(0, availableWidth));
  const maxHeight = Math.min(overlay.height, Math.max(0, availableHeight));

  let x: number;
  let y: number;
  if (side === "bottom" || side === "top") {
    const logicalStart =
      direction === "rtl" ? anchor.x + anchor.width - maxWidth : anchor.x;
    const logicalEnd =
      direction === "rtl" ? anchor.x : anchor.x + anchor.width - maxWidth;
    x =
      align === "center"
        ? anchor.x + (anchor.width - maxWidth) / 2
        : align === "end"
          ? logicalEnd
          : logicalStart;
    y =
      side === "bottom"
        ? anchor.y + anchor.height + offset
        : anchor.y - maxHeight - offset;
  } else {
    const startIsLeft = (side === "start") !== (direction === "rtl");
    x = startIsLeft
      ? anchor.x - maxWidth - offset
      : anchor.x + anchor.width + offset;
    y =
      align === "center"
        ? anchor.y + (anchor.height - maxHeight) / 2
        : align === "end"
          ? anchor.y + anchor.height - maxHeight
          : anchor.y;
  }

  return {
    x: clamp(x, left, Math.max(left, right - maxWidth)),
    y: clamp(y, top, Math.max(top, bottom - maxHeight)),
    side,
    maxHeight,
    maxWidth,
  };
}

function clamp(value: number, minimum: number, maximum: number) {
  return Math.min(Math.max(value, minimum), maximum);
}
