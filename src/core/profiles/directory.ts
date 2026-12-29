import { publicMediaUrl } from "../media/url";
import type { MarmotPublicProfile } from "../marmot/native";

type Reader = {
  read(keys: string[]): Promise<MarmotPublicProfile[]>;
  refresh(
    keys: string[],
    hints?: readonly string[],
  ): Promise<MarmotPublicProfile[]>;
};
const visibleLimit = 32;
const refreshInterval = 5 * 60_000;

type VerifiedProfile = Pick<MarmotPublicProfile, "key"> &
  Partial<MarmotPublicProfile>;
function present(profile: VerifiedProfile) {
  return {
    ...profile,
    handle: profile.name,
    name: profile.displayName || profile.name,
    picture: profile.picture
      ? publicMediaUrl(profile.picture)?.href
      : undefined,
    banner: profile.banner ? publicMediaUrl(profile.banner)?.href : undefined,
    website: profile.website
      ? publicMediaUrl(profile.website)?.href
      : undefined,
  };
}

export function createProfileDirectory(
  reader: Reader,
  eligible: () => boolean,
  blocked: (key: string) => boolean,
  relays: () => readonly string[],
) {
  const profiles = new Map<string, ReturnType<typeof present>>();
  const listeners = new Map<string, Set<() => void>>();
  const visible = new Map<string, Set<() => boolean>>();
  const pending = new Set<string>();
  const refreshed = new Map<string, number>();
  let generation = 0;
  let active = false;
  let scheduled = false;
  let reading = false;
  let refreshing = false;

  function receive(row: VerifiedProfile) {
    const value = present(row);
    if (JSON.stringify(profiles.get(row.key)) === JSON.stringify(value)) return;
    profiles.delete(row.key);
    profiles.set(row.key, value);
    for (const key of profiles.keys()) {
      if (profiles.size <= 256) break;
      if (!listeners.has(key) && !visible.has(key)) profiles.delete(key);
    }
    for (const listener of listeners.get(row.key) ?? []) listener();
  }

  function valid(epoch: number) {
    return active && epoch === generation && eligible();
  }

  async function load(keys: string[], epoch: number) {
    keys = keys.filter((key) => !blocked(key));
    if (!keys.length || !valid(epoch)) return;
    const previous = new Map(keys.map((key) => [key, profiles.get(key)]));
    const rows = await reader.read(keys).catch(() => []);
    if (!valid(epoch)) return;
    // A refresh can finish while a cache read is in flight. Never put
    // that older snapshot back over a newly observed profile.
    for (const row of rows)
      if (
        previous.has(row.key) &&
        previous.get(row.key) === profiles.get(row.key) &&
        !blocked(row.key)
      )
        receive(row);
  }

  function schedule() {
    if (!active || scheduled || !eligible()) return;
    scheduled = true;
    queueMicrotask(() => {
      scheduled = false;
      const epoch = generation;
      if (!valid(epoch)) return;

      if (pending.size && !reading) {
        const keys = [...pending].slice(0, 100);
        for (const key of keys) pending.delete(key);
        reading = true;
        void load(keys, epoch).finally(() => {
          reading = false;
          if (epoch !== generation && active)
            keys.forEach((key) => pending.add(key));
          schedule();
        });
      }

      const routes = relays();
      if (refreshing || !routes.length) return;
      const now = Date.now();
      const keys = [...visible.keys()]
        .reverse()
        .slice(0, visibleLimit)
        .filter(
          (key) =>
            !blocked(key) &&
            (refreshed.get(key) ?? 0) <= now &&
            [...(visible.get(key) ?? [])].some((allowed) => allowed()),
        );
      if (!keys.length) return;
      refreshing = true;
      for (const key of keys) {
        refreshed.set(key, now + refreshInterval);
        if (refreshed.size > 256) {
          const oldest = refreshed.keys().next().value;
          if (oldest) refreshed.delete(oldest);
        }
      }
      void reader
        .refresh(keys)
        .then((rows) => {
          if (!valid(epoch)) return;
          for (const row of rows) if (!blocked(row.key)) receive(row);
        })
        .catch(() => undefined)
        .finally(() => {
          refreshing = false;
          schedule();
        });
    });
  }

  return {
    profile: (key: string) => (blocked(key) ? undefined : profiles.get(key)),
    authorizationChanged() {
      for (const [key, callbacks] of listeners) {
        if (blocked(key)) {
          pending.delete(key);
          refreshed.delete(key);
        } else if (!profiles.has(key)) pending.add(key);
        for (const callback of callbacks) callback();
      }
      schedule();
    },
    presentVerified(rows: readonly VerifiedProfile[]) {
      if (!valid(generation)) return;
      for (const row of rows)
        if (!blocked(row.key) && !profiles.has(row.key)) receive(row);
    },
    reload(key: string) {
      generation++;
      pending.add(key);
      schedule();
    },
    setActive(next: boolean) {
      if (next === active) return;
      active = next;
      generation++;
      if (next) {
        for (const key of listeners.keys()) pending.add(key);
        schedule();
      }
    },
    routesChanged() {
      refreshed.clear();
      schedule();
    },
    read(keys: string[]) {
      for (const key of keys) if (/^[a-f0-9]{64}$/u.test(key)) pending.add(key);
      schedule();
    },
    subscribe(key: string, listener: () => void) {
      if (!/^[a-f0-9]{64}$/u.test(key)) return () => {};
      const callbacks = listeners.get(key) ?? new Set();
      listeners.set(key, callbacks);
      callbacks.add(listener);
      pending.add(key);
      schedule();
      return () => {
        callbacks.delete(listener);
        if (!callbacks.size) listeners.delete(key);
      };
    },
    watch(key: string, allowed?: () => boolean) {
      if (!/^[a-f0-9]{64}$/u.test(key)) return () => {};
      const watchers = visible.get(key) ?? new Set<() => boolean>();
      const current = () => allowed?.() ?? true;
      watchers.add(current);
      visible.set(key, watchers);
      pending.add(key);
      schedule();
      return () => {
        if (watchers.delete(current) && !watchers.size) visible.delete(key);
      };
    },
    async refresh(key: string, hints: readonly string[], signal: AbortSignal) {
      const epoch = generation;
      if (!valid(epoch) || blocked(key) || signal.aborted || !relays().length)
        return;
      const rows = await reader.refresh([key], hints);
      if (valid(epoch) && !signal.aborted)
        for (const row of rows) if (!blocked(row.key)) receive(row);
    },
  };
}
