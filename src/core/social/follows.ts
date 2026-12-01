import { SocialBridgeError } from "./errors";
import type { SocialPublication } from "./mutations";
import type { SocialSessionHandle } from "./native";

type Request = { pubkey: string; following: boolean; token: string };
type Entry = {
  wanted: boolean;
  applied: boolean;
  request?: Request;
  attempts: number;
  running: boolean;
  paused: boolean;
  timer?: ReturnType<typeof setTimeout>;
};

function retryable(error: unknown) {
  if (!(error instanceof SocialBridgeError)) return false;
  switch (error.code) {
    case "SocialBusy":
    case "SocialCancelled":
    case "SocialDeadline":
    case "SocialIdentityConflict":
    case "SocialIdentityMutationUncertain":
    case "SocialIdentityUnavailable":
    case "SocialRelay":
    case "SocialUnauthorized":
      return true;
    default:
      return false;
  }
}

export function createFollowQueue(
  bridge: {
    token(): string;
    submit(
      session: SocialSessionHandle,
      request: Request,
    ): Promise<SocialPublication | null>;
  },
  retryDelay = 1500,
) {
  let session: SocialSessionHandle | null = null;
  let generation: string | undefined;
  const entries = new Map<string, Entry>();
  const listeners = new Map<string, Set<() => void>>();

  function notify(key: string) {
    listeners.get(key)?.forEach((listener) => listener());
  }

  function discard(key: string, entry: Entry) {
    clearTimeout(entry.timer);
    entries.delete(key);
    notify(key);
  }

  function schedule(key: string, entry: Entry, delay: number) {
    clearTimeout(entry.timer);
    if (entry.paused || entry.running || !session) return;
    entry.timer = setTimeout(() => void reconcile(key, entry), delay);
  }

  async function reconcile(key: string, entry: Entry) {
    const current = session;
    if (!current || entries.get(key) !== entry) return;
    if (!entry.request && entry.wanted === entry.applied) {
      entry.timer = setTimeout(() => discard(key, entry), 120_000);
      return;
    }
    const request = (entry.request ??= {
      pubkey: key,
      following: entry.wanted,
      token: bridge.token(),
    });
    entry.running = true;
    let retry = false;
    let refused = false;
    try {
      const receipt = await bridge.submit(current, request);
      if (entries.get(key) !== entry) return;
      switch (receipt?.state) {
        case undefined:
        case "acknowledged":
        case "partially_replicated":
        case "replicated":
          entry.applied = request.following;
          entry.request = undefined;
          entry.attempts = 0;
          break;
        case "rejected":
        case "cancelled":
          refused = true;
          break;
        default:
          retry = true;
      }
    } catch (error) {
      if (entries.get(key) !== entry) return;
      retry = !session || retryable(error);
      refused = !retry;
    } finally {
      entry.running = false;
    }
    if (refused) {
      entry.request = undefined;
      entry.wanted = entry.applied;
      notify(key);
    } else if (retry && session && ++entry.attempts >= 20) {
      // Keep an ambiguous token available for a later retry without locking the button.
      entry.wanted = entry.applied;
      entry.paused = true;
      notify(key);
      return;
    }
    schedule(key, entry, retry ? retryDelay : 0);
  }

  function clear() {
    for (const [key, entry] of entries) discard(key, entry);
  }

  return {
    setSession(next: SocialSessionHandle | null) {
      if (next?.generation && generation !== next.generation) {
        generation = next.generation;
        clear();
      }
      if (session === next) return;
      session = next;
      for (const [key, entry] of entries) schedule(key, entry, 0);
    },
    stop() {
      session = null;
      clear();
    },
    get(key: string) {
      return entries.get(key)?.wanted;
    },
    subscribe(key: string, listener: () => void) {
      const group = listeners.get(key) ?? new Set();
      listeners.set(key, group);
      group.add(listener);
      return () => {
        group.delete(listener);
        if (!group.size) listeners.delete(key);
      };
    },
    toggle(key: string, observed: boolean) {
      if (!session) return;
      const existing = entries.get(key);
      if (!existing && entries.size >= 256) {
        const idle = [...entries].find(
          ([, item]) =>
            item.paused ||
            (!item.running && !item.request && item.wanted === item.applied),
        );
        if (!idle) return;
        discard(...idle);
      }
      const entry = existing ?? {
        wanted: observed,
        applied: observed,
        attempts: 0,
        running: false,
        paused: false,
      };
      entry.wanted = !entry.wanted;
      entry.paused = false;
      entry.attempts = 0;
      entries.set(key, entry);
      notify(key);
      schedule(key, entry, 0);
    },
  };
}
