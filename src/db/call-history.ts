import type { BaseSQLiteDatabase } from "drizzle-orm/sqlite-core";
import { createStore } from "zustand/vanilla";
import type * as schema from "./schema";
import { callList } from "./queries";

type Record = typeof schema.callHistory.$inferSelect;

export function createCallHistory<Result>(
  db: BaseSQLiteDatabase<"sync", Result, typeof schema>,
  conversationKey: (group: string) => string = (group) => group,
) {
  // One lazy read per mounted list, including the repeated headers of a profile.
  const views = new Map<string | undefined, Record[]>();
  const changes = createStore(() => 0);
  let retired = false;
  function snapshot(peer?: string) {
    let rows = views.get(peer);
    if (!rows) {
      rows = retired
        ? []
        : callList(db, peer)
            .all()
            .map((row) =>
              row.groupId
                ? { ...row, groupId: conversationKey(row.groupId) }
                : row,
            );
      views.set(peer, rows);
    }
    return rows;
  }
  function invalidate() {
    views.clear();
    changes.setState((revision) => revision + 1);
  }
  const subscribers = new Map<string | undefined, number>();
  return {
    snapshot,
    invalidate,
    subscribe(peer: string | undefined, notify: () => void) {
      subscribers.set(peer, (subscribers.get(peer) ?? 0) + 1);
      const stop = changes.subscribe(notify);
      return () => {
        stop();
        const count = (subscribers.get(peer) ?? 0) - 1;
        if (count > 0) subscribers.set(peer, count);
        else {
          subscribers.delete(peer);
          views.delete(peer);
        }
      };
    },
    retire() {
      retired = true;
      views.clear();
    },
  };
}
