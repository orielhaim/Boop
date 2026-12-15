import { toNpub } from "../identity/keys";

type Contact = { name: string; publicKey: string };
type Profile = { name?: string | null; nip05?: string | null };

// The directory reuses unchanged rows. Dropping a row also releases its encoded address.
const addresses = new WeakMap<Contact, string>();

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
