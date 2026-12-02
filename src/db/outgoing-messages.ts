import { gcm } from "@noble/ciphers/aes.js";
import {
  bytesToHex,
  concatBytes,
  hexToBytes,
  utf8ToBytes,
} from "@noble/hashes/utils.js";
import { eq, like } from "drizzle-orm";
import type { BaseSQLiteDatabase } from "drizzle-orm/sqlite-core";
import {
  outgoingRecord,
  type OutgoingRecord,
} from "@/core/marmot/outgoing-types";
import { outgoingMessages, settings } from "./schema";
import type * as schema from "./schema";

const retryPrefix = "marmot.outgoing-retry.";

export function purgeOutgoingMessages<Result>(
  db: BaseSQLiteDatabase<"sync", Result, typeof schema>,
) {
  db.transaction((tx) => {
    tx.delete(outgoingMessages).run();
    tx.delete(settings)
      .where(like(settings.key, `${retryPrefix}%`))
      .run();
  });
}

export function outgoingMessageStore<Result>(
  db: BaseSQLiteDatabase<"sync", Result, typeof schema>,
  account: string,
  key: Uint8Array,
  randomBytes: (count: number) => Uint8Array,
) {
  const aad = (id: string, sequence: number) =>
    utf8ToBytes(JSON.stringify(["boop.outgoing.v1", account, id, sequence]));
  const prefix = retryPrefix;
  const echoes = new Map(
    db
      .select()
      .from(settings)
      .where(like(settings.key, `${prefix}%`))
      .all()
      .map(({ key, value }) => [key.slice(prefix.length), value]),
  );
  const remember = (token: string, value: string) => ({
    key: prefix + token,
    value,
  });

  return {
    load() {
      return db
        .select()
        .from(outgoingMessages)
        .orderBy(outgoingMessages.sequence)
        .all()
        .map(({ id, sequence, sealed }) => {
          const data = hexToBytes(sealed);
          const plaintext = gcm(
            key,
            data.subarray(0, 12),
            aad(id, sequence),
          ).decrypt(data.subarray(12));
          try {
            const row = outgoingRecord.parse(
              JSON.parse(new TextDecoder().decode(plaintext)),
            );
            if (row.id !== id || row.sequence !== sequence)
              throw new Error("Outgoing message identity mismatch");
            return row;
          } finally {
            plaintext.fill(0);
          }
        });
    },
    echoId(token: string) {
      return echoes.get(token) ?? token;
    },
    save(row: OutgoingRecord, previousToken?: string) {
      const { id, sequence } = row;
      const nonce = randomBytes(12);
      const plaintext = utf8ToBytes(JSON.stringify(row));
      try {
        const sealed = bytesToHex(
          concatBytes(
            nonce,
            gcm(key, nonce, aad(id, sequence)).encrypt(plaintext),
          ),
        );
        db.transaction((tx) => {
          tx.insert(outgoingMessages)
            .values({ sequence, id, sealed })
            .onConflictDoUpdate({
              target: outgoingMessages.id,
              set: { sealed },
            })
            .run();
          if (previousToken) {
            for (const value of [
              remember(previousToken, ""),
              remember(row.token, id),
            ])
              tx.insert(settings)
                .values(value)
                .onConflictDoUpdate({
                  target: settings.key,
                  set: { value: value.value },
                })
                .run();
          }
        });
        if (previousToken) {
          echoes.set(previousToken, "");
          echoes.set(row.token, id);
        }
      } finally {
        plaintext.fill(0);
      }
    },
    remove(id: string, rejectedToken?: string) {
      db.transaction((tx) => {
        tx.delete(outgoingMessages).where(eq(outgoingMessages.id, id)).run();
        if (rejectedToken)
          tx.insert(settings)
            .values(remember(rejectedToken, ""))
            .onConflictDoUpdate({ target: settings.key, set: { value: "" } })
            .run();
      });
      if (rejectedToken) echoes.set(rejectedToken, "");
    },
  };
}
