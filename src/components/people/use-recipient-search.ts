import { useMemo, useSyncExternalStore } from "react";
import { parsePublicKey } from "@/core/identity/keys";
import {
  availableContacts,
  matchesContact,
} from "@/core/profiles/contact-search";
import { useDirectorySearch } from "@/core/profiles/use-directory-search";
import { useContactDirectory } from "@/db/contacts";
import { useLocal } from "@/services/local-context";

export function useRecipientSearch(address: string, remote: boolean) {
  const { identity, profiles, privacy } = useLocal();
  const blocks = useSyncExternalStore(
    privacy.blocks.subscribe,
    privacy.blocks.snapshot,
  );
  const { all, byKey } = useContactDirectory();
  const { current, exactKey } = useDirectorySearch(address, remote);
  const term = address.trim().toLowerCase();
  const parsed = useMemo(() => parsePublicKey(address), [address]);
  const exact = exactKey ?? parsed;
  const local = useMemo(
    () =>
      blocks.status === "ready"
        ? availableContacts(all, blocks.keys, identity.publicKey)
        : [],
    [all, blocks, identity.publicKey],
  );
  const matches = useMemo(
    () =>
      exact
        ? []
        : local
            .filter(
              (row) =>
                !term ||
                matchesContact(row, term, profiles.profile(row.publicKey)),
            )
            .map((row) => row.publicKey),
    [exact, local, profiles, term],
  );
  const results = exact
    ? exact !== identity.publicKey &&
      blocks.status === "ready" &&
      !blocks.keys.has(exact)
      ? [exact]
      : []
    : [
        ...new Set([
          ...matches,
          ...(current?.keys.filter((key) => key !== identity.publicKey) ?? []),
        ]),
      ];

  return {
    current,
    term,
    byKey,
    exact,
    results,
    unavailable: !!exact && blocks.status === "ready" && blocks.keys.has(exact),
  };
}
