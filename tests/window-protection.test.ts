import { expect, test } from "bun:test";
import { createWindowProtection } from "../src/core/security/window-protection";

test("departing during native protection cannot reveal secrets or expose the next screen", async () => {
  const acquired = Promise.withResolvers<void>();
  const ready = Promise.withResolvers<void>();
  const events: string[] = [];
  const protection = createWindowProtection({
    capture: async (prevent) => {
      events.push("capture " + prevent);
      if (prevent) await acquired.promise;
    },
  });
  const close = protection.protectSecrets(
    () => events.push("departed"),
    () => events.push("failed"),
  );
  await Promise.resolve();
  const leave = protection.protectSecrets(ready.resolve, ready.reject);
  close();
  close();
  acquired.resolve();
  await ready.promise;
  expect(events).toEqual(["capture true"]);
  await protection.setAppLock(true);
  leave();
  await protection.setAppLock(false);
  expect(events).toEqual(["capture true", "capture false"]);
});

test("the app switcher remains protected across overlapping key and recovery screens", async () => {
  const events: string[] = [];
  const protection = createWindowProtection({
    capture: async (on) => {
      events.push("capture " + on);
    },
    switcher: async (on) => {
      events.push("switcher " + on);
    },
  });
  await protection.setAppLock(true);
  const a = Promise.withResolvers<void>();
  const b = Promise.withResolvers<void>();
  const close = protection.protectSecrets(a.resolve, a.reject);
  await a.promise;
  const leave = protection.protectSecrets(b.resolve, b.reject);
  await b.promise;
  close();
  await protection.setAppLock(false);
  expect(events).toEqual(["switcher true", "capture true"]);
  leave();
  await protection.setAppLock(false);
  expect(events).toEqual([
    "switcher true",
    "capture true",
    "switcher false",
    "capture false",
  ]);
});

test("failed screen protection stays private and a subsequent visit can retry", async () => {
  const events: string[] = [];
  let fail = true;
  const protection = createWindowProtection({
    capture: async (on) => {
      events.push("capture " + on);
      if (on && fail) throw Error("unavailable");
    },
  });
  const rejected = Promise.withResolvers<void>();
  const close = protection.protectSecrets(
    () => rejected.reject(Error("unprotected")),
    rejected.resolve,
  );
  await rejected.promise;
  close();
  await protection.setAppLock(false);
  fail = false;
  const ready = Promise.withResolvers<void>();
  const leave = protection.protectSecrets(ready.resolve, ready.reject);
  await ready.promise;
  leave();
  await protection.setAppLock(false);
  expect(events).toEqual([
    "capture true",
    "capture false",
    "capture true",
    "capture false",
  ]);
});
