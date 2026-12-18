import { expect, test } from "bun:test";
import { schnorr } from "@noble/curves/secp256k1.js";
import { bytesToHex } from "@noble/hashes/utils.js";
import { toNpub } from "@/core/identity/keys";
import { groupAddresses } from "@/core/marmot/group-addresses";

const [self, first, second, blocked, member] = [1, 2, 3, 4, 5].map((n) =>
  bytesToHex(schnorr.getPublicKey(new Uint8Array(32).fill(n))),
);
const selection = {
  members: [first],
  self,
  blocked: (key: string) => key === blocked,
  excluded: new Set([member]),
};

test("group address entry preserves order and deduplicates equivalent references", () => {
  expect(
    groupAddresses(` ${first},nostr:${toNpub(second)}\n${second} `, selection),
  ).toEqual({ keys: [first, second] });
});

test("group address entry rejects partial imports and reports the failing item", () => {
  for (const [key, error] of [
    [self, "ownAddress"],
    [blocked, "unavailable"],
    [member, "alreadyMember"],
    ["nsec1bad", "invalidAddress"],
  ] as const) {
    expect(groupAddresses(second + ", " + key, selection)).toEqual({
      error,
      index: 2,
    });
    expect(selection.members).toEqual([first]);
  }
  expect(groupAddresses(" , ,\n", selection)).toEqual({
    error: "invalidAddress",
    index: 1,
  });
});
