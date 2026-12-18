import { expect, test } from "bun:test";
import {
  searchGap,
  searchSize,
  tabGeometry,
  trackInset,
} from "@/components/ui/gooey-search-tabs/layout";
import { en } from "@/i18n/locales/en";
import { he } from "@/i18n/locales/he";

test("the four Media tabs fill the measured track with symmetric ends", () => {
  for (const width of [260, 288, 328, 351.5, 352, 412, 511, 720, 1123]) {
    const { slot, track } = tabGeometry(width, 4, 1);
    expect(searchSize + searchGap + track).toBeCloseTo(width);
    expect(slot).toBeGreaterThanOrEqual(48);
    expect(track - (trackInset + 4 * slot)).toBeCloseTo(trackInset);
    for (let i = 0; i < 4; i++) {
      const center = trackInset + (i + 0.5) * slot;
      const other = trackInset + (3 - i + 0.5) * slot;
      expect(center + other).toBeCloseTo(track);
    }
  }
});

test("Media keeps every category available when font or window size changes", () => {
  expect(tabGeometry(352, 4, 1)).toMatchObject({
    mode: "both",
    slot: 72,
    fullLabels: false,
  });
  expect(tabGeometry(288, 4, 1).mode).toBe("text");
  expect(tabGeometry(352, 4, 2).mode).toBe("icon");
  expect(tabGeometry(720, 4, 1).fullLabels).toBeTrue();
  expect(en.messages.sharedMedia.title).toBe("Media");
  expect(he.messages.sharedMedia.title).toBe("מדיה");
});
