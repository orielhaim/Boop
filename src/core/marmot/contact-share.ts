import { parsePublicKey, toNpub } from "../identity/keys";

// MDK's prepared text rows, reply previews and inbox don't carry arbitrary
// application tags. Keep a readable, unambiguous representation in the body.
// A standalone URI or an inline mention stays ordinary text.
export const contactPrefix = "👤 nostr:";

export function contactText(publicKey: string) {
  return contactPrefix + toNpub(publicKey);
}

export function contactIdentity(text?: string | null) {
  if (!text?.startsWith(contactPrefix)) return;
  const address = text.slice(contactPrefix.length);
  if (address.length !== 63 || !/^npub1[0-9a-z]{58}$/iu.test(address)) return;
  return parsePublicKey(address) ?? undefined;
}

// Decode once at the window boundary. Never let a new edit, deleted message
// or an attachment caption turn into an automatic profile lookup.
export function projectContact<
  T extends {
    text: string;
    eventKind: number;
    deleted: boolean;
    invalidationStatus?: string | null;
    edited?: boolean;
    attachments?: readonly unknown[];
    system?: unknown;
  },
>(row: T): T & { sharedContact?: string } {
  if (
    row.eventKind !== 9 ||
    row.deleted ||
    row.invalidationStatus ||
    row.edited ||
    row.attachments?.length ||
    row.system
  )
    return row;
  const sharedContact = contactIdentity(row.text);
  return sharedContact ? { ...row, sharedContact } : row;
}
