import { describe, expect, test } from "bun:test";
import { createDropdownHost } from "../src/components/glassyui/dropdown/host";
import {
  dropdownWidthLimits,
  placeDropdown,
  rowAt,
  dropdownHitRows,
} from "../src/components/glassyui/dropdown/layout";

const viewport = {
  width: 390,
  height: 844,
  insets: { left: 0, right: 0, top: 47, bottom: 34 },
  keyboard: 0,
};
const anchor = { x: 281, y: 60, width: 44, height: 44 };
const menu = { width: 250, height: 336, rtl: false };

describe("window-local dropdown placement", () => {
  test("intrinsic widths respect the safe viewport and caller bounds", () => {
    expect(dropdownWidthLimits(480)).toEqual({ minWidth: 156, maxWidth: 328 });
    expect(dropdownWidthLimits(240, 100, 560)).toEqual({
      minWidth: 100,
      maxWidth: 216,
    });
    expect(dropdownWidthLimits(130)).toEqual({ minWidth: 106, maxWidth: 106 });
    expect(dropdownWidthLimits(260, 245, 196)).toEqual({
      minWidth: 196,
      maxWidth: 196,
    });
  });
  test("a sub-control supplies both origin and alignment independently of the surrounding pill", () => {
    expect(placeDropdown(anchor, menu, viewport)).toMatchObject({
      x: 75,
      y: 112,
      above: false,
      scrollable: false,
    });
    const moved = { ...anchor, x: 231, y: 736 };
    expect(placeDropdown(moved, menu, viewport)).toMatchObject({
      x: 25,
      y: 392,
      above: true,
    });
    expect(
      placeDropdown(moved, { ...menu, placement: "below" }, viewport)?.above,
    ).toBe(true);
  });
  test("a field's trailing control stays exposed on either side of a settings row", () => {
    // A tap near the row title and a tap on its value use the same visual box.
    const accessory = { x: 316, y: 176, width: 42, height: 22 };
    const size = { ...menu, width: 242, alignment: "end" as const };
    const ltr = placeDropdown(accessory, size, viewport)!;
    const rtl = placeDropdown(
      { ...accessory, x: viewport.width - accessory.x - accessory.width },
      { ...size, rtl: true },
      viewport,
    )!;
    expect(ltr.x + ltr.width).toBe(358);
    expect(rtl.x).toBe(32);
    expect(ltr.y).toBe(206);
    expect(rtl.y).toBe(ltr.y);
  });
  test("only an overlapping panel starts at the standalone button's edge", () => {
    const size = { ...menu, placement: "overlap" as const };
    const top = placeDropdown(anchor, size, viewport)!;
    expect(top.y).toBe(anchor.y);
    expect(top.x + top.width).toBe(anchor.x + anchor.width);
    const bottom = { ...anchor, y: 740 };
    const up = placeDropdown(bottom, size, viewport)!;
    expect(up.above).toBe(true);
    expect(up.y + up.height).toBe(bottom.y + bottom.height);
    expect(placeDropdown(anchor, menu, viewport)!.y).toBeGreaterThan(
      anchor.y + anchor.height,
    );
  });
  test("start and end mirror, physical alignment and insets stay in window coordinates", () => {
    const centered = { ...anchor, x: 169 };
    for (const alignment of ["start", "end", "center"] as const) {
      const size = { ...menu, width: 146, alignment };
      const ltr = placeDropdown(centered, size, viewport)!;
      const rtl = placeDropdown(
        { ...centered, x: viewport.width - centered.width - centered.x },
        { ...size, rtl: true },
        viewport,
      )!;
      expect(rtl.x).toBe(viewport.width - ltr.x - ltr.width);
    }
    expect(
      placeDropdown(
        anchor,
        { ...menu, width: 900 },
        { ...viewport, insets: { ...viewport.insets, left: 30, right: 20 } },
      ),
    ).toMatchObject({ x: 42, width: 316 });
  });
  test("a large menu scrolls above the keyboard and does not count the home inset twice", () => {
    const ime = { ...viewport, keyboard: 314 };
    const panel = placeDropdown(
      { ...anchor, y: 450 },
      { ...menu, height: 910 },
      ime,
    )!;
    expect(panel.above).toBe(true);
    expect(panel.scrollable).toBe(true);
    expect(panel.y).toBe(55);
    expect(panel.y + panel.height).toBe(442);
    expect(placeDropdown({ ...anchor, y: 532 }, menu, ime)).toBeNull();
    expect(placeDropdown({ ...anchor, width: 0 }, menu, viewport)).toBeNull();
    expect(placeDropdown({ ...anchor, x: -44 }, menu, viewport)).toBeNull();
  });
  test("oversized placements remain finite in narrow, folded and landscape windows", () => {
    for (const width of [130, 320, 393, 1100])
      for (const height of [140, 380, 710, 1024]) {
        for (const rtl of [false, true])
          for (const gap of [0, 12, 48]) {
            const p = placeDropdown(
              { x: width * 0.67, y: height * 0.53, width: 50, height: 48 },
              { ...menu, width: 560, height: 1380, rtl, gap },
              { ...viewport, width, height },
            )!;
            expect(p.width).toBeGreaterThan(0);
            expect(p.height).toBeGreaterThan(0);
            expect(p.x).toBeGreaterThanOrEqual(12);
            expect(p.y).toBeGreaterThanOrEqual(55);
            expect(p.x + p.width).toBeLessThanOrEqual(width - 12);
            expect(p.y + p.height).toBeLessThanOrEqual(height - 42);
          }
      }
  });
});

test("scrubbing inverts deformation and scroll, skips separators and disabled rows, cancels outside", () => {
  const rows = dropdownHitRows(
    [{}, { separator: true }, { disabled: true }, {}, {}],
    [
      { top: 7, height: 54.25 },
      { top: 61.25, height: 12.75 },
      { top: 74, height: 54 },
      { top: 128, height: 124.5 },
      { top: 252.5, height: 54 },
    ],
  );
  const height = 313.5;
  const panel = { x: 20, y: 60, width: 234, height: height * 0.8 };
  const hit = (y: number, x = 88, offset = 0) =>
    rowAt(rows, panel, height, offset, x, panel.y + y * 0.8);
  expect(hit(0)).toBe(-1);
  expect(hit(10)).toBe(0);
  expect(hit(61.24)).toBe(0);
  expect(hit(61.26)).toBe(-1);
  expect(hit(252.49)).toBe(3);
  expect(hit(252.51)).toBe(4);
  expect(hit(rows[1].top + 1)).toBe(-1);
  expect(hit(rows[2].top + 1)).toBe(-1);
  expect(hit(rows[3].top + 1)).toBe(3);
  expect(hit(10, 88, rows[4].top)).toBe(4);
  expect(hit(10, 19)).toBe(-1);
  expect(hit(10, 254)).toBe(-1);
  expect(hit(height)).toBe(-1);
});

test("window ownership survives late retirement, replacement and App Lock revocation", () => {
  const host = createDropdownHost();
  const events: string[] = [];
  const session = (owner: string) => ({
    owner,
    open: true,
    content: null,
    back: () => events.push("back " + owner),
    revoke: () => {
      events.push("revoke " + owner);
      host.remove(owner);
    },
  });
  let frames = 0;
  const unsubscribe = host.subscribe(() => frames++);
  host.present(session("one"));
  host.present(session("one"));
  expect(host.read()?.open).toBe(true);
  expect(events).toEqual([]);
  host.present(session("two"));
  host.remove("one");
  expect(host.read()?.owner).toBe("two");
  expect(host.back()).toBe(true);
  host.revoke();
  host.revoke();
  expect(host.read()).toBeNull();
  expect(events).toEqual(["revoke one", "back two", "revoke two"]);
  expect(host.read()).toBeNull();
  expect(host.back()).toBe(false);
  unsubscribe();
  host.present(session("three"));
  expect(frames).toBe(4);
});

test("the outside press consumes one touch and the exit leaves the next touch available", () => {
  const host = createDropdownHost();
  const owner = {
    owner: "trigger",
    content: null,
    back: () => {},
    revoke: () => {},
  };
  for (let i = 0; i < 10; i++) {
    host.present({ ...owner, open: true });
    expect(host.read()?.open).toBe(true);
    host.present({ ...owner, open: false });
    expect(host.read()?.owner).toBe(owner.owner);
    expect(host.read()?.open).toBe(false);
  }
});
