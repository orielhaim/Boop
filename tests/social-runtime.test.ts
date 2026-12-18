import { expect, test } from "bun:test";
import { createSocialRuntime } from "../src/core/social/runtime";
import type { SocialSessionHandle } from "../src/core/social/native";

const account = "ab".repeat(32);

test("a brief disable retires the old Social generation before reactivation", async () => {
  let enabled = true;
  const firstActivation = Promise.withResolvers<SocialSessionHandle>();
  const events: string[] = [];
  let generation = 0;
  const runtime = createSocialRuntime({
    account,
    canRetainPresentation: () => false,
    enabled: () => enabled,
    authorized: () => enabled,
    relays: () => [],
    bridge: {
      activate() {
        events.push(`activate:${++generation}`);
        return generation === 1
          ? firstActivation.promise
          : Promise.resolve({ account, generation: String(generation) });
      },
      async authorize(handle, grant) {
        events.push(`authorize:${handle.generation}:${grant}`);
      },
      async configure(handle) {
        events.push(`configure:${handle.generation}`);
      },
      async retire(handle) {
        events.push(`retire:${handle.generation}`);
      },
    },
  });
  const starting = runtime.sync();
  await Bun.sleep(0);
  enabled = false;
  const disabling = runtime.sync();
  enabled = true;
  const reenabling = runtime.sync();
  firstActivation.resolve({ account, generation: "1" });
  await Promise.all([starting, disabling, reenabling]);
  expect(events).toEqual([
    "activate:1",
    "authorize:1:false",
    "retire:1",
    "activate:2",
    "authorize:2:true",
    "configure:2",
  ]);
  expect(runtime.getState()).toEqual({
    status: "active",
    session: { account, generation: "2" },
  });
});

test("a brief background transition revokes and restores the same Social session", async () => {
  let foreground = true;
  const events: string[] = [];
  const runtime = createSocialRuntime({
    account,
    canRetainPresentation: () => true,
    enabled: () => true,
    authorized: () => foreground,
    relays: () => [],
    bridge: {
      async activate() {
        events.push("activate");
        return { account, generation: "1" };
      },
      async authorize(_handle, grant) {
        events.push(`authorize:${grant}`);
      },
      async configure() {
        events.push("configure");
      },
      async retire() {
        events.push("retire");
      },
    },
  });
  await runtime.sync();
  const handle = runtime.getState().session;
  if (!handle) throw new Error("Expected an authorized Social session");
  foreground = false;
  const suspending = runtime.sync();
  expect(runtime.getState()).toEqual({
    status: "paused",
    session: null,
    presentation: handle,
  });
  foreground = true;
  const resuming = runtime.sync();
  await Promise.all([suspending, resuming]);
  expect(events).toEqual([
    "activate",
    "authorize:true",
    "configure",
    "authorize:false",
    "authorize:true",
  ]);
  expect(runtime.getState()).toEqual({ status: "active", session: handle });
  expect(runtime.getState().session).toBe(handle);
});

test("queued enabled syncs do not revoke a live feed window", async () => {
  const events: string[] = [];
  const runtime = createSocialRuntime({
    account,
    canRetainPresentation: () => false,
    enabled: () => true,
    authorized: () => true,
    relays: () => [],
    bridge: {
      async activate() {
        return { account, generation: "7" };
      },
      async authorize(_handle, grant) {
        events.push(`authorize:${grant}`);
      },
      async configure() {},
      async retire() {},
    },
  });
  await runtime.sync();
  events.length = 0;
  await Promise.all([runtime.sync(), runtime.sync()]);
  expect(events).toEqual(["authorize:true"]);
  expect(runtime.getState()).toEqual({
    status: "active",
    session: { account, generation: "7" },
  });
});

for (const reason of ["lock", "disable", "stop"]) {
  test(
    "a paused Social presentation is cleared immediately on " + reason,
    async () => {
      let enabled = true,
        foreground = true,
        unlocked = true;
      const runtime = createSocialRuntime({
        account,
        enabled: () => enabled,
        authorized: () => foreground && unlocked,
        canRetainPresentation: () => !foreground && unlocked,
        relays: () => [],
        bridge: {
          async activate() {
            return { account, generation: "1" };
          },
          async configure() {},
          async authorize() {},
          async retire() {},
        },
      });
      await runtime.sync();
      foreground = false;
      await runtime.sync();
      await runtime.sync();
      expect(runtime.getState().status).toBe("paused");
      if (reason === "lock") unlocked = false;
      if (reason === "disable") enabled = false;
      const work = reason === "stop" ? runtime.stop() : runtime.sync();
      expect(runtime.getState()).toEqual({ session: null, status: "inactive" });
      await work;
      expect(runtime.getState()).toEqual({ session: null, status: "inactive" });
      await runtime.stop();
    },
  );
}
