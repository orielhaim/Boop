import { expect, test } from "bun:test";
import {
  anchoredPlacementInHost,
  placeAnchoredOverlay,
} from "../src/components/glassyui/lib/anchored-placement";
import { createAnchoredOverlayRegistry } from "../src/components/glassyui/lib/anchored-overlay-registry";

test("places below an anchor and flips above when the lower space is tight", () => {
  const below = placeAnchoredOverlay({
    anchor: { x: 20, y: 40, width: 40, height: 20 },
    overlay: { width: 100, height: 120 },
    viewport: { width: 360, height: 640 },
  });
  expect(below).toEqual({
    x: 20,
    y: 66,
    side: "bottom",
    maxHeight: 120,
    maxWidth: 100,
  });

  const above = placeAnchoredOverlay({
    anchor: { x: 20, y: 400, width: 40, height: 20 },
    overlay: { width: 100, height: 250 },
    viewport: { width: 360, height: 640 },
  });
  expect(above).toEqual({
    x: 20,
    y: 144,
    side: "top",
    maxHeight: 250,
    maxWidth: 100,
  });
});

test("uses logical RTL alignment and flips horizontal placement around collisions", () => {
  const rtl = placeAnchoredOverlay({
    anchor: { x: 220, y: 100, width: 80, height: 24 },
    overlay: { width: 100, height: 80 },
    viewport: { width: 360, height: 640 },
    direction: "rtl",
  });
  expect(rtl.x).toBe(200);

  const flipped = placeAnchoredOverlay({
    anchor: { x: 30, y: 100, width: 30, height: 24 },
    overlay: { width: 100, height: 80 },
    viewport: { width: 360, height: 640 },
    side: "start",
  });
  expect(flipped.side).toBe("end");
  expect(flipped.x).toBe(66);
  expect(flipped.maxWidth).toBe(100);
});

test.each([
  { direction: "ltr" as const, anchorX: 16, x: 66 },
  { direction: "rtl" as const, anchorX: 330, x: 84 },
])(
  "retains the width on the logical end side in $direction",
  ({ direction, anchorX, x }) => {
    expect(
      placeAnchoredOverlay({
        anchor: { x: anchorX, y: 100, width: 44, height: 44 },
        overlay: { width: 240, height: 200 },
        viewport: { width: 390, height: 640 },
        side: "end",
        direction,
      }),
    ).toEqual({ x, y: 100, maxWidth: 240, maxHeight: 200, side: "end" });
  },
);

test("keyboard and safe insets constrain placement and available height", () => {
  const placement = placeAnchoredOverlay({
    anchor: { x: 40, y: 400, width: 120, height: 40 },
    overlay: { width: 180, height: 300 },
    viewport: { width: 360, height: 800 },
    insets: { top: 24, bottom: 16 },
    keyboardTop: 500,
    edgePadding: 8,
  });
  expect(placement.side).toBe("top");
  expect(placement.y).toBe(94);
  expect(placement.maxHeight).toBe(300);
});

test("an overlapping menu launches from the trigger's edge and flips with the same overlap", () => {
  const request = {
    anchor: { x: 70, y: 80, width: 44, height: 44 },
    overlay: { width: 240, height: 200 },
    viewport: { width: 390, height: 640 },
    overlapAnchor: true,
    offset: 0,
  };
  expect(placeAnchoredOverlay(request)).toEqual({
    x: 70,
    y: 80,
    maxWidth: 240,
    maxHeight: 200,
    side: "bottom",
  });
  expect(
    placeAnchoredOverlay({
      ...request,
      anchor: { ...request.anchor, y: 540 },
    }),
  ).toEqual({
    x: 70,
    y: 384,
    maxWidth: 240,
    maxHeight: 200,
    side: "top",
  });
});

test("recomputes coordinates for resized windows without retaining stale geometry", () => {
  const input = {
    anchor: { x: 300, y: 100, width: 40, height: 24 },
    overlay: { width: 120, height: 80 },
    viewport: { width: 360, height: 640 },
  };
  const narrow = placeAnchoredOverlay(input);
  const wide = placeAnchoredOverlay({
    ...input,
    viewport: { width: 500, height: 640 },
  });
  expect(narrow.x).toBe(232);
  expect(wide.x).toBe(300);
});

test("a nested overlay uses local coordinates for both the trigger and keyboard", () => {
  const placement = placeAnchoredOverlay({
    ...anchoredPlacementInHost(
      {
        anchor: { x: 70, y: 300, width: 44, height: 44 },
        viewport: { width: 390, height: 720 },
        insets: { top: 30, bottom: 32 },
        keyboardTop: 448,
      },
      { x: 40, y: 90, width: 270, height: 575 },
    ),
    overlay: { width: 240, height: 130 },
  });
  expect(placement).toEqual({
    x: 22,
    y: 74,
    maxWidth: 240,
    maxHeight: 130,
    side: "top",
  });
});

test("registry snapshots stay referentially stable and latest overlays are topmost", () => {
  const registry = createAnchoredOverlayRegistry();
  const changes: string[] = [];
  const unsubscribe = registry.subscribe(() => changes.push("changed"));
  const empty = registry.getSnapshot();
  expect(registry.getSnapshot()).toBe(empty);

  registry.show("menu", "first");
  const first = registry.getSnapshot();
  expect(first).not.toBe(empty);
  expect(registry.getSnapshot()).toBe(first);
  registry.show("dialog", "dialog");
  registry.show("menu", "updated");
  expect(
    registry.getSnapshot().map(({ key, content }) => [key, content]),
  ).toEqual([
    ["menu", "updated"],
    ["dialog", "dialog"],
  ]);

  registry.dismissTop();
  expect(registry.getSnapshot().map(({ key }) => key)).toEqual(["menu"]);
  registry.dismiss("menu");
  const emptyAgain = registry.getSnapshot();
  expect(emptyAgain).not.toBe(empty);
  registry.dismiss("missing");
  expect(registry.getSnapshot()).toBe(emptyAgain);
  expect(changes).toHaveLength(5);
  unsubscribe();
});

test("a passive overlay can leave the underlying content accessible", () => {
  const registry = createAnchoredOverlayRegistry();
  registry.show("tooltip", "hint", undefined, undefined, false);
  registry.show("menu", "choices");
  expect(registry.getSnapshot().map((entry) => entry.modal)).toEqual([
    false,
    true,
  ]);
});

test("requestClose targets only the top overlay and falls back to dismissing it", () => {
  const registry = createAnchoredOverlayRegistry();
  const closed: string[] = [];
  registry.show("first", "first", undefined, () => {
    closed.push("first");
    registry.dismiss("first");
  });
  registry.show("second", "second", undefined, () => closed.push("second"));

  expect(registry.requestClose()).toBe(true);
  expect(closed).toEqual(["second"]);
  expect(registry.getSnapshot().map(({ key }) => key)).toEqual([
    "first",
    "second",
  ]);

  registry.show("second", "second");
  expect(registry.requestClose()).toBe(true);
  expect(registry.getSnapshot().map(({ key }) => key)).toEqual(["first"]);
  expect(registry.requestClose()).toBe(true);
  expect(registry.getSnapshot()).toEqual([]);
  expect(registry.requestClose()).toBe(false);
});
