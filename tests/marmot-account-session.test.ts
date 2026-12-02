import { expect, test } from "bun:test";
import {
  createMarmotCatchUp,
  createMarmotSession,
} from "@/core/marmot/account-session";

const discovery: string[] = [];

test("readiness joins the current account transition when configuration changes mid-wait", async () => {
  const first = Promise.withResolvers<"local_ready">();
  const second = Promise.withResolvers<"local_ready">();
  const firstStarted = Promise.withResolvers<void>();
  const secondStarted = Promise.withResolvers<void>();
  const session = createMarmotSession({
    open(_discovery, origin) {
      if (origin === "first") {
        firstStarted.resolve();
        return first.promise;
      }
      secondStarted.resolve();
      return second.promise;
    },
    async close() {},
    beforeClose: () => undefined,
  });
  void session.start(discovery, "first");
  await firstStarted.promise;
  let outcome: string | undefined;
  const ready = session.ready().then(
    () => {
      outcome = "ready";
    },
    () => {
      outcome = "failed";
    },
  );
  await Promise.resolve();
  void session.start(discovery, "second");
  first.resolve("local_ready");
  await secondStarted.promise;
  await Promise.resolve();
  const duringReplacement = outcome;
  second.resolve("local_ready");
  await ready;
  await session.stop();
  expect(duringReplacement).toBeUndefined();
  expect(outcome).toBe("ready");
});

test("returning to the app during an earlier sync schedules another catch-up", async () => {
  const initial = Promise.withResolvers<void>();
  const resumed = Promise.withResolvers<void>();
  const calls: string[] = [];
  let active = true;
  const sync = createMarmotCatchUp({
    allowed: () => active,
    async wake() {
      calls.push("wake");
    },
    async catchUp() {
      calls.push("sync");
      if (calls.length === 1) await initial.promise;
      else resumed.resolve();
    },
  });
  sync.request();
  active = false;
  sync.pause();
  sync.request(true);
  expect(calls).toEqual(["sync"]);
  active = true;
  sync.request(true);
  sync.request();
  initial.resolve();
  await resumed.promise;
  expect(calls).toEqual(["sync", "wake", "sync"]);
});

test("foreground catch-up retries a transient failure without another app state change", async () => {
  const recovered = Promise.withResolvers<void>();
  let attempts = 0;
  const sync = createMarmotCatchUp({
    allowed: () => true,
    async wake() {},
    async catchUp() {
      if (++attempts === 1) throw new Error("relay unavailable");
      recovered.resolve();
    },
  });
  sync.request(true);
  await recovered.promise;
  expect(attempts).toBe(2);
});

test("automatically recovers a transient open without a connectivity event", async () => {
  let attempts = 0;
  const ready = Promise.withResolvers<void>();
  const session = createMarmotSession({
    async open() {
      if (++attempts === 1) throw new Error("temporarily unavailable");
      return "local_ready";
    },
    async close() {},
    beforeClose: () => undefined,
  });
  const unsubscribe = session.subscribe(() => {
    if (session.status() === "ready") ready.resolve();
  });
  try {
    await session.start(discovery, null);
    expect(session.status()).toBe("failed");
    await Promise.race([ready.promise, Bun.sleep(700)]);
    expect(session.status()).toBe("ready");
    expect(attempts).toBe(2);
  } finally {
    unsubscribe();
    await session.stop();
  }
});

test("coalesces duplicate opens and reconnects after a transient failure", async () => {
  let attempts = 0;
  const session = createMarmotSession({
    async open() {
      if (++attempts === 1) throw new Error("temporarily unavailable");
      return "local_ready";
    },
    async close() {},
    beforeClose: () => undefined,
  });
  await Promise.all([
    session.start(discovery, null),
    session.start(discovery, null),
  ]);
  expect(attempts).toBe(1);
  expect(session.status()).toBe("failed");
  session.reconnected();
  await session.ready();
  expect(attempts).toBe(2);
  await session.stop();
});

test("an open that completes after stop is drained without ever publishing ready", async () => {
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const phases: string[] = [];
  const session = createMarmotSession({
    async open() {
      entered.resolve();
      await release.promise;
      return "local_ready";
    },
    async close() {
      phases.push("closed");
    },
    async beforeClose() {
      phases.push("drained");
    },
  });
  session.subscribe(() => phases.push(session.status()));
  const opening = session.start(discovery, null);
  await entered.promise;
  const closing = session.stop();
  release.resolve();
  await Promise.all([opening, closing]);
  expect(phases).toEqual([
    "pending",
    "pending",
    "drained",
    "closed",
    "pending",
  ]);
  await expect(session.ready()).rejects.toThrow("AccountClosed");
});

test("configuration changes drain the previous session before opening its replacement", async () => {
  const phases: (string | null)[] = [];
  const session = createMarmotSession({
    async open(_, origin) {
      phases.push(origin);
      return "network_ready";
    },
    async close() {
      phases.push("closed");
    },
    async beforeClose() {
      phases.push("drained");
    },
  });
  await session.start(discovery, null);
  await session.start(discovery, "https://media.example.com");
  expect(phases).toEqual([
    null,
    "drained",
    "closed",
    "https://media.example.com",
  ]);
  await session.stop();
});

test("changing the local Chats relay policy pauses the previous native transport", async () => {
  const events: unknown[] = [];
  const session = createMarmotSession({
    async open(indexers, _mediaOrigin, routes) {
      events.push({ indexers, routes });
      return "local_ready";
    },
    async close(pause) {
      events.push(pause);
    },
    beforeClose: () => undefined,
  });
  const first = {
    general: ["wss://chats.example.com/"],
    read: ["wss://chats.example.com/"],
  };
  const empty = { general: [], read: [] };
  await session.start(discovery, null, first);
  await session.start([], null, empty);
  expect(events).toEqual([
    { indexers: discovery, routes: first },
    true,
    { indexers: [], routes: empty },
  ]);
  await session.stop();
});

test("a rapid Chats re-enable still pauses the previous native messaging generation", async () => {
  let enabled = true;
  const events: string[] = [];
  const session = createMarmotSession({
    canOpen: () => enabled,
    async open() {
      events.push("open");
      return "local_ready";
    },
    async close(pauseMessaging) {
      events.push(pauseMessaging ? "pause" : "close");
    },
    beforeClose() {
      events.push("drain");
      return undefined;
    },
  });
  await session.start(discovery, null);
  enabled = false;
  await expect(session.ready()).rejects.toThrow("AccountClosed");
  const stopped = session.stop(true);
  enabled = true;
  await Promise.all([stopped, session.start(discovery, null)]);
  await session.ready();
  expect(events).toEqual(["open", "drain", "pause", "open"]);
});

test("a signed-out account stays unavailable when connectivity returns", async () => {
  let attempts = 0;
  const session = createMarmotSession({
    async open() {
      attempts++;
      throw Object.assign(new Error("signed out"), {
        code: "AccountSignedOut",
      });
    },
    async close() {},
    beforeClose: () => undefined,
  });
  await session.start(discovery, null);
  session.reconnected();
  await expect(session.ready()).rejects.toThrow("signed out");
  await Bun.sleep(350);
  expect(attempts).toBe(1);
  await session.stop();
});

test("closing a failed session cancels automatic restart", async () => {
  let attempts = 0;
  const session = createMarmotSession({
    async open() {
      attempts++;
      throw new Error("temporarily unavailable");
    },
    async close() {},
    beforeClose: () => undefined,
  });
  await session.start(discovery, null);
  await session.stop();
  await Bun.sleep(350);
  expect(attempts).toBe(1);
  expect(session.status()).toBe("pending");
});
