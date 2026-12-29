import { mock } from "bun:test";
import { decode } from "nostr-tools/nip19";

// Bun has no Expo runtime. Supply decoded NIP-19 fixtures only at the
// synchronous UniFFI boundary. Native reference tests exercise the real decoder.
mock.module("../../src/core/marmot/identity-reference", () => ({
  decodeIdentityReference(value: string) {
    try {
      const fixture = decode(value.replace(/^nostr:/u, ""));
      if (fixture.type === "npub") return { key: fixture.data, relays: [] };
      if (fixture.type === "nprofile")
        return { key: fixture.data.pubkey, relays: fixture.data.relays ?? [] };
    } catch {
      return null;
    }
    return null;
  },
}));
