import { expect, test } from "bun:test";
import { createInvitationLookup } from "../src/core/marmot/invitations";

test("invitation detail reads are bounded, shared across deltas and revoked on removal", async () => {
  const rows = Array.from({ length: 40 }, (_, index) => ({
    id: `opaque,${index}`,
    invited: true,
  }));
  const pending: ReturnType<
    typeof Promise.withResolvers<{ inviter: string }>
  >[] = [];
  const ids: string[] = [];
  const lookup = createInvitationLookup(async (id) => {
    ids.push(id);
    const job = Promise.withResolvers<{ inviter: string }>();
    pending.push(job);
    return job.promise;
  });
  lookup.sync(rows, true);
  expect(ids).toEqual(rows.slice(0, 4).map((row) => row.id));
  lookup.sync(rows.slice(0, 6), true);
  expect(ids).toHaveLength(4);
  lookup.pause();
  for (const job of pending) job.resolve({ inviter: "a" });
  await Bun.sleep(0);
  expect(ids).toHaveLength(4);
  const replacement = { ...rows[0] };
  lookup.sync([replacement, ...rows.slice(1, 6)], true);
  expect(ids.slice(4)).toEqual([replacement.id, rows[4].id, rows[5].id]);
  expect(lookup.snapshot().get(rows[1])?.result?.inviter).toBe("a");
  expect(lookup.snapshot().has(rows[0])).toBe(false);
  expect(lookup.snapshot().get(replacement)?.result).toBeUndefined();
  lookup.sync([], false);
  for (const job of pending) job.resolve({ inviter: "b" });
  await Bun.sleep(0);
  expect(lookup.snapshot().size).toBe(0);
});

test("retry only re-reads failed invitations and never shows a removed or non-invited row", async () => {
  let attempts = 0;
  const lookup = createInvitationLookup(async (id) => {
    if (id === "bad" && ++attempts === 1) throw new Error("offline");
    return { inviter: id };
  });
  const hidden = { id: "accepted", invited: false };
  const bad = { id: "bad", invited: true };
  const ok = { id: "ok", invited: true };
  lookup.sync([bad, ok, hidden], true);
  await Bun.sleep(0);
  expect(lookup.snapshot().has(hidden)).toBe(false);
  expect(lookup.snapshot().get(bad)?.failed).toBe(true);
  const before = lookup.snapshot().get(ok);
  lookup.retry();
  await Bun.sleep(0);
  expect(lookup.snapshot().get(bad)?.result?.inviter).toBe("bad");
  expect(lookup.snapshot().get(ok)).toBe(before);
  expect(attempts).toBe(2);
});
