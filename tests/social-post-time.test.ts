import { expect, test } from "bun:test";
import {
  formatPostDate,
  relativePostTime,
} from "../src/components/social/post-time";

test("relative post time changes at boundaries based on the post timestamp", () => {
  const createdAt = 1_800_000_017;
  const age = (seconds: number) =>
    relativePostTime(createdAt, (createdAt + seconds) * 1000);

  expect(age(-60)).toEqual({ unit: "minute", count: 0 });
  expect(age(59.999)).toEqual({ unit: "minute", count: 0 });
  expect(age(60)).toEqual({ unit: "minute", count: 1 });
  expect(age(3599.999)).toEqual({ unit: "minute", count: 59 });
  expect(age(3600)).toEqual({ unit: "hour", count: 1 });
  expect(age(86399.999)).toEqual({ unit: "hour", count: 23 });
  expect(age(86400)).toEqual({ unit: "day", count: 1 });
  expect(age(604799.999)).toEqual({ unit: "day", count: 6 });
  expect(age(604800)).toBeNull();
});

test("invalid dates do not render a relative or absolute timestamp", () => {
  expect(relativePostTime(9e12, Date.now())).toBeNull();
  expect(formatPostDate(9e12, "he")).toBe("");
});
