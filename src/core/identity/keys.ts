import { publicKeySchema } from "./public-key";
import { decodeIdentityReference } from "../marmot/identity-reference";
import { npubEncode } from "nostr-tools/nip19";
import { isPublicRelayAddress, secureRelays } from "../nostr/relays";

export function parsePublicKey(input: string): string | null {
  return parsePublicIdentity(input)?.key ?? null;
}

export function parsePublicIdentity(
  input: string,
): { key: string; relays: string[] } | null {
  const value = input
    .trim()
    .replace(/^marmot:\/\/profile\//iu, "")
    .replace(/^nostr:/iu, "nostr:");
  // Already-normalized keys are ubiquitous in internal routes.
  const hex = value.toLowerCase();
  if (publicKeySchema.safeParse(hex).success) return { key: hex, relays: [] };
  if (value.length > 1030 || !/^(?:nostr:)?(?:npub|nprofile)1/iu.test(value))
    return null;
  const decoded = decodeIdentityReference(value);
  if (!decoded || !publicKeySchema.safeParse(decoded.key).success) return null;
  return {
    key: decoded.key,
    relays: secureRelays(decoded.relays)
      .filter(isPublicRelayAddress)
      .slice(0, 3),
  };
}

export const toNpub = npubEncode;
