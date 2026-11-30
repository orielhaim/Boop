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
  /** Align the near edge to the trigger's corresponding edge on vertical placements. */
  overlapAnchor?: boolean;
};

export type AnchoredPlacement = {
  x: number;
  y: number;
  side: "bottom" | "top" | "start" | "end";
  maxHeight: number;
  maxWidth: number;
};

export function anchoredPlacementInHost(
  {
    anchor,
    viewport,
    insets = {},
    keyboardTop,
  }: Pick<
    AnchoredPlacementInput,
    "anchor" | "viewport" | "insets" | "keyboardTop"
  >,
  host: AnchoredRect,
) {
  return {
    anchor: { ...anchor, x: anchor.x - host.x, y: anchor.y - host.y },
    viewport: { width: host.width, height: host.height },
    insets: {
      left: Math.max(0, (insets.left ?? 0) - host.x),
      top: Math.max(0, (insets.top ?? 0) - host.y),
      right: Math.max(
        0,
        host.x + host.width - viewport.width + (insets.right ?? 0),
      ),
      bottom: Math.max(
        0,
        host.y + host.height - viewport.height + (insets.bottom ?? 0),
      ),
    },
    keyboardTop: keyboardTop === undefined ? undefined : keyboardTop - host.y,
  };
}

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
  overlapAnchor = false,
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
  const toLeft = anchor.x - offset - left;
  const toRight = right - anchor.x - anchor.width - offset;
  const belowStart = anchor.y + (overlapAnchor ? 0 : anchor.height) + offset;
  const aboveEnd = anchor.y + (overlapAnchor ? anchor.height : 0) - offset;
  const isLeft = (horizontalSide: "start" | "end") =>
    (horizontalSide === "start") !== (direction === "rtl");
  let side = requestedSide;
  if (requestedSide === "bottom" || requestedSide === "top") {
    const below = Math.max(0, bottom - belowStart);
    const above = Math.max(0, aboveEnd - top);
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
    const leftSide = isLeft(requestedSide);
    const before = leftSide ? toLeft : toRight;
    const after = leftSide ? toRight : toLeft;
    if (before < overlay.width && after > before) {
      side = requestedSide === "start" ? "end" : "start";
    }
  }

  const availableWidth =
    side === "start" || side === "end"
      ? isLeft(side)
        ? toLeft
        : toRight
      : width;
  const availableHeight =
    side === "bottom"
      ? bottom - belowStart
      : side === "top"
        ? aboveEnd - top
        : height;
  const maxWidth = Math.min(overlay.width, width, Math.max(0, availableWidth));
  const maxHeight = Math.min(
    overlay.height,
    height,
    Math.max(0, availableHeight),
  );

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
    y = side === "bottom" ? belowStart : aboveEnd - maxHeight;
  } else {
    x = isLeft(side)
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
