import { expect, test } from "bun:test";
import {
  dockExpansion,
  resolveDockFrame,
} from "../src/components/navigation/dock-geometry";
import { dockDestinationAt } from "../src/components/navigation/dock-input";

test("Social remains an independent touch destination while Profile is expanded", () => {
  for (const rtl of [false, true]) {
    for (const placement of ["before", "after"] as const) {
      const frame = resolveDockFrame(
        360,
        dockExpansion("profile"),
        0,
        rtl,
        true,
        placement,
      );
      const { social, profile, nav } = frame;
      if (!social) throw new Error("Social capsule is missing");
      const point = (x: number) =>
        dockDestinationAt({
          x,
          y: 31,
          frame,
          stripWidth: 208,
          rtl,
          primary: ["chats", "people", "calls"],
          previousPrimary: "people",
        });
      expect(point(social.x + social.width / 2)).toEqual({
        section: "social",
        name: "social",
      });
      expect(point(nav.x + nav.width / 2)).toEqual({
        section: "primary",
        name: "people",
      });
      expect(point(profile.x + profile.width / 2)).toBeUndefined();
    }
  }
});

test("a primary slot uses physical order and a collapsed primary remembers a route by name", () => {
  const primary = ["people", "calls", "chats"];
  const active = resolveDockFrame(
    360,
    dockExpansion("primary"),
    0,
    true,
    true,
    "after",
  );
  const point = (frame: typeof active, x: number, order: string[]) =>
    dockDestinationAt({
      x,
      y: 31,
      frame,
      stripWidth: 208,
      rtl: true,
      primary: order,
      previousPrimary: "calls",
    });
  expect(point(active, active.nav.x + 35, primary)?.name).toBe("people");
  expect(point(active, active.nav.x + 105, primary)?.name).toBe("calls");
  expect(point(active, active.nav.x + 174, primary)?.name).toBe("chats");

  const folded = resolveDockFrame(
    360,
    dockExpansion("social"),
    0,
    true,
    true,
    "after",
  );
  expect(
    point(folded, folded.nav.x + 31, ["calls", "chats", "people"])?.name,
  ).toBe("calls");
  expect(point(folded, folded.nav.x + 31, ["people", "chats"])?.name).toBe(
    "people",
  );
});
