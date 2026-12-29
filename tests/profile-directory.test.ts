import { expect, test } from "bun:test";
import type { MarmotPublicProfile } from "../src/core/marmot/native";
import { createProfileDirectory } from "../src/core/profiles/directory";

const first = "11".repeat(32);
const second = "22".repeat(32);

function row(key: string, displayName: string): MarmotPublicProfile {
  return {
    key,
    displayName,
    name: "handle",
    picture: undefined,
    banner: undefined,
    about: undefined,
    nip05: undefined,
    lud16: undefined,
    website: undefined,
    bot: false,
  };
}

test("cached projections load as one batch even while a visible profile refresh waits", async () => {
  const pending = Promise.withResolvers<MarmotPublicProfile[]>();
  const reads: string[][] = [];
  const refreshes: string[] = [];
  const directory = createProfileDirectory(
    {
      async read(keys) {
        reads.push(keys);
        return keys.map((key) => row(key, "Offline cache"));
      },
      refresh(keys) {
        refreshes.push(...keys);
        return pending.promise;
      },
    },
    () => true,
    (key) => key === second,
    () => ["wss://relay.example.com/"],
  );
  directory.setActive(true);
  const release = directory.watch(first);
  const duplicate = directory.watch(first);
  const blocked = directory.watch(second);
  await Bun.sleep(0);
  expect(reads).toEqual([[first]]);
  expect(directory.profile(second)).toBeUndefined();
  expect(refreshes).toEqual([first]);
  expect(directory.profile(first)?.name).toBe("Offline cache");
  release();
  duplicate();
  blocked();
  pending.resolve([]);
  directory.setActive(false);
});

test("eligible visible profiles refresh in one bounded batch", async () => {
  const third = "33".repeat(32);
  const requests: string[][] = [];
  const directory = createProfileDirectory(
    {
      read: async (keys) => keys.map((key) => row(key, "Cached")),
      refresh: async (keys) => {
        requests.push(keys);
        return keys.map((key) => row(key, "Refreshed"));
      },
    },
    () => true,
    () => false,
    () => ["wss://relay.example.com/"],
  );
  directory.setActive(true);
  const release = [first, second, third].map((key) => directory.watch(key));
  await Bun.sleep(0);
  expect(requests).toEqual([[third, second, first]]);
  expect(directory.profile(first)?.name).toBe("Refreshed");
  release.forEach((stop) => stop());
  directory.setActive(false);
});

test("a delayed cache read cannot restore a retired account's presentation", async () => {
  const oldRead = Promise.withResolvers<MarmotPublicProfile[]>();
  const reader = { read: () => oldRead.promise, refresh: async () => [] };
  const previous = createProfileDirectory(
    reader,
    () => true,
    () => false,
    () => [],
  );
  previous.setActive(true);
  previous.read([first]);
  await Bun.sleep(0);
  previous.setActive(false);
  const next = createProfileDirectory(
    { ...reader, read: async () => [row(first, "Current account")] },
    () => true,
    () => false,
    () => [],
  );
  next.setActive(true);
  next.read([first]);
  oldRead.resolve([row(first, "Retired account")]);
  await Bun.sleep(0);
  expect(previous.profile(first)).toBeUndefined();
  expect(next.profile(first)?.name).toBe("Current account");
});

test("an acknowledged edit supersedes a previously started profile read", async () => {
  const read = Promise.withResolvers<MarmotPublicProfile[]>();
  let attempts = 0;
  const directory = createProfileDirectory(
    {
      read: () =>
        attempts++ === 0
          ? read.promise
          : Promise.resolve([row(first, "Published")]),
      refresh: async () => [],
    },
    () => true,
    () => false,
    () => [],
  );
  const observed: Array<string | undefined> = [];
  directory.subscribe(first, () =>
    observed.push(directory.profile(first)?.name),
  );
  directory.setActive(true);
  await Bun.sleep(0);
  directory.reload(first);
  read.resolve([row(first, "Stale")]);
  await Bun.sleep(0);
  expect(observed).toEqual(["Published"]);
});

test("blocking a peer suppresses its in-flight profile and preserves other profiles", async () => {
  const pendingRead = Promise.withResolvers<MarmotPublicProfile[]>();
  let blocked = false;
  const directory = createProfileDirectory(
    { read: () => pendingRead.promise, refresh: async () => [] },
    () => true,
    (key) => key === first && blocked,
    () => [],
  );
  directory.setActive(true);
  directory.read([first, second]);
  await Bun.sleep(0);
  blocked = true;
  directory.authorizationChanged();
  pendingRead.resolve([row(first, "Blocked"), row(second, "Visible")]);
  await Bun.sleep(0);
  expect(directory.profile(first)).toBeUndefined();
  expect(directory.profile(second)?.name).toBe("Visible");
});

test("verified Social summaries display immediately without overriding saved or blocked profiles", async () => {
  let blocked = true;
  const directory = createProfileDirectory(
    {
      async read(keys) {
        return keys.map((key) => row(key, "Local profile"));
      },
      async refresh() {
        return [];
      },
    },
    () => true,
    (key) => blocked && key === second,
    () => [],
  );
  const author = {
    key: first,
    displayName: "First render",
    about: "From a signed public post",
  };
  directory.presentVerified([author]);
  expect(directory.profile(first)).toBeUndefined();
  directory.setActive(true);
  directory.presentVerified([author, { key: second, displayName: "Blocked" }]);
  expect(directory.profile(first)?.name).toBe("First render");
  expect(directory.profile(first)?.about).toBe(author.about);
  expect(directory.profile(second)).toBeUndefined();
  directory.read([first]);
  await Bun.sleep(0);
  directory.presentVerified([author]);
  expect(directory.profile(first)?.name).toBe("Local profile");
  blocked = false;
  expect(directory.profile(second)).toBeUndefined();
  directory.setActive(false);
});

test("a slow local read cannot overwrite a refreshed profile or drop an unrelated person", async () => {
  const old = Promise.withResolvers<MarmotPublicProfile[]>();
  let reads = 0;
  const directory = createProfileDirectory(
    {
      read: async () => {
        reads++;
        return old.promise;
      },
      refresh: async () => [row(first, "From current signed event")],
    },
    () => true,
    () => false,
    () => ["wss://relay.example.org/"],
  );
  directory.setActive(true);
  directory.read([second]);
  const release = directory.watch(first);
  await Bun.sleep(0);
  old.resolve([row(first, "Old cache"), row(second, "Other person")]);
  await Bun.sleep(0);
  expect(reads).toBe(1);
  expect(directory.profile(first)?.name).toBe("From current signed event");
  expect(directory.profile(second)?.name).toBe("Other person");
  release();
  directory.setActive(false);
});

test("one MDK lookup refreshes the visible group and respects per-person gating and account retirement", async () => {
  const calls: string[][] = [];
  const keys = Array.from({ length: 20 }, (_, i) =>
    i.toString(16).padStart(64, "0"),
  );
  const response = Promise.withResolvers<MarmotPublicProfile[]>();
  const directory = createProfileDirectory(
    {
      read: async () => [],
      refresh: async (ids) => {
        calls.push(ids);
        return response.promise;
      },
    },
    () => true,
    (key) => key === keys[2],
    () => ["wss://relay.example.org/"],
  );
  directory.setActive(true);
  const stops = keys.map((key) => directory.watch(key, () => key !== keys[1]));
  await Bun.sleep(0);
  expect(calls).toEqual([keys.filter((_, i) => i !== 1 && i !== 2).reverse()]);
  directory.setActive(false);
  response.resolve([row(keys[3], "Late response")]);
  await Bun.sleep(0);
  expect(directory.profile(keys[3])).toBeUndefined();
  stops.forEach((stop) => stop());
});
