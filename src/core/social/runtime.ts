import { createStore } from "zustand/vanilla";
import type { RelayConfiguration } from "@/core/nostr/config";
import type { SocialRelayConfig, SocialSessionHandle } from "./native";

export function socialRelayConfiguration(
  configuration: RelayConfiguration,
): SocialRelayConfig[] {
  const entries = new Map<string, SocialRelayConfig>();
  for (const [role, urls] of [
    ["read", configuration.general],
    ["write", configuration.write],
    ["discovery", configuration.discovery],
  ] as const) {
    for (const url of urls) {
      const entry = entries.get(url) ?? {
        url,
        read: false,
        write: false,
        discovery: false,
      };
      entries.set(url, { ...entry, [role]: true });
    }
  }
  return [...entries.values()];
}

type Bridge = {
  activate(account: string): Promise<SocialSessionHandle>;
  authorize(
    handle: SocialSessionHandle,
    enabled: boolean,
    unlocked: boolean,
  ): Promise<void>;
  configure(
    handle: SocialSessionHandle,
    relays: SocialRelayConfig[],
  ): Promise<void>;
  retire(handle: SocialSessionHandle): Promise<void>;
};

type State =
  | { session: null; status: "inactive" | "starting" | "failed" }
  | { session: SocialSessionHandle; status: "active" };

export function createSocialRuntime({
  account,
  enabled,
  authorized,
  relays,
  bridge,
}: {
  account: string;
  enabled: () => boolean;
  authorized: () => boolean;
  relays: () => SocialRelayConfig[];
  bridge: Bridge;
}) {
  const store = createStore<State>(() => ({
    session: null,
    status: "inactive",
  }));
  let handle: SocialSessionHandle | undefined;
  let work = Promise.resolve();
  let revision = 0;
  let relayRevision = "";
  let stopped = false;

  async function retire(current: SocialSessionHandle) {
    try {
      await bridge.authorize(current, false, false);
    } finally {
      await bridge.retire(current);
      if (handle === current) handle = undefined;
      relayRevision = "";
    }
  }

  function sync() {
    const request = ++revision;
    const requestedEnabled = !stopped && enabled();
    const requestedAuthorization = requestedEnabled && authorized();
    if (!requestedAuthorization)
      store.setState({ session: null, status: "inactive" });
    else if (!handle) store.setState({ session: null, status: "starting" });

    work = work
      .then(async () => {
        if (!requestedEnabled) {
          if (handle) await retire(handle);
          return;
        }
        if (
          !handle &&
          requestedAuthorization &&
          !stopped &&
          enabled() &&
          authorized()
        )
          handle = await bridge.activate(account);
        const current = handle;
        if (!current) return;
        if (stopped || !enabled()) {
          await retire(current);
          return;
        }
        if (request !== revision && requestedAuthorization) return;
        const grant =
          request === revision && requestedAuthorization && authorized();
        await bridge.authorize(current, grant, grant);
        if (!grant || stopped || !authorized()) return;
        const configured = relays();
        const fingerprint = JSON.stringify(configured);
        if (fingerprint !== relayRevision) {
          await bridge.configure(current, configured);
          relayRevision = fingerprint;
        }
        if (request === revision && !stopped && authorized())
          store.setState({ session: current, status: "active" });
      })
      .catch(() => {
        if (request === revision && !stopped && authorized())
          store.setState({ session: null, status: "failed" });
      });
    return work;
  }

  return {
    getState: store.getState,
    subscribe: store.subscribe,
    sync,
    stop() {
      stopped = true;
      return sync();
    },
  };
}
