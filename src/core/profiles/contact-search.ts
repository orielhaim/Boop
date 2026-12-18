import { toNpub } from "../identity/keys";

type Contact = { name: string; publicKey: string };
type Profile = { name?: string | null; nip05?: string | null };

// The directory reuses unchanged rows. Dropping a row also releases its encoded address.
const addresses = new WeakMap<Contact, string>();

export function availableContacts<T extends Contact & { favorite: boolean }>(
  contacts: readonly T[],
  blocked: ReadonlySet<string>,
  self?: string,
) {
  return contacts
    .filter((row) => row.publicKey !== self && !blocked.has(row.publicKey))
    .sort(
      (a, b) =>
        Number(b.favorite) - Number(a.favorite) || a.name.localeCompare(b.name),
    );
}

export function matchesContact(row: Contact, term: string, profile?: Profile) {
  if (
    !term ||
    row.name.toLowerCase().includes(term) ||
    row.publicKey.includes(term) ||
    profile?.name?.toLowerCase().includes(term) ||
    profile?.nip05?.toLowerCase().includes(term)
  )
    return true;
  if (!/^[a-z0-9]+$/.test(term)) return false;
  let address = addresses.get(row);
  if (!address) {
    address = toNpub(row.publicKey);
    addresses.set(row, address);
  }
  return address.includes(term);
}
