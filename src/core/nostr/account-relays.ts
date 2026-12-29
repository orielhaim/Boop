import type { MarmotRelayRepairProposal } from "../marmot/relay-contract";
import { createStore } from "zustand/vanilla";
import type {
  MarmotRelayLists,
  MarmotRelayLiveness,
  marmotRelays,
} from "../marmot/native";
import { createRecovery } from "../marmot/recovery";
import {
  featureRelayConfiguration,
  featureRelaySchema,
  initialAccountRelays,
  relayPurposes,
  type FeatureRelay,
  type RelayPurpose,
  type RelayConfiguration,
  sameRelays,
} from "./config";
import { relayUrl, secureRelays } from "./relays";

type AccountList = "general" | "inbox";
type Preferences = {
  discovery: readonly string[];
  incomingCalls: boolean;
  relays?: FeatureRelay[];
};
export type RelayEdit =
  | { list: AccountList; url: string; enabled: boolean }
  | { list: "incomingCalls"; enabled: boolean }
  | { list: "featureRelay"; relay: FeatureRelay; replace?: string }
  | { list: "removeFeatureRelay"; url: string }
  | { list: "restoreFeatureRelays" };

const normalize = (url: string) => relayUrl.safeParse(url).data ?? url;

export function createAccountRelays({
  owner,
  source,
  initial,
  save,
  eligibility,
  configure,
  prepareInbox,
}: {
  owner: string;
  source: Pick<
    typeof marmotRelays,
    "read" | "classify" | "refresh" | "set" | "applyRepair"
  >;
  initial: Preferences;
  save: (preferences: Partial<Preferences>) => void;
  eligibility: () => number | null;
  configure: (
    routes: RelayConfiguration,
    incomingCalls: boolean,
    retiredHosts: readonly string[],
    identity: RelayConfiguration,
    handoffAllowed: readonly string[],
    disabledUrls?: readonly string[],
  ) => void;
  prepareInbox: (
    additions: readonly string[],
    previous: readonly string[],
    active: () => boolean,
  ) => Promise<(() => void) | null>;
}) {
  const store = createStore<
    Preferences & {
      lists?: MarmotRelayLists;
      startupFailed: boolean;
      liveness: MarmotRelayLiveness[];
      eligible: FeatureRelay[];
    }
  >(() => ({
    ...initial,
    startupFailed: false,
    liveness: [],
    eligible: [],
  }));
  let pending = Promise.resolve();
  const startupRecovery = createRecovery(() => {
    if (eligibility() !== null && !store.getState().lists)
      void refresh().catch(() => undefined);
  });

  function enqueue<T>(work: (active: () => boolean) => Promise<T>) {
    const epoch = eligibility();
    const active = () => epoch !== null && eligibility() === epoch;
    const result = pending.then(() => work(active));
    pending = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  }

  function check(active: () => boolean) {
    if (!active()) throw new Error("AccountClosed");
  }

  function routes(lists: MarmotRelayLists) {
    const allowed = new Set(secureRelays(lists.allowed));
    const filter = (urls: string[]) =>
      secureRelays(urls).filter((url) => allowed.has(url));
    return {
      general: filter(lists.general),
      write: filter(lists.write),
      inbox: filter(lists.inbox),
    };
  }

  function configuration(purpose: RelayPurpose) {
    const { eligible, lists } = store.getState();
    return featureRelayConfiguration(
      eligible,
      purpose,
      lists ? routes(lists).inbox : [],
    );
  }

  function apply(change: Partial<ReturnType<typeof store.getState>>) {
    const { lists, eligible, incomingCalls, relays } = {
      ...store.getState(),
      ...change,
    };
    if (lists) {
      const calls = featureRelayConfiguration(
        eligible,
        "calls",
        routes(lists).inbox,
      );
      configure(
        calls,
        incomingCalls,
        lists.retiredHosts,
        identityRoutes(lists, eligible, relays ?? []),
        eligible
          .filter(
            (relay) =>
              relay.enabled &&
              relay.read &&
              relay.inbox &&
              relay.purposes.includes("calls"),
          )
          .map(({ url }) => url),
        (relays ?? []).filter((relay) => !relay.enabled).map(({ url }) => url),
      );
    }
    store.setState(change);
  }

  function identityRoutes(
    lists: MarmotRelayLists,
    eligible: FeatureRelay[],
    configured: readonly FeatureRelay[] = store.getState().relays ?? [],
  ) {
    const disabled = new Set(
      configured
        .filter((relay) => !relay.enabled)
        .map(({ url }) => normalize(url)),
    );
    const declared = routes(lists);
    const enabledRoutes = {
      general: declared.general.filter((url) => !disabled.has(normalize(url))),
      write: declared.write.filter((url) => !disabled.has(normalize(url))),
      inbox: declared.inbox.filter((url) => !disabled.has(normalize(url))),
    };
    return {
      ...enabledRoutes,
      discovery: eligible
        .filter(
          (relay) =>
            relay.enabled &&
            !disabled.has(normalize(relay.url)) &&
            relay.discovery &&
            (relay.purposes.includes("chats") ||
              relay.purposes.includes("calls")),
        )
        .map(({ url }) => url),
    };
  }

  function assignments({
    general,
    write,
    inbox,
    discovery,
  }: RelayConfiguration) {
    // Discovery can share an endpoint with the chat fallback. Only an
    // account declaration can restrict that endpoint to a narrower role.
    const chatDefaults = general.some((url) => write.includes(url))
      ? []
      : initialAccountRelays.general.filter(
          (url) =>
            !general.includes(url) &&
            !write.includes(url) &&
            !inbox.includes(url),
        );
    return secureRelays([
      ...general,
      ...write,
      ...inbox,
      ...discovery,
      ...chatDefaults,
    ])
      .slice(0, 64)
      .map((url): FeatureRelay => ({
        url,
        enabled: true,
        inbox: true,
        purposes:
          general.includes(url) ||
          write.includes(url) ||
          discovery.includes(url)
            ? [...relayPurposes]
            : inbox.includes(url)
              ? ["chats", "calls"]
              : ["chats"],
        read:
          general.includes(url) ||
          inbox.includes(url) ||
          chatDefaults.includes(url),
        write: write.includes(url) || chatDefaults.includes(url),
        discovery: discovery.includes(url),
      }));
  }

  async function admit(relays: FeatureRelay[], active: () => boolean) {
    const policies = relays.length
      ? await source.classify(
          owner,
          relays.map(({ url }) => url),
        )
      : [];
    check(active);
    if (policies.length !== relays.length) throw new Error("RelayPolicy");
    const selected = relays.filter((_, index) => policies[index] === "allowed");
    const previous = store.getState().eligible;
    return selected.length === previous.length &&
      selected.every((relay, index) => relay === previous[index])
      ? previous
      : selected;
  }

  async function checkAddress(url: string) {
    const epoch = eligibility();
    if (epoch === null) throw new Error("AccountClosed");
    const parsed = relayUrl.safeParse(url);
    if (!parsed.success) return false;
    const policies = await source.classify(owner, [parsed.data]);
    if (eligibility() !== epoch) throw new Error("AccountClosed");
    return policies.length === 1 && policies[0] === "allowed";
  }

  async function read(active: () => boolean) {
    check(active);
    const lists = await source.read(owner);
    check(active);
    const preferences = store.getState();
    const relays =
      preferences.relays ??
      assignments({ ...routes(lists), discovery: preferences.discovery });
    const eligible = await admit(relays, active);
    if (preferences.relays === undefined) save({ relays });
    startupRecovery.reset();
    apply({ lists, relays, eligible, startupFailed: false });
    return lists;
  }

  function saveLocal(change: Partial<Preferences>) {
    save(change);
    apply(change);
  }

  async function replace(
    list: AccountList,
    urls: string[],
    current: MarmotRelayLists,
    active: () => boolean,
  ) {
    const before = current[list].map(normalize);
    if (sameRelays(before, urls.map(normalize))) return;
    if (list === "inbox" && !urls.length)
      return saveLocal({ incomingCalls: false });
    const policies = urls.length ? await source.classify(owner, urls) : [];
    check(active);
    if (policies.length !== urls.length) throw new Error("RelayPolicy");
    const safeUrls = urls.filter((url, index) => {
      if (policies[index] === "allowed" && relayUrl.safeParse(url).success)
        return true;
      // Imported lists can contain endpoints that have since been retired or
      // blocked. Clean those entries during edits and reject new unsafe URLs.
      if (!before.includes(normalize(url))) throw new Error("RelayPolicy");
      return false;
    });
    const safeNormalized = safeUrls.map(normalize);
    if (list === "general" && !safeUrls.length)
      throw new Error("RelayRequired");
    if (list === "inbox" && safeUrls.length > 3) throw new Error("InboxLimit");
    if (list === "inbox" && !safeUrls.length)
      return saveLocal({ incomingCalls: false });
    const release =
      list === "inbox"
        ? await prepareInbox(
            safeUrls.filter((url) => !before.includes(normalize(url))),
            routes(current).inbox.filter(
              (url) => !safeNormalized.includes(normalize(url)),
            ),
            active,
          )
        : undefined;
    try {
      check(active);
      if (release === null) throw new Error("InboxVerification");
      const outbox =
        list === "general"
          ? safeUrls.filter(
              (url) =>
                !before.includes(normalize(url)) ||
                current.write.map(normalize).includes(normalize(url)),
            )
          : [];
      const disabled = new Set(
        (store.getState().relays ?? [])
          .filter((relay) => !relay.enabled)
          .map(({ url }) => url),
      );
      const bootstrap = secureRelays([
        ...outbox,
        ...initialAccountRelays.general,
      ]).filter((url) => !disabled.has(url));
      await source.set(owner, list, safeUrls, bootstrap);
      await read(active);
    } finally {
      release?.();
    }
  }

  function refresh(network = false) {
    return enqueue(async (active) => {
      try {
        const lists = await read(active);
        if (!network) return;
        const state = store.getState();
        const identity = identityRoutes(lists, state.eligible);
        const disabled = new Set(
          (state.relays ?? [])
            .filter((relay) => !relay.enabled)
            .map(({ url }) => url),
        );
        const relays = secureRelays([
          ...identity.discovery,
          ...identity.general,
          ...lists.bootstrap,
        ])
          .filter((url) => !disabled.has(url))
          .slice(0, 12);
        if (relays.length) await source.refresh(owner, relays);
        await read(active);
      } catch (error) {
        if (active() && !store.getState().lists) {
          store.setState({ startupFailed: true });
          startupRecovery.schedule();
        }
        throw error;
      }
    });
  }

  return {
    snapshot: store.getState,
    subscribe: store.subscribe,
    configuration,
    checkAddress,
    setLiveness: (liveness: MarmotRelayLiveness[]) =>
      store.setState({ liveness }),
    refresh,
    // Reuse the same per-account serialization, admission and old-inbox
    // handoff as manual publication. Only MDK can apply the signed plan.
    repair: (proposal: MarmotRelayRepairProposal) =>
      enqueue(async (active) => {
        check(active);
        if (proposal.mode !== "applicable") throw new Error("RelayPolicy");
        const current = await read(active);
        const configured = new Map(
          store.getState().relays?.map((r) => [normalize(r.url), r]),
        );
        const additions = proposal.adding
          .filter((entry) => entry.roles.includes("inbox"))
          .map(({ url }) => normalize(url));
        for (const { url, roles } of proposal.adding) {
          const local = configured.get(normalize(url));
          if (
            local &&
            (!local.enabled ||
              (roles.includes("inbox") &&
                (!local.read || !local.purposes.includes("chats"))))
          )
            throw new Error("RelayPolicy");
          if (!(await checkAddress(url))) throw new Error("RelayPolicy");
          check(active);
        }
        const removed = new Set(
          proposal.removing
            .filter((entry) => entry.roles.includes("inbox"))
            .map(({ url }) => normalize(url)),
        );
        const previous = routes(current).inbox.filter((url) =>
          removed.has(normalize(url)),
        );
        const release =
          additions.length || previous.length
            ? await prepareInbox(additions, previous, active)
            : undefined;
        try {
          check(active);
          if (release === null) throw new Error("InboxVerification");
          const outcome = await source.applyRepair(owner, proposal.proposalId);
          // Even a partial repair commits the acknowledged list. Refresh
          // routing without granting any new local read or call permission.
          try {
            await read(active);
          } catch {
            // A local cache read cannot undo a publication. Preserve its result
            // and schedule a fresh projection on the same serialized queue.
            check(active);
            void refresh().catch(() => undefined);
          }
          return outcome;
        } finally {
          release?.();
        }
      }),
    edit: (edit: RelayEdit) =>
      enqueue(async (active) => {
        check(active);
        if (edit.list === "incomingCalls")
          return saveLocal({ incomingCalls: edit.enabled });

        const current = await read(active);
        if (
          edit.list === "featureRelay" ||
          edit.list === "removeFeatureRelay" ||
          edit.list === "restoreFeatureRelays"
        ) {
          const before = store.getState().relays ?? [];
          let relays: FeatureRelay[];
          if (edit.list === "restoreFeatureRelays") {
            relays = assignments(initialAccountRelays);
          } else if (edit.list === "removeFeatureRelay") {
            relays = before.filter(({ url }) => url !== normalize(edit.url));
          } else {
            const relay = featureRelaySchema.parse(edit.relay);
            relay.purposes = [...new Set(relay.purposes)];
            const previous = edit.replace ? normalize(edit.replace) : relay.url;
            if (
              previous !== relay.url &&
              before.some(({ url }) => url === relay.url)
            )
              throw new Error("RelayDuplicate");
            relays = before.some(({ url }) => url === previous)
              ? before.map((item) => (item.url === previous ? relay : item))
              : [...before, relay];
            if (relays.length > 64) throw new Error("RelayLimit");
          }
          const eligible = await admit(relays, active);
          if (
            edit.list === "featureRelay" &&
            (edit.relay.enabled ||
              !before.some(({ url }) => url === normalize(edit.relay.url))) &&
            !eligible.some(({ url }) => url === normalize(edit.relay.url))
          )
            throw new Error("RelayPolicy");
          save({ relays });
          apply({ relays, eligible });
          return;
        }
        const roles = current[edit.list];
        const url = normalize(edit.url);
        const urls = roles.filter((item) => normalize(item) !== url);
        if (edit.enabled) urls.push(url);
        await replace(edit.list, urls, current, active);
        if (
          edit.list === "inbox" &&
          edit.enabled &&
          !store.getState().incomingCalls
        )
          saveLocal({ incomingCalls: true });
      }),
  };
}
