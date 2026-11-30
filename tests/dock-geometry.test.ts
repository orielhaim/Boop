import { expect, test } from "bun:test";
import {
  dockLensIntensity,
  resolveDockFrame,
} from "../src/components/navigation/dock-geometry";

test("the lens follows the remaining travel, drag speed, and row visibility", () => {
  expect(dockLensIntensity(-1, 0, 0, 1)).toEqual({ surface: 1, content: 1 });
  expect(dockLensIntensity(0.5, 0, 0, 0.5)).toEqual({
    surface: 0.25,
    content: 0.25,
  });
  expect(dockLensIntensity(0, 0, 0, 1)).toEqual({ surface: 0, content: 0 });
  expect(dockLensIntensity(0, 0, 0.5, 1)).toEqual({
    surface: 0.5,
    content: 0.14,
  });
  expect(dockLensIntensity(0, -6, 0, 1)).toEqual({
    surface: 0.6,
    content: 0.6,
  });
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

test("scroll minimization releases its height when the account opens", () => {
  const scrolled = resolveDockFrame(360, 0, 1, false);
  const opened = resolveDockFrame(360, 1, 1, false);
  expect(scrolled.nav.height).toBe(46);
  expect(opened.nav.height).toBe(62);
  expect(opened).toEqual(resolveDockFrame(360, 1, 0, false));
});

test("the avatar stays attached to the profile edge as scroll collapse releases", () => {
  const almost = resolveDockFrame(360, 0.8, 0.00001, false);
  const released = resolveDockFrame(360, 0.8, 0, false);
  expect(almost.avatar.x).toBeCloseTo(released.avatar.x, 3);
  for (const rtl of [false, true]) {
    const frames = Array.from({ length: 21 }, (_, tick) =>
      resolveDockFrame(360, tick / 20, 1 - tick / 20, rtl),
    );
    expect(frames[0].avatar.y).toBe(8);
    expect(frames[0].avatar.x).toBe(rtl ? 0 : 314);
    expect(frames[20].avatar.x).toBe(rtl ? 234 : 80);
    for (let i = 1; i < frames.length; i++) {
      const dx = frames[i].avatar.x - frames[i - 1].avatar.x;
      expect(rtl ? dx : -dx).toBeGreaterThan(0);
    }
  }
});
