import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { drizzle } from "drizzle-orm/bun-sqlite";
import { createContactDirectory } from "../src/db/contact-directory";
import {
  removeContact,
  saveContact,
  updateContactPreferences,
} from "../src/db/queries";
import * as schema from "../src/db/schema";
import { initializeTestDatabase } from "./db-fixture";
import { matchesContact } from "../src/core/profiles/contact-search";
import { toNpub } from "../src/core/identity/keys";

test("contact search matches local and verified names, identifiers, hex and partial Boop addresses", () => {
  const row = { publicKey: "0f".repeat(32), name: "דנה" };
  const profile = { name: "Dana", nip05: "Dana@example.com" };
  for (const term of [
    "דנ",
    "dana",
    "example",
    "0f0f",
    toNpub(row.publicKey).slice(5, 14),
  ]) {
    expect(matchesContact(row, term, profile)).toBe(true);
  }
  expect(matchesContact(row, "dana", { name: "Other" })).toBe(false);
  expect(matchesContact(row, "other", { name: "Other" })).toBe(true);
  expect(matchesContact(row, "אין התאמה", profile)).toBe(false);
});

test("an account reads one contact snapshot across the inbox, roster and directory", () => {
  using sqlite = new Database(":memory:");
  initializeTestDatabase(sqlite);
  let reads = 0;
  const db = drizzle(sqlite, {
    schema,
    logger: {
      logQuery(sql) {
        if (sql.startsWith("select")) reads++;
      },
    },
  });
  const directory = createContactDirectory(db);
  const keys = Array.from({ length: 100 }, (_, i) =>
    i.toString(16).padStart(64, "0"),
  );
  for (const key of keys) saveContact(db, key, "Friend");
  expect(reads).toBe(0);
  for (const key of keys) {
    expect(directory.get(key)?.name).toBe("Friend");
    expect(directory.snapshot().all).toHaveLength(100);
  }
  expect(reads).toBe(1);
  const original = directory.snapshot();
  let changes = 0;
  const stop = directory.subscribe(() => changes++);
  updateContactPreferences(db, keys[0], { name: "Edited", favorite: true });
  removeContact(db, keys[1]);
  directory.refresh();
  expect(directory.snapshot().all).toHaveLength(99);
  expect(directory.get(keys[0])).toMatchObject({
    name: "Edited",
    favorite: true,
  });
  expect(directory.get(keys[1])).toBeUndefined();
  expect(directory.get(keys[2])).toBe(original.byKey.get(keys[2]));
  expect(original.byKey.get(keys[0])?.name).toBe("Friend");
  expect(changes).toBe(1);
  expect(reads).toBe(2);
  const current = directory.snapshot();
  directory.refresh();
  expect(directory.snapshot()).toBe(current);
  expect(changes).toBe(1);
  stop();
  updateContactPreferences(db, keys[2], { allowIncomingVideo: true });
  directory.refresh();
  expect(directory.get(keys[2])?.allowIncomingVideo).toBe(true);
  expect(changes).toBe(1);
});

test("retired contact views never reopen a database or carry names between identities", () => {
  using first = new Database(":memory:");
  using second = new Database(":memory:");
  initializeTestDatabase(first);
  initializeTestDatabase(second);
  const a = drizzle(first, { schema });
  const b = drizzle(second, { schema });
  saveContact(a, "key", "A");
  saveContact(b, "key", "B");
  const directory = createContactDirectory(a);
  expect(directory.get("key")?.name).toBe("A");
  directory.retire();
  first.close();
  directory.refresh();
  expect(directory.get("key")).toBeUndefined();
  expect(createContactDirectory(b).get("key")?.name).toBe("B");
});
