import { expect, test } from "bun:test";
import { createAuthorModeration } from "@/core/social/author-moderation-requests";

test("a failed profile mute read offers a retry without toggling the author", async () => {
  let reads = 0;
  let writes = 0;
  const menu = createAuthorModeration(
    async () => {
      if (!reads++) throw new Error("busy");
      return true;
    },
    async () => {
      writes++;
    },
  );
  const stop = menu.start();
  await Promise.resolve();
  expect(menu.snapshot()).toEqual({ status: "failed" });
  await menu.select();
  expect(menu.snapshot()).toEqual({ status: "ready", muted: true });
  expect(writes).toBe(0);
  stop();
});

test("refocusing the same profile cancels the previous read and rechecks the saved list", async () => {
  const first = Promise.withResolvers<boolean>();
  const reads: AbortSignal[] = [];
  const menu = createAuthorModeration(
    (signal) => {
      reads.push(signal);
      return reads.length === 1 ? first.promise : Promise.resolve(true);
    },
    async () => {},
  );
  const leave = menu.start();
  leave();
  const stop = menu.start();
  await Promise.resolve();
  first.resolve(false);
  await first.promise;
  expect(reads[0].aborted).toBe(true);
  expect(menu.snapshot()).toEqual({ status: "ready", muted: true });
  stop();
});

test("a mute operation cannot run twice or publish after blur", async () => {
  const write = Promise.withResolvers<void>();
  const writes: boolean[] = [];
  const menu = createAuthorModeration(
    async () => false,
    (muted) => {
      writes.push(muted);
      return write.promise;
    },
  );
  const stop = menu.start();
  await Promise.resolve();
  const saving = menu.select();
  await menu.select();
  stop();
  const again = menu.start();
  write.resolve();
  await saving;
  expect(menu.snapshot()).toEqual({ status: "ready", muted: false });
  expect(writes).toEqual([true]);
  again();
});

test("an uncertain mutation reloads the new authoritative state", async () => {
  let saved = false;
  const menu = createAuthorModeration(
    async () => saved,
    async (muted) => {
      saved = muted;
      throw new Error("lost response");
    },
  );
  const stop = menu.start();
  await Promise.resolve();
  await expect(menu.select()).rejects.toThrow("lost response");
  expect(menu.snapshot()).toEqual({ status: "ready", muted: true });
  stop();
});
