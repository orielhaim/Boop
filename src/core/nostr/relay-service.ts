import type { NDKRelay, NDKSigner } from "@nostr-dev-kit/ndk";
import {
  type CallHandoff,
  type RelayConfiguration,
  relayRoutes,
  sameRelays,
} from "./config";
import { createNostrRelays } from "./relays-transport";

const handoffMs = 3 * 24 * 60 * 60 * 1000;

function sameConfiguration(
  left: RelayConfiguration,
  right: RelayConfiguration,
) {
  return (
    sameRelays(left.inbox, right.inbox) &&
    sameRelays(left.general, right.general) &&
    sameRelays(left.write, right.write) &&
    sameRelays(left.discovery, right.discovery)
  );
}

export function createRelayService(
  signer: NDKSigner,
  initialHandoff: CallHandoff = [],
  saveHandoff: (rows: CallHandoff) => void = () => undefined,
) {
  const transport = createNostrRelays(signer);
  const listeners = new Set<() => void>();
  const connections = new Map<string, { relay: NDKRelay; close(): void }>();
  const handoff = new Map(initialHandoff);
  let handoffAllowed: readonly string[] | undefined;
  let retiredHosts: readonly string[] | undefined;
  let disabledUrls: readonly string[] = [];
  let configuration: RelayConfiguration = {
    general: [],
    write: [],
    inbox: [],
    discovery: [],
  };
  let identity = configuration;
  let callsEnabled = true;
  let enabled = false;
  const prepared = new Set<string>();
  let receiveCalls = true;
  let generation = 0;
  let routingRevision = 0;
  let handoffTimer: ReturnType<typeof setTimeout> | undefined;
  let snapshot: Readonly<
    Record<string, "connected" | "connecting" | "offline">
  > = {};

  function publish() {
    snapshot = Object.fromEntries(
      [...connections].map(([url, { relay }]) => [
        url,
        transport.status(relay),
      ]),
    );
    for (const listener of listeners) listener();
  }

  function reconcile() {
    clearTimeout(handoffTimer);
    if (!enabled || !retiredHosts) return;
    const now = Date.now();
    let pruned = false;
    for (const [url, expiry] of handoff) {
      if (
        expiry <= now ||
        !transport.permitted(url) ||
        handoffAllowed?.includes(url) === false
      )
        pruned = handoff.delete(url) || pruned;
    }
    if (pruned) saveHandoff([...handoff]);
    const inbox = new Set([
      ...prepared,
      ...(callsEnabled && receiveCalls
        ? [...configuration.inbox, ...handoff.keys()]
        : []),
    ]);
    const wanted = new Set(
      [
        ...relayRoutes(identity),
        ...identity.write,
        ...(callsEnabled ? relayRoutes(configuration) : []),
        ...(callsEnabled ? configuration.write : []),
        ...inbox,
      ].filter(transport.permitted),
    );
    for (const [url, connection] of connections) {
      if (wanted.has(url)) continue;
      connections.delete(url);
      connection.close();
    }
    for (const url of wanted) {
      const relay = transport.addConfigured(url, inbox.has(url));
      if (connections.has(url)) continue;
      for (const event of [
        "connect",
        "disconnect",
        "delayed-connect",
        "auth",
        "authed",
      ] as const)
        relay.on(event, publish);
      connections.set(url, {
        relay,
        close() {
          for (const event of [
            "connect",
            "disconnect",
            "delayed-connect",
            "auth",
            "authed",
          ] as const)
            relay.off(event, publish);
          transport.unconfigure(relay);
        },
      });
      transport.connectConfigured(relay);
    }
    const expiry = Math.min(...handoff.values());
    if (Number.isFinite(expiry))
      handoffTimer = setTimeout(reconcile, expiry - now);
    publish();
  }

  function rememberHandoff(previous: readonly string[]) {
    const until = Date.now() + handoffMs;
    for (const url of previous)
      if (transport.permitted(url)) handoff.set(url, until);
    while (handoff.size > 12) {
      const oldest = handoff.keys().next();
      if (oldest.done) break;
      handoff.delete(oldest.value);
    }
    if (previous.length) saveHandoff([...handoff]);
  }

  const connectedRelays = () =>
    [...connections.values()]
      .map(({ relay }) => relay)
      .filter(transport.connected);

  return {
    transport,
    async prepareInbox(
      urls: readonly string[],
      previous: readonly string[],
      active: () => boolean,
    ) {
      for (const url of urls) prepared.add(url);
      reconcile();
      function release() {
        for (const url of urls) prepared.delete(url);
        reconcile();
      }
      try {
        const checks = await Promise.all(
          urls.map((url) => transport.verifyInboxUrl(url, active)),
        );
        if (active() && checks.every(Boolean)) {
          rememberHandoff(previous);
          return release;
        }
        release();
        return null;
      } catch (error) {
        release();
        throw error;
      }
    },
    configure(
      next: RelayConfiguration,
      allowCalls: boolean,
      blockedHosts: readonly string[],
      identityRoutes = next,
      allowedHandoff?: readonly string[],
      disabled: readonly string[] = [],
    ) {
      const samePolicy = retiredHosts && sameRelays(retiredHosts, blockedHosts);
      const sameHandoff =
        handoffAllowed && allowedHandoff
          ? sameRelays(handoffAllowed, allowedHandoff)
          : handoffAllowed === allowedHandoff;
      retiredHosts = blockedHosts;
      handoffAllowed = allowedHandoff;
      transport.setRetiredHosts(blockedHosts);
      const sameEnabled = sameRelays(disabledUrls, disabled);
      disabledUrls = disabled;
      if (!sameEnabled) transport.setDisabledUrls(disabled);
      const sameCalls =
        allowCalls === receiveCalls && sameConfiguration(configuration, next);
      if (
        sameCalls &&
        samePolicy &&
        sameEnabled &&
        sameHandoff &&
        sameConfiguration(identity, identityRoutes)
      )
        return;
      if (!sameCalls || !samePolicy || !sameHandoff || !sameEnabled) {
        routingRevision++;
        transport.cancelCallDiscovery();
      }
      let pruned = false;
      for (const url of next.inbox) pruned = handoff.delete(url) || pruned;
      if (pruned) saveHandoff([...handoff]);
      rememberHandoff(
        configuration.inbox.filter(
          (url) =>
            !next.inbox.includes(url) &&
            allowedHandoff?.includes(url) !== false,
        ),
      );
      configuration = next;
      identity = identityRoutes;
      receiveCalls = allowCalls;
      reconcile();
    },
    setCallsEnabled(value: boolean) {
      if (callsEnabled === value) return;
      callsEnabled = value;
      if (!value) transport.cancelCallDiscovery();
      routingRevision++;
      reconcile();
    },
    start() {
      if (enabled) return;
      enabled = true;
      reconcile();
    },
    stop() {
      if (!enabled) return;
      enabled = false;
      generation++;
      prepared.clear();
      clearTimeout(handoffTimer);
      for (const connection of connections.values()) connection.close();
      connections.clear();
      transport.closePeerRelays();
      publish();
    },
    reconnect(url?: string) {
      for (const [address, { relay }] of connections)
        if (!url || url === address) transport.reconnectConfigured(relay);
      publish();
    },
    discoveryRelays: () => {
      const urls = new Set(relayRoutes(configuration));
      return callsEnabled
        ? connectedRelays().filter(({ url }) => urls.has(url))
        : [];
    },
    identityRelays: () => {
      const urls = new Set(relayRoutes(identity));
      return connectedRelays().filter(({ url }) => urls.has(url));
    },
    inboxRelays: () =>
      callsEnabled && receiveCalls
        ? connectedRelays().filter(
            ({ url }) =>
              configuration.inbox.includes(url) ||
              handoff.has(url) ||
              prepared.has(url),
          )
        : [],
    replyRelays: () =>
      callsEnabled && receiveCalls
        ? connectedRelays().filter(({ url }) =>
            configuration.inbox.includes(url),
          )
        : [],
    identityConfiguration: () => identity,
    routingRevision: () => routingRevision,
    generation: () => generation,
    getStatus: () =>
      connectedRelays().length ? "online" : enabled ? "offline" : "disabled",
    getRelayStates: () => snapshot,
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
}
export type RelayService = ReturnType<typeof createRelayService>;
