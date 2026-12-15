import { asc } from "drizzle-orm";
import type { BaseSQLiteDatabase } from "drizzle-orm/sqlite-core";
import * as schema from "./schema";

type Contact = typeof schema.contacts.$inferSelect;
export type ContactDirectorySnapshot = {
  all: Contact[];
  byKey: ReadonlyMap<string, Contact>;
};

// A presentation snapshot. Permission checks and writes always use SQLite directly.
export function createContactDirectory<Result>(
  db: Pick<BaseSQLiteDatabase<"sync", Result, typeof schema>, "select">,
) {
  const listeners = new Set<() => void>();
  let current: ContactDirectorySnapshot | undefined;
  let retired = false;

  function read(previous?: ContactDirectorySnapshot): ContactDirectorySnapshot {
    const all = db
      .select()
      .from(schema.contacts)
      .orderBy(asc(schema.contacts.name))
      .all();
    const byKey = new Map<string, Contact>();
    for (const [index, row] of all.entries()) {
      const prior = previous?.byKey.get(row.publicKey);
      if (
        prior &&
        prior.name === row.name &&
        prior.favorite === row.favorite &&
        prior.allowIncomingVideo === row.allowIncomingVideo &&
        prior.localAvatarFile === row.localAvatarFile
      ) {
        all[index] = prior;
      }
      byKey.set(row.publicKey, all[index]);
    }
    if (
      previous &&
      previous.all.length === all.length &&
      all.every((row, index) => row === previous.all[index])
    )
      return previous;
    return { all, byKey };
  }
  function snapshot() {
    return (current ??= read());
  }
  return {
    snapshot,
    get: (key: string) => (key ? snapshot().byKey.get(key) : undefined),
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    refresh() {
      if (!current || retired) return;
      const next = read(current);
      if (next === current) return;
      current = next;
      for (const listener of listeners) listener();
    },
    retire() {
      retired = true;
      current = { all: [], byKey: new Map() };
      listeners.clear();
    },
  };
}
