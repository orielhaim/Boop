import { expect, test } from "bun:test";
import { createSharedGroupLookup } from "../src/core/marmot/shared-groups";

function row(id: string, updatedAt = 1) {
  return { id, kind: "group", membership: "member", invited: false, updatedAt };
}

test("unrelated chat changes reuse membership results, but a changed group is checked again", async () => {
  const reads: string[][] = [];
  const lookup = createSharedGroupLookup("me", "peer", async (ids) => {
    reads.push(ids);
    return Object.fromEntries(
      ids.map((id) => [id, id === "other" ? ["me"] : ["peer", "me"]]),
    );
  });
  const a = row("a"),
    b = row("b", 2),
    other = row("other");
  const direct = { ...row("dm"), kind: "direct" };
  const live = () => true;
  expect(await lookup([a, b, other, direct, a], live)).toEqual([b, a]);
  expect(
    await lookup([a, b, other, { ...direct, updatedAt: 3 }], live),
  ).toEqual([b, a]);
  expect(reads).toEqual([["a", "b", "other"]]);
  const updated = { ...a, updatedAt: 4 };
  expect(await lookup([updated, b, other], live)).toEqual([updated, b]);
  expect(reads.at(-1)).toEqual(["a"]);
  expect(
    await lookup(
      [
        { ...a, invited: true },
        { ...b, membership: "left" },
      ],
      live,
    ),
  ).toEqual([]);
});

test("incomplete rosters are retryable and lost access stops the next page", async () => {
  let complete = false;
  let live = true;
  const batches: number[] = [];
  const lookup = createSharedGroupLookup("me", "peer", async (ids) => {
    batches.push(ids.length);
    if (!complete) return {};
    live = false;
    return Object.fromEntries(ids.map((id) => [id, ["me", "peer"]]));
  });
  const groups = Array.from({ length: 50 }, (_, index) => row(String(index)));
  await expect(lookup(groups, () => live)).rejects.toThrow(
    "IncompleteGroupRoster",
  );
  complete = true;
  expect(await lookup(groups, () => live)).toBeUndefined();
  expect(batches).toEqual([16, 16]);
});
