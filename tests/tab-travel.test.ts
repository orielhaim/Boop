import { expect, test } from "bun:test";
import {
  nextTabTravel,
  tabToFocus,
  tabActionVisibility,
  nextPrimaryTab,
  resolveTabPressTarget,
} from "../src/components/navigation/tab-travel";

test("warm tab navigation hands off once the incoming page is visible", () => {
  const intent = { name: "people", confirmed: true };
  const frame = { from: "chats", to: "people", sign: 1 } as const;
  expect(tabToFocus(undefined, frame, 1, true)).toBeUndefined();
  expect(
    tabToFocus({ ...intent, confirmed: false }, frame, 1, true),
  ).toBeUndefined();
  expect(tabToFocus(intent, frame, 0.5, true)).toBeUndefined();
  expect(tabToFocus(intent, frame, 0.8, true)).toBe("people");
  expect(tabToFocus(intent, frame, 0, false)).toBe("people");
  const reversal = { name: "chats", confirmed: true };
  expect(tabToFocus(reversal, frame, 1, true)).toBeUndefined();
  expect(
    tabToFocus(reversal, { from: "people", to: "chats", sign: -1 }, 1, true),
  ).toBe("chats");
});

test("the plus stays anchored at the dock and only changes visibility when ownership changes", () => {
  const routes = ["people", "social"];
  expect(
    tabActionVisibility(
      { from: "people", to: "social", sign: 1 },
      0.25,
      routes,
    ),
  ).toBe(1);
  const leaving = { from: "people", to: "chats", sign: -1 } as const;
  const entering = { from: "chats", to: "people", sign: 1 } as const;
  for (const at of [0, 0.1, 0.35, 0.5, 0.85, 1]) {
    expect(tabActionVisibility(leaving, at, routes)).toBeCloseTo(
      tabActionVisibility(entering, 1 - at, routes),
    );
  }
  expect(tabActionVisibility(entering, -0.01, routes)).toBe(0);
  expect(tabActionVisibility(leaving, 1.01, routes)).toBe(0);
  expect(tabActionVisibility({ to: "chats", sign: 1 }, 1, routes)).toBe(0);
});

test("idle tab preparation only requests unmounted registered pages", () => {
  const routeNames = ["index", "chats", "people", "social", "calls"];
  const chats = { name: "chats" };
  const people = { name: "people", params: { section: "calls" } };
  expect(nextPrimaryTab({ routeNames, routes: [chats] })).toBe("people");
  expect(nextPrimaryTab({ routeNames, routes: [people] })).toBe("chats");
  expect(
    nextPrimaryTab({ routeNames, routes: [chats, people] }),
  ).toBeUndefined();
  expect(
    nextPrimaryTab({ routeNames: ["people", "social"], routes: [people] }),
  ).toBeUndefined();
});

test("a newly enabled Calls tab can be pressed before its route is instantiated", () => {
  const state = {
    index: 0,
    routeNames: ["index", "calls", "people", "profile"],
    routes: [{ name: "index", key: "chats-key" }],
  };
  expect(resolveTabPressTarget(state, "calls", "/calls")).toEqual({
    eventTarget: "/calls",
    selected: false,
  });
  expect(resolveTabPressTarget(state, "index", "/")).toEqual({
    eventTarget: "chats-key",
    selected: true,
  });
  expect(
    resolveTabPressTarget(
      { ...state, routeNames: ["index"] },
      "calls",
      "/calls",
    ),
  ).toBeUndefined();
});

test("tab direction follows the physical order, including the optional Calls tab", () => {
  const frame = { to: "index", sign: 1 } as const;
  expect(
    nextTabTravel(
      frame,
      1,
      "calls",
      ["calls", "index", "people", "profile"],
      false,
    ),
  ).toEqual({
    kind: "slide",
    frame: { from: "index", to: "calls", sign: -1 },
    start: 0,
  });
  expect(
    nextTabTravel(
      frame,
      1,
      "calls",
      ["profile", "people", "index", "calls"],
      false,
    ),
  ).toEqual({
    kind: "slide",
    frame: { from: "index", to: "calls", sign: 1 },
    start: 0,
  });
});

test("rapid reversal preserves the positions of the incoming and outgoing tabs", () => {
  expect(
    nextTabTravel(
      { from: "index", to: "profile", sign: 1 },
      0.25,
      "index",
      ["index", "people", "profile"],
      false,
    ),
  ).toEqual({
    kind: "slide",
    frame: { from: "profile", to: "index", sign: -1 },
    start: 0.75,
  });
});

test("a removed Calls tab or reduced motion settles directly to the selected screen", () => {
  const frame = { to: "calls", sign: 1 } as const;
  const expected = {
    kind: "settle",
    frame: { to: "people", sign: 1 },
  } as const;
  expect(
    nextTabTravel(frame, 0.5, "people", ["index", "people", "profile"], false),
  ).toEqual(expected);
  expect(
    nextTabTravel(
      frame,
      0.5,
      "people",
      ["index", "calls", "people", "profile"],
      true,
    ),
  ).toEqual(expected);
});

test("Social dock coating follows the page in both directions, including reversals", () => {
  for (const order of [
    ["chats", "people", "social"],
    ["social", "people", "chats"],
  ]) {
    const incoming = nextTabTravel(
      { to: "chats", sign: 1 },
      1,
      "social",
      order,
      false,
    );
    if (incoming.kind !== "slide") throw new Error("Expected a slide");
    for (const position of [0, 0.125, 0.5, 0.875, 1]) {
      expect(tabActionVisibility(incoming.frame, position, ["social"])).toBe(
        position,
      );
      const reversed = nextTabTravel(
        incoming.frame,
        position,
        "chats",
        order,
        false,
      );
      if (reversed.kind !== "slide") throw new Error("Expected a reversal");
      expect(
        tabActionVisibility(reversed.frame, reversed.start, ["social"]),
      ).toBe(position);
    }
  }
  expect(tabActionVisibility({ to: "social", sign: 1 }, 1, ["social"])).toBe(1);
  expect(tabActionVisibility({ to: "people", sign: 1 }, 1, ["social"])).toBe(0);
});
