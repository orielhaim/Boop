import { createStore } from "zustand/vanilla";

type Invitation = { id: string; invited: boolean };
type Result = { inviter?: string | null };
type Lookup = { result?: Result; failed?: boolean };
const concurrency = 4;

// A window delta preserves unchanged row objects. Never reuse the decision for a
// new invitation to the same group, even if its opaque group id hasn't changed.
export function createInvitationLookup(read: (id: string) => Promise<Result>) {
  const store = createStore(() => new Map<Invitation, Lookup>());
  let entries = new Map<Invitation, Lookup>();
  let queue: Invitation[] = [];
  const running = new Set<Lookup>();
  let active = false;
  const publish = () => store.setState(new Map(entries), true);

  function pump() {
    while (active && running.size < concurrency && queue.length) {
      const row = queue.shift();
      if (!row) break;
      const entry = entries.get(row);
      if (!entry || running.has(entry) || entry.result || entry.failed)
        continue;
      running.add(entry);
      void read(row.id).then(
        ({ inviter }) => finish(row, entry, { result: { inviter } }),
        () => finish(row, entry, { failed: true }),
      );
    }
  }
  function finish(row: Invitation, entry: Lookup, next: Lookup) {
    running.delete(entry);
    if (entries.get(row) === entry) {
      entries.set(row, next);
      if (active && (!running.size || queue.length % 8 === 0)) publish();
    }
    pump();
  }
  function sync(rows: readonly Invitation[], enabled: boolean) {
    const next = new Map<Invitation, Lookup>();
    for (const row of rows) {
      if (row.invited) next.set(row, entries.get(row) ?? {});
    }
    entries = next;
    active = enabled;
    queue = [...entries.keys()];
    publish();
    pump();
  }
  return {
    subscribe: store.subscribe,
    snapshot: store.getState,
    sync,
    pause() {
      active = false;
      queue = [];
    },
    retry() {
      for (const [row, entry] of entries) {
        if (!entry.failed) continue;
        entries.set(row, {});
        queue.push(row);
      }
      publish();
      pump();
    },
  };
}
