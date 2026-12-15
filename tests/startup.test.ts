import { expect, test } from "bun:test";
import { createStartup } from "../src/services/startup";

function database() {
  let closed = 0;
  return {
    $client: {
      closeSync() {
        closed++;
      },
    },
    closes: () => closed,
  };
}

test("only a successfully loaded live account accepts links across startup, lock, and retirement", async () => {
  let current = true;
  const state = { enabled: true, active: true, locked: false };
  const account = {
    status: "ready" as const,
    db: database(),
    isCurrent: () => current,
    lock: { getState: () => state },
  };
  const attempt = Promise.withResolvers<typeof account>();
  let starts = 0;
  const boot = createStartup(async () => {
    if (++starts === 1) throw new Error("post-lock startup failure");
    return attempt.promise;
  });
  expect(boot.acceptsLiveLink()).toBe(false);
  await expect(boot.initialize()).rejects.toThrow("post-lock startup failure");
  expect(boot.acceptsLiveLink()).toBe(false);
  const next = boot.initialize();
  expect(boot.initialize()).toBe(next);
  expect(boot.acceptsLiveLink()).toBe(false);
  attempt.resolve(account);
  expect(await next).toBe(account);
  expect(boot.acceptsLiveLink()).toBe(true);
  state.active = false;
  expect(boot.acceptsLiveLink()).toBe(false);
  state.active = true;
  state.locked = true;
  expect(boot.acceptsLiveLink()).toBe(false);
  state.locked = false;
  current = false;
  expect(boot.acceptsLiveLink()).toBe(false);
  boot.finish(account.db);
  expect(account.db.closes()).toBe(1);
  expect(starts).toBe(2);
});

test("late cleanup from onboarding cannot reset the replacement or double-close its predecessor", async () => {
  const first = database();
  const second = database();
  let starts = 0;
  const boot = createStartup(async () => ({
    status: "welcome" as const,
    db: ++starts === 1 ? first : second,
  }));
  await boot.initialize();
  expect(boot.acceptsLiveLink()).toBe(false);
  boot.finish(first);
  const replacement = boot.initialize();
  boot.finish(first);
  expect(await replacement).toMatchObject({ db: second });
  boot.finish(first);
  expect(boot.initialize()).toBe(replacement);
  expect(first.closes()).toBe(1);
  expect(second.closes()).toBe(0);
  expect(starts).toBe(2);
});
