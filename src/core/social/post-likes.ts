import type { SocialPublication } from "./mutations";
import type { SocialSessionHandle, SocialTarget } from "./native";
import { SocialBridgeError } from "./errors";

type LikeRequest = {
  target: SocialTarget;
  liked: boolean;
  token: string;
  previous: string | null;
};

type Mutation = { liked: boolean; token: string };
type Entry = {
  target: SocialTarget;
  observed: boolean;
  wanted: boolean;
  applied: boolean;
  receipt: Mutation | undefined;
  request?: LikeRequest;
  running: boolean;
  settled: boolean;
  delay: number;
  timer?: ReturnType<typeof setTimeout>;
};

const COALESCE_MS = 180;
const RECEIPT_MS = 1500;
const PROJECTION_MS = 30_000;
const ANIMATION_MS = 450;
const MAX_UNAVAILABLE = 256;

function retryable(error: unknown) {
  return (
    error instanceof SocialBridgeError &&
    (error.code === "SocialBusy" ||
      error.code === "SocialDeadline" ||
      error.code === "SocialCommitUnconfirmed" ||
      error.code === "SocialRelay" ||
      error.code === "SocialModerationUnavailable")
  );
}

function mayHavePublished(receipt: SocialPublication) {
  return receipt.relays.some(
    (relay) =>
      relay.uncertain ||
      relay.state === "publishing" ||
      relay.state === "acknowledged" ||
      relay.state === "possibly_published",
  );
}

function allRelaysRefused(receipt: SocialPublication) {
  return (
    receipt.relays.some((relay) => relay.state === "rejected") &&
    receipt.relays.every(
      (relay) => relay.state === "rejected" || relay.state === "skipped",
    )
  );
}

export function createPostLikeQueue(bridge: {
  token(): string;
  submit(
    session: SocialSessionHandle,
    request: LikeRequest,
  ): Promise<SocialPublication | null>;
  cancel(
    session: SocialSessionHandle,
    token: string,
  ): Promise<SocialPublication>;
  status(
    session: SocialSessionHandle,
    token: string,
  ): Promise<SocialPublication | null>;
}) {
  const entries = new Map<string, Entry>();
  const unavailable = new Set<string>();
  const listeners = new Map<string, Set<() => void>>();
  let session: SocialSessionHandle | null = null;
  let generation: string | undefined;
  let relayRevision = "";
  let retired = false;

  function notify(key: string) {
    listeners.get(key)?.forEach((listener) => listener());
  }

  function remove(key: string, entry: Entry) {
    if (entries.get(key) !== entry) return;
    clearTimeout(entry.timer);
    entries.delete(key);
    notify(key);
  }

  function markUnavailable(key: string, entry: Entry, revision: string) {
    if (entries.get(key) !== entry) return;
    if (revision !== relayRevision) {
      remove(key, entry);
      return;
    }
    unavailable.add(key);
    if (unavailable.size > MAX_UNAVAILABLE) {
      const oldest = unavailable.values().next().value;
      if (oldest !== undefined && unavailable.delete(oldest)) notify(oldest);
    }
    remove(key, entry);
  }

  function schedule(key: string, entry: Entry, delay: number) {
    if (!session || entry.running) return;
    clearTimeout(entry.timer);
    if (entry.settled && entry.observed !== entry.wanted && listeners.has(key))
      return;
    entry.timer = setTimeout(() => {
      if (entry.settled && entry.wanted === entry.applied) remove(key, entry);
      else void reconcile(key, entry);
    }, delay);
  }

  async function reconcile(key: string, entry: Entry) {
    const current = session;
    if (!current || entries.get(key) !== entry) return;
    const revision = relayRevision;
    entry.running = true;
    let retry = false;
    try {
      if (!entry.request && entry.wanted !== entry.applied && entry.receipt) {
        const previous = entry.receipt;
        const cancelled = await bridge.cancel(current, previous.token);
        if (!mayHavePublished(cancelled)) {
          entry.applied = !previous.liked;
          entry.receipt = undefined;
        }
      }

      if (session !== current || entries.get(key) !== entry) return;
      if (entry.request || entry.wanted !== entry.applied) {
        const request = entry.request ?? {
          target: entry.target,
          liked: entry.wanted,
          token: bridge.token(),
          previous: entry.receipt?.token ?? null,
        };
        entry.request = request;
        let receipt: SocialPublication | null;
        if (request.liked !== entry.wanted) {
          receipt = await bridge.status(current, request.token);
          if (!receipt) {
            entry.request = undefined;
            return;
          }
        } else {
          try {
            receipt = await bridge.submit(current, request);
          } catch (error) {
            if (session !== current) return;
            receipt = await bridge.status(current, request.token);
            if (!receipt) throw error;
          }
        }
        if (receipt?.state === "cancelled") {
          remove(key, entry);
          return;
        }
        if (receipt?.state === "rejected") {
          if (allRelaysRefused(receipt)) markUnavailable(key, entry, revision);
          else remove(key, entry);
          return;
        }
        entry.request = undefined;
        entry.applied = request.liked;
        entry.receipt = receipt
          ? { liked: request.liked, token: request.token }
          : undefined;
        entry.settled = !receipt;
        entry.delay = RECEIPT_MS;
      } else if (entry.receipt) {
        let receipt: SocialPublication | null;
        try {
          receipt = await bridge.status(current, entry.receipt.token);
        } catch {
          entry.delay = Math.min(entry.delay * 2, PROJECTION_MS);
          return;
        }
        if (receipt?.state === "cancelled") {
          remove(key, entry);
          return;
        }
        if (receipt?.state === "rejected" && allRelaysRefused(receipt)) {
          markUnavailable(key, entry, revision);
          return;
        }
        if (!receipt || receipt.state === "rejected") {
          remove(key, entry);
          return;
        }
        entry.settled =
          !receipt.local_cache_pending &&
          receipt.relays.some((relay) => relay.state === "acknowledged");
        entry.delay = Math.min(entry.delay * 2, PROJECTION_MS);
      } else {
        entry.settled = true;
      }
    } catch (error) {
      if (session === current && entries.get(key) === entry) {
        if (
          error instanceof SocialBridgeError &&
          error.code === "SocialNoWriteRelays"
        ) {
          markUnavailable(key, entry, revision);
          return;
        }
        if (!retryable(error)) {
          remove(key, entry);
          return;
        }
        retry = true;
      }
    } finally {
      entry.running = false;
      if (entries.get(key) === entry) {
        const delay = retry
          ? entry.delay
          : entry.request || entry.wanted !== entry.applied
            ? COALESCE_MS
            : entry.settled
              ? entry.observed === entry.wanted
                ? ANIMATION_MS
                : PROJECTION_MS
              : entry.delay;
        if (retry) entry.delay = Math.min(entry.delay * 2, PROJECTION_MS);
        schedule(key, entry, delay);
      }
    }
  }

  return {
    setSession(next: SocialSessionHandle | null, configuredRelays = "") {
      if (retired || (next === session && relayRevision === configuredRelays))
        return;
      const accessChanged = Boolean(next) !== Boolean(session);
      session = next;
      const newGeneration =
        next && generation !== undefined && generation !== next.generation;
      if (newGeneration || (next && relayRevision !== configuredRelays)) {
        const restored = [...unavailable];
        unavailable.clear();
        restored.forEach(notify);
      } else if (accessChanged) {
        unavailable.forEach(notify);
      }
      if (newGeneration) {
        for (const [key, entry] of entries) remove(key, entry);
      }
      generation = next?.generation ?? generation;
      relayRevision = configuredRelays;
      for (const [key, entry] of entries) {
        clearTimeout(entry.timer);
        if (next)
          schedule(key, entry, entry.settled ? PROJECTION_MS : COALESCE_MS);
        notify(key);
      }
    },
    stop() {
      retired = true;
      session = null;
      const disabled = [...unavailable];
      unavailable.clear();
      disabled.forEach(notify);
      for (const [key, entry] of entries) remove(key, entry);
    },
    get(key: string) {
      if (!session) return undefined;
      return unavailable.has(key) ? "unavailable" : entries.get(key)?.wanted;
    },
    subscribe(key: string, listener: () => void) {
      const subscribers = listeners.get(key) ?? new Set();
      subscribers.add(listener);
      listeners.set(key, subscribers);
      return () => {
        subscribers.delete(listener);
        if (!subscribers.size) {
          listeners.delete(key);
          const entry = entries.get(key);
          if (entry?.settled) schedule(key, entry, PROJECTION_MS);
        }
      };
    },
    observe(key: string, liked: boolean) {
      const entry = entries.get(key);
      if (!entry) return;
      entry.observed = liked;
      if (entry.settled)
        schedule(
          key,
          entry,
          liked === entry.wanted ? ANIMATION_MS : PROJECTION_MS,
        );
    },
    toggle(key: string, target: SocialTarget, observed: boolean) {
      if (!session || unavailable.has(key)) return;
      const entry = entries.get(key) ?? {
        target,
        observed,
        wanted: observed,
        applied: observed,
        receipt: undefined,
        running: false,
        settled: false,
        delay: RECEIPT_MS,
      };
      entry.wanted = !entry.wanted;
      entry.settled = false;
      entries.set(key, entry);
      schedule(key, entry, COALESCE_MS);
      notify(key);
    },
  };
}
