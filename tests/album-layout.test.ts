import { expect, test } from "bun:test";
import { albumFrames, albumGap } from "../src/components/messages/album-layout";
import { maxSharedItems } from "../src/core/share-in/payloads";

test("single photos keep their intrinsic frame and the lead of a three-item album spans both columns", () => {
  expect(albumFrames(1, 257)).toEqual([]);
  const [lead, left, right] = albumFrames(3, 257);
  expect(lead.width).toBe(257);
  expect(left.width + albumGap + right.width).toBe(lead.width);
  expect(left.height).toBe(right.height);
});

test("album tiles fill every row without overflow, missing items or single trailing cells", () => {
  for (const width of [206, 257.28, 300]) {
    const rowWidth = Math.floor(width);
    for (let count = 2; count <= maxSharedItems; count++) {
      const frames = albumFrames(count, width);
      expect(frames).toHaveLength(count);
      let used = 0;
      let columns = 0;
      for (const frame of frames) {
        expect(frame.width).toBeGreaterThan(0);
        expect(frame.height).toBeGreaterThan(0);
        used += (used ? albumGap : 0) + frame.width;
        columns++;
        expect(used).toBeLessThanOrEqual(rowWidth);
        if (used === rowWidth) {
          if (count !== 3) expect(columns).toBeGreaterThan(1);
          expect(columns).toBeLessThanOrEqual(3);
          used = columns = 0;
        }
      }
      expect(used).toBe(0);
    }
  }
});
