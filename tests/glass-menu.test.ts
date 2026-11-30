import { expect, test } from "bun:test";
import { createElement, Fragment } from "react";
import {
  createMenuMorph,
  menuMorphSettleTime,
  readMenuMorph,
} from "../src/components/glassyui/lib/menu-morph";

test("low damping settles before the open pose replaces the moving field", () => {
  const opening = createMenuMorph(true, 1, 4, null, 0, false);
  const end = menuMorphSettleTime(opening);
  expect(readMenuMorph(opening, 0.62, true).travel).toBeLessThan(0.9);
  expect(end).toBeGreaterThan(0.62);
  const resting = readMenuMorph(null, 0, true);
  for (const sample of [end, end + 0.016, end + 0.032, end + 0.15]) {
    const frame = readMenuMorph(opening, sample, true);
    expect(Math.abs(frame.travel - resting.travel)).toBeLessThanOrEqual(0.0021);
    expect(Math.abs(frame.corner - resting.corner)).toBeLessThanOrEqual(0.0021);
    expect(frame.neck).toBeLessThan(0.0021);
  }
});
import {
  menuForegroundBlur,
  projectMenuContent,
} from "../src/components/glassyui/lib/menu-content-motion";
import {
  menuRows,
  MenuCheckboxItem,
  MenuItem,
  MenuItemSubtitle,
  MenuItemTitle,
  MenuRadioGroup,
  MenuRadioItem,
  MenuSeparator,
  resolveMenuPage,
} from "../src/components/glassyui/lib/menu-items";

test("portal content stretches with the axes of the moving field", () => {
  const seed = { x: 290, y: 90, width: 30, height: 26 };
  const destination = { x: 25, y: 130, width: 250, height: 320 };

  expect(projectMenuContent(seed, destination, 1.4)).toEqual({
    translateX: 155,
    translateY: -187,
    scaleX: 0.168,
    scaleY: 0.11374999999999999,
  });
  expect(projectMenuContent(destination, destination, 1)).toEqual({
    translateX: 0,
    translateY: 0,
    scaleX: 1,
    scaleY: 1,
  });
});

test("ejection reveals rows while optical distortion and the neck are active", () => {
  const opening = createMenuMorph(true, 1, undefined, null, 0, false);
  const launch = readMenuMorph(opening, 0.04, true);
  expect(launch.rows).toBeGreaterThan(0.15);
  expect(launch.lens).toBeGreaterThan(0.9);
  expect(launch.corner).toBe(0);
  const correction = readMenuMorph(opening, 0.18, true);
  expect(correction.corner).toBeGreaterThan(0.7);
  expect(correction.neck).toBeGreaterThan(0.9);
  const settled = readMenuMorph(opening, 0.62, true);
  expect(settled.neck).toBeLessThan(0.02);
});

test("closing returns a sharp trigger while the menu rows animate out", () => {
  const closing = createMenuMorph(false, 1, undefined, null, 0, true);

  expect(
    menuForegroundBlur(readMenuMorph(closing, 0.1, false)),
  ).toBeGreaterThan(3);
  expect(menuForegroundBlur(readMenuMorph(closing, 0.43, false))).toBeLessThan(
    0.1,
  );
  expect(menuForegroundBlur(readMenuMorph(null, 0.43, false))).toBe(0);
});

test("the glass overlay fades as the trigger settles and clears at rest", () => {
  const closing = createMenuMorph(false, 1, undefined, null, 0, true);

  expect(readMenuMorph(closing, 0.1, false).overlay).toBe(1);
  expect(readMenuMorph(closing, 0.22, false).overlay).toBeLessThan(0.25);
  expect(readMenuMorph(closing, 0.31, false).overlay).toBeLessThan(0.01);
  expect(readMenuMorph(null, 0.43, false).overlay).toBe(0);
});

test("reversing midway preserves the current frame and travel velocity", () => {
  const opening = createMenuMorph(true, 1, undefined, null, 0, false);
  const closing = createMenuMorph(false, 1, undefined, opening, 0.06, false);
  const before = readMenuMorph(opening, 0.06, false);
  const retargeted = readMenuMorph(closing, 0, false);
  for (const key of Object.keys(before) as (keyof typeof before)[]) {
    expect(retargeted[key]).toBeCloseTo(before[key], 10);
  }
  expect(readMenuMorph(closing, 0.001, false).travel).toBeGreaterThan(
    before.travel,
  );
  expect(readMenuMorph(closing, 0.18, false).pinch).toBeGreaterThan(0.9);
});

test("compound items preserve accessible checked state and dispatch the next value", () => {
  const changes: (boolean | string)[] = [];
  const rows = menuRows({
    children: createElement(
      Fragment,
      null,
      createElement(
        MenuRadioGroup,
        {
          title: "Sort",
          value: "recent",
          onValueChange: (value) => changes.push(value),
        },
        createElement(MenuRadioItem, { value: "recent", title: "Recent" }),
        createElement(MenuRadioItem, { value: "name", title: "Name" }),
      ),
      createElement(MenuSeparator),
      createElement(MenuCheckboxItem, {
        title: "Descending",
        checked: true,
        keepOpen: true,
        onCheckedChange: (checked) => changes.push(checked),
      }),
    ),
  });
  const actions = rows.flatMap((row) =>
    row.kind === "item" ? [row.action] : [],
  );
  expect(rows.map((row) => row.kind)).toEqual([
    "heading",
    "item",
    "item",
    "separator",
    "item",
  ]);
  expect(actions).toMatchObject([
    { title: "Recent", checked: true, role: "radio" },
    { title: "Name", checked: false, role: "radio" },
    { title: "Descending", checked: true, role: "checkbox", keepOpen: true },
  ]);
  actions[1]?.onSelect?.();
  actions[2]?.onSelect?.();
  expect(changes).toEqual(["name", false]);
});

test("contexts can mix custom content, subtitles and nested actions", () => {
  const custom = createElement(Fragment, null, "Custom content");
  const rows = menuRows({
    children: createElement(
      Fragment,
      null,
      custom,
      createElement(
        MenuItem,
        { id: "more", submenu: [{ id: "copy", title: "Copy" }] },
        createElement(MenuItemTitle, { children: "More" }),
        createElement(MenuItemSubtitle, { children: "Additional actions" }),
      ),
    ),
  });
  expect(rows).toMatchObject([
    { kind: "content", content: "Custom content" },
    {
      kind: "item",
      action: {
        id: "more",
        title: "More",
        subtitle: "Additional actions",
        submenu: [{ id: "copy", title: "Copy" }],
      },
    },
  ]);
});

test("an open submenu follows updated data and retires when its parent disappears", () => {
  const root = menuRows({
    items: [
      {
        id: "options",
        title: "Options",
        submenu: [{ id: "copy", title: "Copy" }],
      },
    ],
  });
  const path = ["item:options"];
  expect(resolveMenuPage(root, path).rows).toMatchObject([
    { action: { title: "Copy" } },
  ]);
  const updated = menuRows({
    items: [
      {
        id: "options",
        title: "Options",
        submenu: [{ id: "save", title: "Save" }],
      },
    ],
  });
  expect(resolveMenuPage(updated, path).rows).toMatchObject([
    { action: { title: "Save" } },
  ]);
  expect(resolveMenuPage([], path)).toEqual({ keys: [], rows: [] });
});
