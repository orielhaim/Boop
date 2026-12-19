import { expect, test } from "bun:test";
import {
  createConversationSearch,
  mergeContactResults,
  visibleSearchResult,
} from "@/core/marmot/conversation-search";
import { contactText } from "@/core/marmot/contact-share";

const row = (id: string) => ({
  id,
  sender: "author",
  text: id,
  sentAt: 20,
  expiresAt: null,
});
const first = { id: "older", at: 20 };

test("contact search merges localized matches without holes or duplicates at a same-second cursor", () => {
  const key =
    "79be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798";
  const reference = { ...row("b"), text: contactText(key) };
  const result = mergeContactResults(
    { rows: [row("d"), reference, row("a")], next: { id: "a", at: 20 } },
    { rows: [{ ...reference, id: "c" }, reference], next: { id: "b", at: 20 } },
    (match) => key === match,
  );
  expect(result.rows.map((hit) => hit.id)).toEqual(["d", "c", "b"]);
  expect(result.next).toEqual({ id: "b", at: 20 });
});

test("search keeps earlier results on failure, retries the same page and ignores overlapping loads", async () => {
  const cursors: unknown[] = [];
  const results = createConversationSearch(async (before) => {
    cursors.push(before);
    if (!before) return { rows: [row("recent"), row("older")], next: first };
    if (cursors.length === 2) throw new Error("interrupted");
    return { rows: [row("older"), row("last")], next: null };
  });
  await Promise.all([results.next(), results.next()]);
  expect(cursors).toEqual([undefined]);
  await results.next();
  expect(results.snapshot().status).toBe("failed");
  expect(results.snapshot().rows).toHaveLength(2);
  await results.next();
  await results.next();
  expect(cursors).toEqual([undefined, first, first]);
  expect(results.snapshot().rows.map(({ id }) => id)).toEqual([
    "recent",
    "older",
    "last",
  ]);
});

test("a filtered-out page can advance, a stale page cannot repopulate a retired search", async () => {
  const page = Promise.withResolvers<{
    rows: ReturnType<typeof row>[];
    next: null;
  }>();
  const results = createConversationSearch(async (before) =>
    before ? page.promise : { rows: [], next: first },
  );
  await results.next();
  expect(results.snapshot().next).toEqual(first);
  const loading = results.next();
  results.reset();
  page.resolve({ rows: [row("late")], next: null });
  await loading;
  expect(results.snapshot()).toEqual({ rows: [], status: "pending" });
});

test("search excludes hidden, blocked and expired messages at display and selection time", () => {
  const hidden = new Set(["hidden"]);
  const blocked = (key: string) => key === "blocked";
  expect(visibleSearchResult(row("hidden"), 1, hidden, blocked)).toBe(false);
  expect(
    visibleSearchResult(
      { ...row("live"), sender: "blocked" },
      1,
      hidden,
      blocked,
    ),
  ).toBe(false);
  const expiring = { ...row("live"), expiresAt: 100 };
  expect(visibleSearchResult(expiring, 99_999, hidden, blocked)).toBe(true);
  expect(visibleSearchResult(expiring, 100_000, hidden, blocked)).toBe(false);
});
