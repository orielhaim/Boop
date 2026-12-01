import { decode } from "nostr-tools/nip19";
import type { SocialTarget } from "./wire";

export type DecodedNostrReference =
  | { kind: "post"; target: SocialTarget }
  | { kind: "profile"; publicKey: string };

export function decodeNostrReference(
  value: string,
): DecodedNostrReference | undefined {
  const identifier = value.trim().replace(/^nostr:/iu, "");
  if (/^[0-9a-f]{64}$/iu.test(identifier)) {
    return {
      kind: "post",
      target: { kind: "event", id: identifier.toLowerCase() },
    };
  }
  if (identifier.length > 2048) return;
  try {
    const decoded = decode(identifier);
    switch (decoded.type) {
      case "note":
        return { kind: "post", target: { kind: "event", id: decoded.data } };
      case "nevent":
        return { kind: "post", target: { kind: "event", id: decoded.data.id } };
      case "naddr":
        return {
          kind: "post",
          target: {
            kind: "address",
            coordinate: `${decoded.data.kind}:${decoded.data.pubkey}:${decoded.data.identifier}`,
          },
        };
      case "npub":
        return { kind: "profile", publicKey: decoded.data };
      case "nprofile":
        return { kind: "profile", publicKey: decoded.data.pubkey };
      default:
        return;
    }
  } catch {
    return;
  }
}
