import type { callHistory } from "@/db/schema";

type Recent = Pick<
  typeof callHistory.$inferSelect,
  "peerKey" | "groupId" | "participantKeys"
>;

export function recentCallDestination(entry: Recent, chatsEnabled: boolean) {
  if (entry.groupId && chatsEnabled) {
    return { kind: "group", group: entry.groupId } as const;
  }
  if (entry.groupId || entry.participantKeys.length > 1) {
    return {
      kind: "participants",
      keys: [...new Set([entry.peerKey, ...entry.participantKeys])],
    } as const;
  }
  return { kind: "direct", peer: entry.peerKey } as const;
}
