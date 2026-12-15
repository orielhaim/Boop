type Row = {
  id: string;
  kind: string;
  membership: string;
  invited: boolean;
  updatedAt: number;
};
const batchSize = 16;

/** Use the window's structural sharing, never an ID-only cache of membership. */
export function createSharedGroupLookup(
  owner: string,
  peer: string,
  read: (ids: string[]) => Promise<Record<string, string[]>>,
) {
  const known = new WeakMap<Row, boolean>();
  return async function lookup<T extends Row>(
    rows: readonly T[],
    current: () => boolean,
  ) {
    const unique = new Map<string, T>();
    for (const row of rows) {
      if (row.kind === "group" && row.membership === "member" && !row.invited)
        unique.set(row.id, row);
    }
    const candidates = [...unique.values()];
    const missing = candidates.filter((row) => !known.has(row));
    for (let offset = 0; offset < missing.length; offset += batchSize) {
      if (!current()) return;
      const batch = missing.slice(offset, offset + batchSize);
      const members = await read(batch.map((row) => row.id));
      if (!current()) return;
      for (const row of batch) {
        const keys = members[row.id];
        if (!keys) throw new Error("IncompleteGroupRoster");
        known.set(row, keys.includes(owner) && keys.includes(peer));
      }
    }
    if (!current()) return;
    return candidates
      .filter((row) => known.get(row))
      .sort((a, b) => b.updatedAt - a.updatedAt);
  };
}
