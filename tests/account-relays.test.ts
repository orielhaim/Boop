import { expect, test } from "bun:test";
import { createAccountRelays } from "../src/core/nostr/account-relays";
import {
  initialAccountRelays,
  readDiscovery,
  readFeatureRelays,
  relayPurposes,
  relayRoutes,
  type FeatureRelay,
} from "../src/core/nostr/config";
import { socialRelayConfiguration } from "../src/core/social/runtime";
import type { MarmotRelayLists } from "../src/core/marmot/native";

const old = "wss://old.example.com/";
const next = "wss://new.example.com/";
const other = "wss://another.example.com/";
const indexer = "wss://discovery.example.com/";

function fixture(saved?: string, discovery: readonly string[] = [indexer]) {
  let lists: MarmotRelayLists = {
    general: [old],
    write: [old],
    inbox: [old],
    bootstrap: [old],
    allowed: [old, next, other],
    retiredHosts: [],
  };
  let generation = 0;
  const repairs: string[] = [];
  const checked: string[][] = [];
  const publications: { list: "general" | "inbox"; urls: string[] }[] = [];
  let hold: Promise<void> | undefined;
  let publishError = false;
  let initialReadFailure = false;
  let probe: Promise<boolean> = Promise.resolve(true);
  const policies = new Map<string, "allowed" | "retired" | "unsafe">();
  const probeStarted = Promise.withResolvers<void>();
  let releases = 0;
  const configurations: {
    inbox: readonly string[];
    allowed: boolean;
    identity?: { general: readonly string[]; discovery: readonly string[] };
  }[] = [];
  let persisted = saved;
  const relays = createAccountRelays({
    owner: "fixture",
    source: {
      async read() {
        if (initialReadFailure) {
          initialReadFailure = false;
          throw Error("temporary relay storage failure");
        }
        return lists;
      },
      async refresh() {},
      async applyRepair(_account, id) {
        repairs.push(id);
        lists = { ...lists, inbox: [next] };
        return {
          inboxPublished: true,
          nip65Published: false,
          inboxError: null,
          nip65Error: "publish",
          health: {
            inboxList: "published",
            rows: [],
            warnings: [],
            highestSeverity: null,
            fallsBackToDefaults: false,
            activeHighestSeverity: null,
          },
        };
      },
      async classify(_, urls) {
        return urls.map(
          (url) => policies.get(url.replace(/\/$/, "")) ?? "allowed",
        );
      },
      async set(_, list, urls) {
        publications.push({ list, urls: [...urls] });
        await hold;
        if (publishError) throw new Error("NoAcknowledgements");
        lists = { ...lists, [list]: [...urls] };
      },
    },
    initial: {
      discovery,
      incomingCalls: true,
      relays: readFeatureRelays(saved ?? null),
    },
    save({ relays }) {
      if (relays) persisted = JSON.stringify(relays);
    },
    async prepareInbox(additions, previous) {
      checked.push([...additions], [...previous]);
      probeStarted.resolve();
      return (await probe)
        ? () => {
            releases++;
          }
        : null;
    },
    eligibility: () => generation,
    configure(routes, allowed, _retiredHosts, identity) {
      configurations.push({ inbox: routes.inbox, allowed, identity });
    },
  });
  return {
    relays,
    publications,
    repairs,
    checked,
    persisted: () => persisted,
    configurations,
    failNextRead: () => {
      initialReadFailure = true;
    },
    probeStarted: probeStarted.promise,
    replaceObserved: (observed: MarmotRelayLists) => {
      lists = observed;
    },
    classifyAs: (url: string, policy: "allowed" | "retired" | "unsafe") => {
      policies.set(url.replace(/\/$/, ""), policy);
    },
    holdPublication: (waiting: Promise<void>) => {
      hold = waiting;
    },
    failPublication: (fail: boolean) => {
      publishError = fail;
    },
    holdProbe: (waiting: Promise<boolean>) => {
      probe = waiting;
    },
    suspend: () => {
      generation++;
    },
    released: () => releases,
  };
}

test("one default relay serves setup, chats, calls, Social and discovery", async () => {
  const url = "wss://boopy.orielhaim.com/";
  const defaults = {
    general: [url],
    write: [url],
    inbox: [url],
    discovery: [url],
  };
  expect(initialAccountRelays).toEqual(defaults);
  expect(readDiscovery("invalid")).toEqual([url]);
  expect(relayRoutes(initialAccountRelays)).toEqual([url]);

  const { relays, configurations, replaceObserved } = fixture(
    undefined,
    readDiscovery(null),
  );
  replaceObserved({
    general: [url],
    write: [url],
    inbox: [url],
    bootstrap: [url],
    allowed: [url],
    retiredHosts: [],
  });
  await relays.refresh();
  for (const purpose of relayPurposes)
    expect(relays.configuration(purpose)).toEqual(defaults);
  expect(configurations.at(-1)?.identity).toEqual(defaults);
  expect(socialRelayConfiguration(relays.snapshot().eligible)).toEqual([
    { url, read: true, write: true, discovery: true },
  ]);
});

test("discovery does not displace the default read and write routes before a list is published", async () => {
  const { relays, replaceObserved } = fixture(undefined, readDiscovery(null));
  replaceObserved({
    general: [],
    write: [],
    inbox: [],
    bootstrap: [],
    allowed: [],
    retiredHosts: [],
  });
  await relays.refresh();
  for (const purpose of relayPurposes)
    expect(relays.configuration(purpose)).toEqual({
      ...initialAccountRelays,
      inbox: [],
    });
});

test("restoring recommended assignments replaces local choices and leaves published lists alone", async () => {
  const { relays, publications, persisted } = fixture();
  await relays.refresh();
  expect(relays.configuration("chats").general).toEqual([old]);
  await relays.edit({ list: "restoreFeatureRelays" });
  const reopened = fixture(persisted());
  await reopened.relays.refresh();
  for (const account of [relays, reopened.relays]) {
    expect(account.snapshot().lists?.inbox).toEqual([old]);
    for (const purpose of relayPurposes)
      expect(account.configuration(purpose)).toEqual({
        ...initialAccountRelays,
        inbox: [],
      });
  }
  expect(publications).toEqual([]);
});

test("a failed startup read recovers while the app remains foregrounded", async () => {
  const { relays, failNextRead } = fixture();
  const recovered = Promise.withResolvers<void>();
  const unsubscribe = relays.subscribe((state) => {
    if (state.lists) recovered.resolve();
  });
  try {
    failNextRead();
    await expect(relays.refresh()).rejects.toThrow(
      "temporary relay storage failure",
    );
    expect(relays.snapshot().startupFailed).toBe(true);
    await recovered.promise;
    expect(relays.snapshot().startupFailed).toBe(false);
    expect(relays.snapshot().lists?.inbox).toEqual([old]);
  } finally {
    unsubscribe();
  }
});

test("refresh consumes imported and changed declarations without publishing either", async () => {
  const { relays, publications, replaceObserved } = fixture();
  await relays.refresh(true);
  const account = relays.snapshot().lists;
  expect(account?.inbox).toEqual([old]);
  if (!account) throw new Error("Expected MDK state");
  replaceObserved({ ...account, inbox: [next] });
  await relays.refresh(true);
  expect(relays.snapshot().lists?.inbox).toEqual([next]);
  expect(relays.configuration("calls").inbox).toEqual([]);
  expect(relays.configuration("calls").discovery).toEqual([indexer]);
  expect(relays.configuration("chats").general).toEqual([old]);
  expect(publications).toEqual([]);
});

test("concurrent edits read MDK again after the preceding edit commits", async () => {
  const { relays, publications, holdPublication } = fixture();
  const release = Promise.withResolvers<void>();
  holdPublication(release.promise);
  const addOne = relays.edit({ list: "general", url: next, enabled: true });
  const addTwo = relays.edit({ list: "general", url: other, enabled: true });
  release.resolve();
  await Promise.all([addOne, addTwo]);
  expect(publications).toEqual([
    { list: "general", urls: [old, next] },
    { list: "general", urls: [old, next, other] },
  ]);
});

test("editing a general list preserves the exact URLs MDK uses to match NIP-65 roles", async () => {
  const { relays, publications, replaceObserved } = fixture();
  await relays.refresh();
  const lists = relays.snapshot().lists;
  if (!lists) throw new Error("Expected MDK state");
  const readOnly = "wss://readonly.example.com";
  replaceObserved({
    ...lists,
    general: [readOnly, old],
    allowed: [readOnly, old, next],
  });
  await relays.edit({ list: "general", url: next, enabled: true });
  expect(publications[0]).toEqual({
    list: "general",
    urls: [readOnly, old, next],
  });
});

test("removing an imported unsafe relay prunes other unsafe entries and preserves allowed roles", async () => {
  const { relays, publications, replaceObserved, classifyAs } = fixture();
  const retired = "wss://retired.example.com";
  const unsafe = "wss://unsafe.example.com";
  const readonly = "wss://readonly.example.com";
  await relays.refresh();
  const current = relays.snapshot().lists;
  if (!current) throw new Error("Expected MDK state");
  classifyAs(retired, "retired");
  classifyAs(unsafe, "unsafe");
  replaceObserved({
    ...current,
    general: [readonly, retired, old, unsafe],
    write: [old],
    allowed: [readonly, old, next, other],
  });

  await relays.edit({ list: "general", url: unsafe, enabled: false });

  expect(publications).toEqual([{ list: "general", urls: [readonly, old] }]);
  expect(relays.snapshot().lists?.general).toEqual([readonly, old]);
});

test("removing an imported relay works when the inbox also contains retired and unsafe relays", async () => {
  const { relays, publications, replaceObserved, classifyAs } = fixture();
  const retired = "wss://retired.example.com";
  const unsafe = "wss://unsafe.example.com";
  await relays.refresh();
  const current = relays.snapshot().lists;
  if (!current) throw new Error("Expected MDK state");
  classifyAs(retired, "retired");
  classifyAs(unsafe, "unsafe");
  replaceObserved({
    ...current,
    inbox: [old, retired, unsafe],
    allowed: [old, next, other],
  });

  await relays.edit({ list: "inbox", url: retired, enabled: false });

  expect(publications).toEqual([{ list: "inbox", urls: [old] }]);
  expect(relays.snapshot().lists?.inbox).toEqual([old]);
});

test("a newly added unsafe relay fails without committing any changes", async () => {
  const { relays, publications, classifyAs } = fixture();
  const unsafe = "wss://unsafe.example.com";
  classifyAs(unsafe, "unsafe");
  await expect(
    relays.edit({ list: "general", url: unsafe, enabled: true }),
  ).rejects.toThrow("RelayPolicy");
  expect(publications).toEqual([]);
  expect(relays.snapshot().lists?.general).toEqual([old]);
});

test("an unverified inbox or failed MDK publication leaves the old routes intact", async () => {
  const {
    relays,
    publications,
    holdProbe,
    failPublication,
    configurations,
    released,
  } = fixture();
  holdProbe(Promise.resolve(false));
  const add = () => relays.edit({ list: "inbox", url: next, enabled: true });
  await expect(add()).rejects.toThrow("InboxVerification");
  expect(publications).toEqual([]);
  holdProbe(Promise.resolve(true));
  failPublication(true);
  await expect(add()).rejects.toThrow("NoAcknowledgements");
  expect(configurations.at(-1)?.inbox).toEqual([old]);
  expect(released()).toBe(1);
  failPublication(false);
  await relays.edit({
    list: "featureRelay",
    relay: {
      url: next,
      enabled: true,
      inbox: true,
      purposes: ["calls"],
      read: true,
      write: false,
      discovery: false,
    },
  });
  await add();
  expect(configurations.at(-1)?.inbox).toEqual([old, next]);
  expect(released()).toBe(2);
});

test("local relay purposes and roles survive reopening without publishing declarations", async () => {
  const { relays, persisted, publications } = fixture();
  const social: FeatureRelay = {
    url: next,
    enabled: true,
    inbox: true,
    purposes: ["social"],
    read: true,
    write: false,
    discovery: true,
  };
  await relays.edit({ list: "featureRelay", relay: social });
  await relays.edit({
    list: "featureRelay",
    relay: {
      url: old,
      enabled: true,
      inbox: true,
      purposes: ["calls", "chats"],
      read: true,
      write: true,
      discovery: false,
    },
  });
  expect(relays.configuration("social")).toEqual({
    general: [next],
    write: [],
    inbox: [],
    discovery: [indexer, next],
  });
  expect(relays.configuration("calls").general).toEqual([old]);
  expect(relays.configuration("chats").write).toEqual([old]);
  expect(publications).toEqual([]);
  const restored = fixture(persisted());
  await restored.relays.refresh();
  expect(restored.relays.configuration("social")).toEqual(
    relays.configuration("social"),
  );
  expect(restored.relays.configuration("calls")).toEqual(
    relays.configuration("calls"),
  );
  expect(restored.publications).toEqual([]);
});

test("legacy relay entries migrate enabled and disabling preserves assignments across restart", async () => {
  const legacy = JSON.stringify([
    {
      url: next,
      purposes: ["chats", "calls", "social"],
      read: true,
      write: true,
      discovery: true,
    },
  ]);
  expect(readFeatureRelays(legacy)?.[0]?.enabled).toBe(true);

  const { relays, persisted, configurations } = fixture(legacy);
  await relays.refresh();
  const assigned = relays.snapshot().relays?.[0];
  if (!assigned) throw new Error("Expected migrated relay");
  await relays.edit({
    list: "featureRelay",
    relay: { ...assigned, enabled: false },
  });

  expect(relays.snapshot().relays?.[0]).toEqual({
    ...assigned,
    enabled: false,
  });
  expect(relays.configuration("chats").general).not.toContain(next);
  expect(relays.configuration("chats").write).not.toContain(next);
  expect(relays.configuration("calls").general).not.toContain(next);
  expect(relays.configuration("social").general).not.toContain(next);
  expect(
    socialRelayConfiguration(relays.snapshot().eligible),
  ).not.toContainEqual(expect.objectContaining({ url: next }));
  expect(configurations.at(-1)?.identity?.discovery).not.toContain(next);
  expect(configurations.at(-1)?.identity?.general).not.toContain(next);

  const restored = fixture(persisted());
  await restored.relays.refresh();
  expect(restored.relays.snapshot().relays?.[0]?.enabled).toBe(false);
  expect(restored.relays.configuration("calls").general).not.toContain(next);
  expect(restored.relays.configuration("social").discovery).not.toContain(next);
});

test("removing a feature relay never gets undone by a declaration refresh or restart", async () => {
  const { relays, persisted, publications } = fixture();
  await relays.refresh();
  await relays.edit({ list: "removeFeatureRelay", url: old });
  await relays.refresh(true);
  expect(relays.configuration("calls").inbox).toEqual([]);
  expect(relays.snapshot().lists?.inbox).toEqual([old]);
  const restored = fixture(persisted());
  await restored.relays.refresh(true);
  expect(restored.relays.configuration("chats").general).toEqual([]);
  expect(restored.relays.configuration("social").write).toEqual([]);
  expect(publications).toEqual([]);
});

test("the local call inbox permission preserves the public declaration and reads", async () => {
  const { relays, publications, configurations, persisted } = fixture();
  await relays.refresh();
  const current = relays.snapshot().relays?.find(({ url }) => url === old);
  if (!current) throw new Error("Expected the migrated inbox relay");
  await relays.edit({
    list: "featureRelay",
    relay: { ...current, inbox: false },
  });
  expect(relays.configuration("calls").general).toEqual([old]);
  expect(configurations.at(-1)?.inbox).toEqual([]);
  expect(relays.snapshot().lists?.inbox).toEqual([old]);
  expect(
    readFeatureRelays(persisted() ?? null)?.find(({ url }) => url === old)
      ?.inbox,
  ).toBe(false);
  expect(publications).toEqual([]);
});

test("a pending inbox probe cannot publish into a new transport session", async () => {
  const { relays, publications, holdProbe, probeStarted, suspend, released } =
    fixture();
  const release = Promise.withResolvers<boolean>();
  holdProbe(release.promise);
  const saving = relays.edit({ list: "inbox", url: next, enabled: true });
  await probeStarted;
  suspend();
  release.resolve(true);
  await expect(saving).rejects.toThrow("AccountClosed");
  expect(publications).toEqual([]);
  expect(released()).toBe(1);
});

const repair = {
  scope: "all" as const,
  mode: "applicable" as const,
  proposalId: "d".repeat(64),
  inboxChanges: [],
  nip65Changes: [],
  adding: [{ url: next, roles: ["inbox" as const] }],
  removing: [{ url: old, roles: ["inbox" as const] }],
  retaining: [],
};

test("an explicit MDK repair probes the new inbox and keeps partial results and local permissions", async () => {
  const f = fixture();
  await f.relays.refresh();
  const local = f.persisted();
  const outcome = await f.relays.repair(repair);
  expect(f.checked).toEqual([
    ["wss://new.example.com/"],
    ["wss://old.example.com/"],
  ]);
  expect(f.repairs).toEqual([repair.proposalId]);
  expect(f.released()).toBe(1);
  expect(outcome.nip65Error).toBe("publish");
  expect(f.relays.snapshot().lists?.inbox).toEqual([next]);
  expect(f.persisted()).toBe(local);
  expect(f.relays.configuration("chats").inbox).not.toContain(next);
});

test("a disabled inbox, failed probe or retired account cannot apply a repair", async () => {
  const blocked = fixture(
    JSON.stringify([
      {
        url: next,
        enabled: false,
        read: true,
        write: true,
        inbox: true,
        discovery: false,
        purposes: ["chats"],
      },
    ]),
  );
  await expect(blocked.relays.repair(repair)).rejects.toThrow("RelayPolicy");
  expect(blocked.checked).toHaveLength(0);
  const refused = fixture();
  refused.holdProbe(Promise.resolve(false));
  await expect(refused.relays.repair(repair)).rejects.toThrow(
    "InboxVerification",
  );
  expect(refused.repairs).toHaveLength(0);
  const f = fixture();
  const stop = Promise.withResolvers<boolean>();
  f.holdProbe(stop.promise);
  const attempt = f.relays.repair(repair);
  await f.probeStarted;
  f.suspend();
  stop.resolve(true);
  await expect(attempt).rejects.toThrow("AccountClosed");
  expect(f.repairs).toHaveLength(0);
  expect(f.released()).toBe(1);
});

test("a projection read failure after publication cannot conceal a partial relay repair", async () => {
  const f = fixture();
  const ready = Promise.withResolvers<boolean>();
  f.holdProbe(ready.promise);
  const pending = f.relays.repair(repair);
  await f.probeStarted;
  f.failNextRead();
  ready.resolve(true);
  expect(await pending).toMatchObject({
    inboxPublished: true,
    nip65Error: "publish",
  });
  await f.relays.refresh();
  expect(f.relays.snapshot().lists?.inbox).toEqual([next]);
  expect(f.repairs).toEqual([repair.proposalId]);
  expect(f.released()).toBe(1);
});
