import { expect, test } from "bun:test";
import {
  dockPhysicalOrder,
  dockLensIntensity,
  dockSelectionWeight,
  dockExpansion,
  dockOutgoingSection,
  dockSectionsCanMerge,
  interpolateDockExpansion,
  resolveDockFrame,
  resolveDockPrimaryIndex,
  resolveDockStripFrame,
  resolveDockThumbFrame,
  resolvePrimaryDockItem,
  resolveDockWidth,
} from "../src/components/navigation/dock-geometry";

test("a tap starts without a flash and a held drag keeps full rim refraction", () => {
  for (const source of [0, 1, 2])
    for (let step = 0; step <= 200; ++step)
      expect(dockLensIntensity(step / 100, source, 0)).toEqual({
        surface: 0,
        content: 0,
      });
  expect(dockLensIntensity(1.5, 2, 1)).toEqual({ surface: 1, content: 0.98 });
  expect(dockLensIntensity(1, 0, 1)).toEqual({ surface: 1, content: 1 });
  expect(dockLensIntensity(2, 2, 0.5)).toEqual({ surface: 0.5, content: 0.28 });
  expect(dockLensIntensity(2, 0, -0.01)).toEqual({ surface: 0, content: 0 });
});

test("tapping an outer slot never selects the crossed tab, dragging previews it continuously", () => {
  for (const destination of [0, 2]) {
    expect(dockSelectionWeight(1, destination)).toBe(0);
    expect(dockSelectionWeight(destination, destination)).toBe(1);
    expect(dockSelectionWeight(1, destination, 1)).toBe(1);
    for (let step = 0; step <= 200; step++) {
      const x = step / 100;
      const weights = [0, 1, 2].map((i) =>
        dockSelectionWeight(i, destination, x),
      );
      expect(weights[0] + weights[1] + weights[2]).toBeCloseTo(1, 8);
    }
  }
});

test("the profile expands in the same 62 point row and the gap stays constant", () => {
  for (const [focus, navWidth, profileWidth] of [
    [0, 288, 62],
    [0.5, 175, 175],
    [1, 62, 288],
  ]) {
    const { nav, profile } = resolveDockFrame(
      360,
      { social: 0, profile: focus },
      false,
    );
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
  const { nav, profile } = resolveDockFrame(
    360,
    dockExpansion("profile"),
    true,
  );
  expect(nav.x).toBe(298);
  expect(profile.x).toBe(0);
  expect(profile.width).toBe(288);
  expect(nav.y).toBe(profile.y);
});

test("Social occupies an independent capsule before or after the primary section", () => {
  const after = resolveDockFrame(
    360,
    dockExpansion("primary"),
    false,
    true,
    "after",
  );
  expect(after.nav.x).toBe(0);
  expect(after.social).toEqual({
    x: 226,
    y: 0,
    width: 62,
    height: 62,
    radius: 31,
  });
  expect(after.profile.x).toBe(298);

  const before = resolveDockFrame(
    360,
    dockExpansion("primary"),
    false,
    true,
    "before",
  );
  expect(before.social?.x).toBe(0);
  expect(before.nav.x).toBe(72);
  expect(before.profile.x).toBe(298);

  const mirrored = resolveDockFrame(
    360,
    dockExpansion("primary"),
    true,
    true,
    "after",
  );
  expect(mirrored.social?.x).toBe(72);
  expect(mirrored.nav.x).toBe(144);
  expect(mirrored.profile.x).toBe(0);
});

test("Social remains independent while the profile capsule expands", () => {
  const { nav, social, profile } = resolveDockFrame(
    360,
    dockExpansion("profile"),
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
    dockExpansion("social"),
    false,
    true,
    "after",
  );
  expect(nav).toMatchObject({ x: 0, width: 62 });
  expect(social).toMatchObject({ x: 72, width: 216 });
  expect(profile).toMatchObject({ x: 298, width: 62 });
  expect(socialFocus).toBe(1);
});

test("the primary capsule stays anchored as middle Social hands off to Profile", () => {
  for (const rtl of [false, true]) {
    for (const focus of [0, 0.15, 0.35, 0.5, 0.8, 1]) {
      const { nav } = resolveDockFrame(
        360,
        interpolateDockExpansion(dockExpansion("social"), "profile", focus),
        rtl,
        true,
        "after",
      );
      expect(nav.x).toBeCloseTo(rtl ? 298 : 0);
      expect(nav.width).toBeCloseTo(62);
    }
  }

  const { nav, social, profile, socialFocus } = resolveDockFrame(
    360,
    dockExpansion("profile"),
    false,
    true,
    "after",
  );
  expect(nav).toMatchObject({ x: 0, width: 62 });
  expect(social).toMatchObject({ x: 72, width: 62 });
  expect(profile).toMatchObject({ x: 144, width: 216 });
  expect(socialFocus).toBe(0);
});

test("interrupted handoffs resume from the current frame without squeezing the gaps", () => {
  const origin = interpolateDockExpansion(
    dockExpansion("social"),
    "profile",
    0.5,
  );
  const interrupted = interpolateDockExpansion(origin, "primary", 0);
  expect(interrupted).toEqual(origin);
  for (const progress of [0, 0.25, 0.5, 0.75, 1]) {
    const next = interpolateDockExpansion(origin, "primary", progress);
    const { nav, social, profile } = resolveDockFrame(360, next, false, true);
    if (!social) throw new Error("Social section is missing");
    expect(social.x - (nav.x + nav.width)).toBeCloseTo(10);
    expect(profile.x - (social.x + social.width)).toBeCloseTo(10);
    expect(nav.width + social.width + profile.width).toBeCloseTo(340);
  }
});

test("the only pair allowed to fuse is the adjacent source and destination", () => {
  expect(dockSectionsCanMerge("social", "profile", true, "after")).toBe(true);
  expect(dockSectionsCanMerge("profile", "social", true, "after")).toBe(true);
  expect(dockSectionsCanMerge("primary", "profile", true, "after")).toBe(false);
  expect(dockSectionsCanMerge("primary", "profile", true, "before")).toBe(true);
  expect(dockSectionsCanMerge("social", "profile", true, "before")).toBe(false);
  expect(dockSectionsCanMerge("primary", "social", true, "before")).toBe(true);
  expect(dockSectionsCanMerge("social", "social", true, "after")).toBe(false);
  expect(dockSectionsCanMerge("primary", "social", false, "after")).toBe(false);
  expect(dockSectionsCanMerge("primary", "profile", false, "after")).toBe(true);
  const early = interpolateDockExpansion(
    dockExpansion("social"),
    "profile",
    0.05,
  );
  expect(dockOutgoingSection(early, "primary")).toBe("social");
  expect(dockOutgoingSection(early, "social")).toBe("profile");
  expect(
    dockOutgoingSection(dockExpansion("social"), "social"),
  ).toBeUndefined();
});

test("Social expansion mirrors in RTL and supports placement before the primary", () => {
  const before = resolveDockFrame(
    360,
    dockExpansion("social"),
    false,
    true,
    "before",
  );
  expect(before.social).toMatchObject({ x: 0, width: 216 });
  expect(before.nav).toMatchObject({ x: 226, width: 62 });
  const rtl = resolveDockFrame(
    360,
    dockExpansion("social"),
    true,
    true,
    "after",
  );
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
  const itemWidth = 208 / 3;
  for (const rtl of [false, true]) {
    const nav = resolveDockFrame(360, dockExpansion("primary"), rtl, true).nav;
    const strip = resolveDockStripFrame(nav);
    for (const index of [0, 1, 2]) {
      const center = strip.x + (index + 0.5) * itemWidth;
      const thumb = resolveDockThumbFrame(nav, 3, index, 0, 13, 54, 1);
      expect(thumb.x + thumb.width / 2).toBeCloseTo(center);
      expect(thumb.x).toBeGreaterThanOrEqual(nav.x + 4);
      expect(thumb.x + thumb.width).toBeLessThanOrEqual(nav.x + nav.width - 4);
      expect(resolveDockPrimaryIndex(center + 120, 120, strip, 3)).toBe(index);
    }
  }
});

test("closing a section narrows the selected cell without scaling it vertically", () => {
  for (const rtl of [false, true]) {
    for (const to of ["profile", "social"] as const) {
      for (const placement of ["before", "after"] as const) {
        for (let step = 0; step <= 100; step++) {
          const { nav } = resolveDockFrame(
            360,
            interpolateDockExpansion(dockExpansion("primary"), to, step / 100),
            rtl,
            true,
            placement,
          );
          const p = step / 100;
          const strip = resolveDockStripFrame(nav, p);
          for (const index of [0, 1, 2]) {
            const thumb = resolveDockThumbFrame(nav, 3, index, p, 0, 54, 0);
            expect(thumb.height).toBe(54);
            expect(thumb.y).toBe(4);
            expect(thumb.radius).toBeCloseTo(27);
            expect(thumb.width).toBeCloseTo((208 / 3) * (1 - p) + 54 * p);
            expect(thumb.x + thumb.width / 2).toBeCloseTo(
              strip.x + ((index + 0.5) * strip.width) / 3,
            );
            if (p < 1)
              expect(
                resolveDockPrimaryIndex(thumb.x + thumb.width / 2, 0, strip, 3),
              ).toBe(index);
          }
        }
      }
    }
  }
});

test("primary selection follows its stable name after reorder and falls back when disabled", () => {
  const reordered = ["people", "calls", "chats"] as const;
  const withoutChats = ["people", "calls"] as const;
  expect(resolvePrimaryDockItem("calls", reordered)).toBe("calls");
  expect(resolvePrimaryDockItem("chats", withoutChats)).toBe("people");
});

test("only an expanding section can take width from the primary strip", () => {
  for (const width of [310, 360, 480, 560])
    for (const rtl of [false, true]) {
      for (const socialEnabled of [true, false])
        for (const placement of ["before", "after"] as const) {
          for (const progress of [0, 0.25, 0.5, 0.75, 1]) {
            const expansion = interpolateDockExpansion(
              dockExpansion("primary"),
              "profile",
              progress,
            );
            const frame = resolveDockFrame(
              width,
              expansion,
              rtl,
              socialEnabled,
              placement,
            );
            const ordered = [
              frame.nav,
              frame.profile,
              ...(frame.social ? [frame.social] : []),
            ].sort((a, b) => a.x - b.x);
            expect(ordered[0].x).toBeCloseTo(0);
            const last = ordered[ordered.length - 1];
            expect(last.x + last.width).toBeCloseTo(width);
            if (progress === 0)
              expect(frame.nav.width).toBe(width - (socialEnabled ? 144 : 72));
            for (const [index, section] of ordered.entries()) {
              expect(section.height).toBe(62);
              expect(section.y).toBe(0);
              if (index > 0)
                expect(
                  section.x - ordered[index - 1].x - ordered[index - 1].width,
                ).toBeCloseTo(10);
            }
          }
        }
    }
});
