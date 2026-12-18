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

// Keep rows flat so the same virtualized list owns scrolling and avatar visibility.
export function callHistoryRows<T extends { startedAt: number }>(
  entries: readonly T[],
) {
  const days = entries.map(({ startedAt }) =>
    new Date(startedAt).toDateString(),
  );
  return entries.map((entry, i) => ({
    entry,
    first: days[i - 1] !== days[i],
    last: days[i + 1] !== days[i],
  }));
}
