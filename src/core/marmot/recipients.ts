import type { MarmotChatRow, MarmotChats } from "./native";
import { availableContacts, matchesContact } from "../profiles/contact-search";
import { toNpub } from "../identity/keys";
import type { ContactDirectorySnapshot } from "@/db/contact-directory";

export type ConversationRecipient =
  { group: string; peer?: string } | { group?: undefined; peer: string };

export function recipientSections(
  chats: readonly MarmotChatRow[],
  directory: ContactDirectorySnapshot,
  blocked: ReadonlySet<string>,
  self: string,
  query: string,
  excludeGroup?: string,
) {
  const term = query.trim().toLowerCase();
  const unavailable = new Set(blocked);
  const recent = chats.filter((row) => {
    if (row.peer) unavailable.add(row.peer);
    if (
      row.id === excludeGroup ||
      row.membership !== "member" ||
      row.invited ||
      [
        "disbanded",
        "unrecoverable",
        "reinitialized",
        "left",
        "removed",
        "deleted",
      ].includes(row.lifecycle) ||
      (row.peer && (row.peer === self || blocked.has(row.peer)))
    )
      return false;
    if (!term || row.title?.toLowerCase().includes(term)) return true;
    if (!row.peer) return false;
    const person = directory.byKey.get(row.peer);
    return person
      ? matchesContact(person, term)
      : row.peer.includes(term) || toNpub(row.peer).includes(term);
  });
  recent.sort((a, b) => b.updatedAt - a.updatedAt);
  const contacts = availableContacts(directory.all, unavailable, self).filter(
    (row) => matchesContact(row, term),
  );
  return { recent, contacts };
}

/** A saved contact can be picked without having a conversation yet. Open
 * one only after selection, rechecking the session and audience at each await. */
export async function recipientDestination(
  recipient: ConversationRecipient,
  chats: Pick<
    MarmotChats,
    "existingDirectConversation" | "startDirect" | "groupAccess"
  >,
  allowed: () => boolean,
  excludeGroup?: string,
  includeMembers = false,
) {
  if (!allowed()) return;
  let id = recipient.group;
  if (id == null) {
    const peer = recipient.peer;
    if (!peer) return;
    const found = await chats.existingDirectConversation(peer);
    if (!allowed()) return;
    id = found ?? (await chats.startDirect(peer));
  }
  if (!allowed() || id === excludeGroup) return;
  const details = await chats.groupAccess(id, includeMembers);
  if (!allowed()) return;
  if (
    details.membership !== "member" ||
    details.reinitialized ||
    details.lifecycle === "reinitialized" ||
    details.lifecycle === "disbanded" ||
    details.lifecycle === "unrecoverable" ||
    details.pendingInvitation ||
    details.unrecoverable ||
    details.pendingLeave ||
    details.disbanding
  )
    throw new Error("GroupNotActive");
  return { id, members: details.members };
}
