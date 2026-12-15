import { expect, test } from "bun:test";
import { backupKind, readIdentityBackup } from "../src/core/identity/backup";

test("a picker read that loses access is wiped and closed before any secret is decoded", async () => {
  let live = true;
  let closed = 0;
  const read = Promise.withResolvers<Uint8Array>();
  const file = {
    open: () => ({
      readBytes(count: number) {
        expect(count).toBe(513);
        return read.promise;
      },
      close() {
        closed++;
      },
    }),
  };
  const reading = readIdentityBackup(file, () => live);
  live = false;
  const buffer = new Uint8Array([255, 1, 2]);
  read.resolve(buffer);
  expect(await reading).toBeUndefined();
  expect([...buffer]).toEqual([0, 0, 0]);
  expect(closed).toBe(1);
  expect(await readIdentityBackup(file, () => false)).toBeUndefined();
  expect(closed).toBe(1);
});

test("only nonempty UTF-8 backup files up to 512 bytes are read and every buffer is wiped", async () => {
  for (const bytes of [
    new Uint8Array(),
    new Uint8Array([0xff]),
    new Uint8Array(513).fill(1),
    new Uint8Array(512).fill(65),
  ]) {
    let closed = false;
    const reading = readIdentityBackup(
      {
        open: () => ({
          readBytes: async () => bytes,
          close: () => {
            closed = true;
          },
        }),
      },
      () => true,
    );
    if (bytes.length === 512) expect(await reading).toBe("A".repeat(512));
    else await expect(reading).rejects.toThrow();
    expect(bytes.every((value) => value === 0)).toBe(true);
    expect(closed).toBe(true);
  }
  expect(backupKind(" nostr:NCRYPTSEC1fixture ")).toBe("encrypted");
  expect(backupKind("nsec1fixture")).toBe("raw");
});
