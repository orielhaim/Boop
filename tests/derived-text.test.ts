import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import { drizzle } from "drizzle-orm/bun-sqlite";
import * as schema from "../src/db/schema";
import { createDerivedTextCache } from "../src/db/derived-text";
import { initializeTestDatabase } from "./db-fixture";

test("cached text is bound to the original bytes, conversation, identity, variant and expiration", () => {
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
  const key = randomBytes(32);
  const source = { group: "qa", id: "opaque", text: "original" };
  const cache = createDerivedTextCache(db, "account-A", key, randomBytes);
  const changed = { ...source, text: "edited" };
  const other = { ...source, group: "other" };
  const another = { ...source, id: "two" };
  cache.save("translation:en", source, "secret translation");
  cache.save("translation:en", another, "another translation");
  cache.save("opened", source, "secret unlocked text");
  expect(cache.read("translation:en", [source, another]).size).toBe(2);
  expect(reads).toBe(1);
  expect(cache.read("translation:fr", [source]).size).toBe(0);
  expect(cache.read("translation:en", [changed]).size).toBe(0);
  expect(cache.read("opened", [other]).size).toBe(0);
  expect(cache.read("opened", [{ ...source, expiresAt: 0 }]).size).toBe(0);
  expect(cache.save("opened", { ...source, expiresAt: 0 }, "late")).toBe(false);
  const foreign = createDerivedTextCache(db, "account-B", key, randomBytes);
  expect(foreign.read("opened", [source]).size).toBe(0);
  cache.clearTranslations();
  expect(cache.read("opened", [source]).get(source.id)).toBe(
    "secret unlocked text",
  );
  expect(cache.read("translation:en", [source]).size).toBe(0);
  sqlite.run("UPDATE derived_text SET expires_at = expires_at + 10000");
  expect(cache.read("opened", [source]).size).toBe(0);
  cache.remove(source.group);
  expect(sqlite.query("SELECT * FROM derived_text").all()).toHaveLength(0);
  cache.retire();
  expect(key.every((byte) => byte === 0)).toBe(true);
  sqlite.close();
  expect(cache.save("opened", source, "late")).toBe(false);
  expect(cache.read("opened", [source]).size).toBe(0);
});
