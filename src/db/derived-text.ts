import { gcm } from "@noble/ciphers/aes.js";
import { sha256 } from "@noble/hashes/sha2.js";
import {
  bytesToHex,
  concatBytes,
  hexToBytes,
  utf8ToBytes,
} from "@noble/hashes/utils.js";
import { and, eq, gt, inArray, lte, sql } from "drizzle-orm";
import type { BaseSQLiteDatabase } from "drizzle-orm/sqlite-core";
import type * as schema from "./schema";
import { derivedText } from "./schema";

export type TextSource = {
  group: string;
  id: string;
  text: string;
  expiresAt?: number | null;
};
type Variant = "opened" | `translation:${string}`;
const day = 86_400_000;
const maxEntries = 2048;
const digest = (value: string) => bytesToHex(sha256(utf8ToBytes(value)));
const rowId = (group: string, id: string, variant: Variant) =>
  digest(JSON.stringify([group, id, variant]));

/** Only the active account and the matching, live source can open a cached result. */
export function createDerivedTextCache<Result>(
  db: BaseSQLiteDatabase<"sync", Result, typeof schema>,
  account: string,
  key: Uint8Array,
  random: (size: number) => Uint8Array,
  now = Date.now,
  lineage: (id: string) => readonly string[] = (id) => [id],
) {
  let retired = false;
  const aad = (id: string, source: TextSource, expiry: number) =>
    utf8ToBytes(
      JSON.stringify([
        "derived-text",
        account,
        id,
        digest(source.text),
        expiry,
      ]),
    );
  const live = (source: TextSource, time: number) =>
    source.expiresAt == null || source.expiresAt * 1000 > time;

  function purge() {
    if (retired) return;
    db.delete(derivedText).where(lte(derivedText.expiresAt, now())).run();
  }
  function read(variant: Variant, sources: readonly TextSource[]) {
    const hits = new Map<string, string>();
    if (retired) return hits;
    const time = now();
    const wanted = new Map(
      sources
        .filter((source) => live(source, time))
        .flatMap((source) =>
          lineage(source.group).map(
            (group) => [rowId(group, source.id, variant), source] as const,
          ),
        ),
    );
    if (!wanted.size) return hits;
    const rows = db
      .select()
      .from(derivedText)
      .where(
        and(
          inArray(derivedText.id, [...wanted.keys()]),
          gt(derivedText.expiresAt, time),
        ),
      )
      .all();
    for (const row of rows) {
      const source = wanted.get(row.id);
      if (!source) continue;
      try {
        const bytes = hexToBytes(row.sealed);
        const plain = gcm(
          key,
          bytes.subarray(0, 12),
          aad(row.id, source, row.expiresAt),
        ).decrypt(bytes.subarray(12));
        try {
          hits.set(
            source.id,
            new TextDecoder("utf-8", { fatal: true }).decode(plain),
          );
        } finally {
          plain.fill(0);
        }
      } catch {
        // Corrupt and stale entries are cache misses. Never expose unchecked bytes.
      }
    }
    return hits;
  }
  function save(variant: Variant, source: TextSource, value: string) {
    const time = now();
    if (retired || !live(source, time)) return false;
    const group = lineage(source.group)[0];
    const id = rowId(group, source.id, variant);
    const kind = variant === "opened" ? "opened" : "translation";
    const expiresAt = Math.min(
      time + (kind === "opened" ? 30 : 7) * day,
      source.expiresAt == null ? Infinity : source.expiresAt * 1000,
    );
    const nonce = random(12);
    const plain = utf8ToBytes(value);
    try {
      const cipher = gcm(key, nonce, aad(id, source, expiresAt));
      const sealed = bytesToHex(concatBytes(nonce, cipher.encrypt(plain)));
      db.transaction((tx) => {
        tx.insert(derivedText)
          .values({
            id,
            kind,
            conversation: digest(group),
            message: digest(source.id),
            expiresAt,
            sealed,
          })
          .onConflictDoUpdate({
            target: derivedText.id,
            set: { sealed, expiresAt },
          })
          .run();
        // The expiry index also gives us a bounded, deterministic eviction order.
        tx.run(sql`DELETE FROM ${derivedText} WHERE rowid IN (
          SELECT rowid FROM ${derivedText} ORDER BY expires_at, rowid
          LIMIT max(0, (SELECT count(*) FROM ${derivedText}) - ${maxEntries})
        )`);
      });
      return true;
    } finally {
      plain.fill(0);
    }
  }
  return {
    read,
    save,
    purge,
    remove(group: string, ids?: readonly string[]) {
      if (retired || ids?.length === 0) return;
      db.delete(derivedText)
        .where(
          and(
            inArray(derivedText.conversation, lineage(group).map(digest)),
            ids && inArray(derivedText.message, ids.map(digest)),
          ),
        )
        .run();
    },
    forget(source: TextSource, variant: Variant) {
      if (!retired)
        db.delete(derivedText)
          .where(
            inArray(
              derivedText.id,
              lineage(source.group).map((group) =>
                rowId(group, source.id, variant),
              ),
            ),
          )
          .run();
    },
    clearTranslations() {
      if (!retired)
        db.delete(derivedText).where(eq(derivedText.kind, "translation")).run();
    },
    retire() {
      retired = true;
      key.fill(0);
    },
  };
}

export type DerivedTextCache = ReturnType<typeof createDerivedTextCache>;
