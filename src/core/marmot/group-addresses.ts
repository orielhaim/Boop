import { parsePublicKey } from "../identity/keys";

/** Validate the complete paste before changing either membership or admin selection. */
export function groupAddresses(
  input: string,
  {
    members,
    self,
    blocked,
    excluded,
  }: {
    members: readonly string[];
    self: string;
    blocked: (key: string) => boolean;
    excluded?: ReadonlySet<string>;
  },
) {
  const addresses = input
    .trim()
    .split(/[\s,]+/u)
    .filter(Boolean);
  if (!addresses.length) return { error: "invalidAddress", index: 1 } as const;
  const keys = new Set(members);
  for (const [i, address] of addresses.entries()) {
    const key = parsePublicKey(address);
    const index = i + 1;
    if (!key) return { error: "invalidAddress", index } as const;
    if (key === self) return { error: "ownAddress", index } as const;
    if (blocked(key)) return { error: "unavailable", index } as const;
    if (excluded?.has(key)) return { error: "alreadyMember", index } as const;
    keys.add(key);
  }
  return { keys: [...keys] };
}
