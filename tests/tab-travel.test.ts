import { expect, test } from "bun:test";
import {
  nextTabTravel,
  tabActionMotion,
  resolveTabPressTarget,
} from "../src/components/navigation/tab-travel";

test("a shared tab action stays still and follows a page only when one tab owns it", () => {
  const routes = ["people", "social"];
  expect(
    tabActionMotion({ from: "people", to: "social", sign: 1 }, 0.25, routes),
  ).toEqual({ opacity: 1, x: 0 });
  expect(
    tabActionMotion({ from: "social", to: "chats", sign: -1 }, 0.25, routes),
  ).toEqual({ opacity: 0.75, x: 25 });
  expect(
    tabActionMotion({ from: "chats", to: "people", sign: 1 }, 0.75, routes),
  ).toEqual({ opacity: 0.75, x: 25 });
  expect(tabActionMotion({ to: "chats", sign: 1 }, 1, routes)).toEqual({
    opacity: 0,
    x: 0,
  });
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
