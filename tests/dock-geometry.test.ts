import { expect, test } from "bun:test";
import {
  dockPhysicalOrder,
  dockLensIntensity,
  resolveDockFrame,
  resolveDockPrimaryIndex,
  resolveDockStripFrame,
  resolveDockThumbFrame,
  resolvePrimaryDockItem,
  resolveDockWidth,
} from "../src/components/navigation/dock-geometry";

test("the lens fades into its spring target without waiting for navigation", () => {
  expect(dockLensIntensity(1.5, 2, 0)).toEqual({ surface: 1, content: 0.98 });
  expect(dockLensIntensity(1.875, 2, 0)).toEqual({
    surface: 0.25,
    content: 0.25,
  });
  expect(dockLensIntensity(2, 2, 0)).toEqual({ surface: 0, content: 0 });
  expect(dockLensIntensity(2, 2, 0.5)).toEqual({ surface: 0.5, content: 0.28 });
});

test("the profile expands in the same 62 point row and the gap stays constant", () => {
  for (const [focus, navWidth, profileWidth] of [
    [0, 288, 62],
    [0.5, 175, 175],
    [1, 62, 288],
  ]) {
    const { nav, profile } = resolveDockFrame(360, focus, 0, false);
    expect(nav).toEqual({
      x: 0,
      y: 0,
      width: navWidth,
      height: 62,
      radius: 31,
    });
    expect(profile).toEqual({
      x: navWidth + 10,
      y: 0,
      width: profileWidth,
      height: 62,
      radius: 31,
    });
  }
});

test("right-to-left mirrors both segments without moving the row vertically", () => {
  const { nav, profile } = resolveDockFrame(360, 1, 0, true);
  expect(nav.x).toBe(298);
  expect(profile.x).toBe(0);
  expect(profile.width).toBe(288);
  expect(nav.y).toBe(profile.y);
});

test("Social occupies an independent capsule before or after the primary section", () => {
  const after = resolveDockFrame(360, 0, 0, false, true, "after");
  expect(after.nav.x).toBe(0);
  expect(after.social).toEqual({
    x: 226,
    y: 0,
    width: 62,
    height: 62,
    radius: 31,
  });
  expect(after.profile.x).toBe(298);

  const before = resolveDockFrame(360, 0, 0, false, true, "before");
  expect(before.social?.x).toBe(0);
  expect(before.nav.x).toBe(72);
  expect(before.profile.x).toBe(298);

  const mirrored = resolveDockFrame(360, 0, 0, true, true, "after");
  expect(mirrored.social?.x).toBe(72);
  expect(mirrored.nav.x).toBe(144);
  expect(mirrored.profile.x).toBe(0);
});

test("Social remains independent while the profile capsule expands", () => {
  const { nav, social, profile } = resolveDockFrame(
    360,
    1,
    0,
    false,
    true,
    "after",
  );
  expect(nav.width).toBe(62);
  expect(social).toEqual({ x: 72, y: 0, width: 62, height: 62, radius: 31 });
  expect(profile.x).toBe(144);
  expect(profile.width).toBe(216);
});

test("selected Social expands while the primary and profile capsules collapse", () => {
  const { nav, social, profile, socialFocus } = resolveDockFrame(
    360,
    0,
    0,
    false,
    true,
    "after",
    1,
  );
  expect(nav).toMatchObject({ x: 0, width: 62 });
  expect(social).toMatchObject({ x: 72, width: 216 });
  expect(profile).toMatchObject({ x: 298, width: 62 });
  expect(socialFocus).toBe(1);
});

test("the primary capsule stays anchored as middle Social hands off to Profile", () => {
  for (const rtl of [false, true]) {
    for (const minimized of [0, 1]) {
      for (const focus of [0, 0.15, 0.35, 0.5, 0.8, 1]) {
        const { nav } = resolveDockFrame(
          360,
          focus,
          minimized,
          rtl,
          true,
          "after",
          1,
        );
        expect(nav.x).toBeCloseTo(rtl ? 298 : 0);
        expect(nav.width).toBeCloseTo(62);
      }
    }
  }

  const { nav, social, profile, socialFocus } = resolveDockFrame(
    360,
    1,
    0,
    false,
    true,
    "after",
    1,
  );
  expect(nav).toMatchObject({ x: 0, width: 62 });
  expect(social).toMatchObject({ x: 72, width: 62 });
  expect(profile).toMatchObject({ x: 144, width: 216 });
  expect(socialFocus).toBe(0);
});

test("partial Social and Profile transitions share width without overlapping", () => {
  const frame = resolveDockFrame(360, 0.5, 0, false, true, "after", 0.5);
  const { nav, social, profile } = frame;
  expect(social).toBeDefined();
  if (!social) throw new Error("Social section is missing");
  expect(nav.x + nav.width).toBeLessThanOrEqual(social.x);
  expect(social.x + social.width).toBeLessThanOrEqual(profile.x);
  expect(profile.x + profile.width).toBeLessThanOrEqual(360);
});

test("Social expansion mirrors in RTL and supports placement before the primary", () => {
  const before = resolveDockFrame(360, 0, 0, false, true, "before", 1);
  expect(before.social).toMatchObject({ x: 0, width: 216 });
  expect(before.nav).toMatchObject({ x: 226, width: 62 });
  const rtl = resolveDockFrame(360, 0, 0, true, true, "after", 1);
  expect(rtl.social).toMatchObject({ x: 72, width: 216 });
  expect(rtl.nav).toMatchObject({ x: 298, width: 62 });
  for (const frame of [before, rtl]) {
    const social = frame.social;
    if (!social) throw new Error("Social section is missing");
    expect(social.x).toBeGreaterThanOrEqual(0);
    expect(social.x + social.width).toBeLessThanOrEqual(360);
    expect(frame.nav.x + frame.nav.width).toBeLessThanOrEqual(360);
    expect(frame.profile.x + frame.profile.width).toBeLessThanOrEqual(360);
  }
});

test("dock physical order mirrors the standalone Social placement in RTL", () => {
  expect(
    dockPhysicalOrder(["chats", "calls", "people"], true, "after", false),
  ).toEqual(["chats", "calls", "people", "social"]);
  expect(
    dockPhysicalOrder(["chats", "calls", "people"], true, "after", true),
  ).toEqual(["social", "people", "calls", "chats"]);
});

test("a 320 point phone preserves 48 point primary targets with three sections", () => {
  const layout = resolveDockWidth(320, 3, true);
  expect(layout.width).toBe(296);
  expect(layout.primaryItemWidth).toBe(48);
});

test("primary tab highlights keep their icon centers at both strip edges", () => {
  const nav = { x: 0, y: 0, width: 216, height: 62, radius: 31 };
  const itemWidth = 208 / 3;
  for (const rtl of [false, true]) {
    const strip = resolveDockStripFrame(nav, 208, 1, rtl, 4);
    for (const index of [0, 1, 2]) {
      const center = strip.x + (index + 0.5) * itemWidth;
      const thumb = resolveDockThumbFrame(
        nav,
        strip.x,
        itemWidth,
        index,
        1,
        13,
        4,
        54,
        1,
      );
      expect(thumb.x + thumb.width / 2).toBeCloseTo(center);
      expect(thumb.x).toBeGreaterThanOrEqual(nav.x + 4);
      expect(thumb.x + thumb.width).toBeLessThanOrEqual(nav.x + nav.width - 4);
      expect(resolveDockPrimaryIndex(center + 120, 120, strip, 3)).toBe(index);
    }
  }
});

test("RTL strip scaling keeps its outside inset fixed", () => {
  const strip = resolveDockStripFrame(
    { x: 40, width: 216 },
    208,
    0.55,
    true,
    4,
  );
  expect(strip.x + strip.width).toBeCloseTo(252);
});

test("primary selection follows its stable name after reorder and falls back when disabled", () => {
  const reordered = ["people", "calls", "chats"] as const;
  const withoutChats = ["people", "calls"] as const;
  expect(resolvePrimaryDockItem("calls", reordered)).toBe("calls");
  expect(resolvePrimaryDockItem("chats", withoutChats)).toBe("people");
});

test("scroll minimization keeps all glass sections at the same height", () => {
  for (const scroll of [0, 0.25, 0.5, 1]) {
    const { nav, profile, social } = resolveDockFrame(
      360,
      0,
      scroll,
      true,
      true,
      "before",
      1,
    );
    for (const section of [nav, profile, social]) {
      expect(section?.height).toBe(62);
      expect(section?.y).toBe(0);
    }
  }
  const scrolled = resolveDockFrame(360, 0, 1, false);
  expect(scrolled.nav.width).toBeLessThan(
    resolveDockFrame(360, 0, 0, false).nav.width,
  );
  const opened = resolveDockFrame(360, 1, 1, false);
  expect(opened).toEqual(resolveDockFrame(360, 1, 0, false));
});
