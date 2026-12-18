import { createStore } from "zustand/vanilla";
import type { FeatureRelay } from "@/core/nostr/config";
import type { SocialRelayConfig, SocialSessionHandle } from "./native";

export function socialRelayConfiguration(
  relays: readonly FeatureRelay[],
): SocialRelayConfig[] {
  return relays.flatMap(({ url, enabled, purposes, read, write, discovery }) =>
    enabled && purposes.includes("social") && (read || write || discovery)
      ? [{ url, read, write, discovery }]
      : [],
  );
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
  | { session: null; status: "paused"; presentation: SocialSessionHandle }
  | { session: null; status: "inactive" | "starting" | "failed" }
  | { session: SocialSessionHandle; status: "active" };

export function createSocialRuntime({
  account,
  enabled,
  authorized,
  canRetainPresentation,
  relays,
  bridge,
}: {
  account: string;
  enabled: () => boolean;
  authorized: () => boolean;
  canRetainPresentation: () => boolean;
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
    if (!requestedAuthorization) {
      const previous = store.getState();
      const owner =
        previous.status === "paused" ? previous.presentation : previous.session;
      // Native work is always revoked. Only a temporary, unlocked absence
      // (for example the system picker) can keep this exact screen mounted.
      store.setState(
        requestedEnabled && owner && owner === handle && canRetainPresentation()
          ? { session: null, status: "paused", presentation: owner }
          : { session: null, status: "inactive" },
        true,
      );
    } else if (!handle)
      store.setState({ session: null, status: "starting" }, true);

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
          store.setState({ session: current, status: "active" }, true);
      })
      .catch(() => {
        if (request === revision && !stopped && authorized())
          store.setState({ session: null, status: "failed" }, true);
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
