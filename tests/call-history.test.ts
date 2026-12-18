import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { drizzle } from "drizzle-orm/bun-sqlite";
import {
  callHistoryRows,
  recentCallDestination,
} from "../src/core/calling/history";
import { createCallHistory } from "../src/db/call-history";
import { saveCallRecord } from "../src/db/queries";
import * as schema from "../src/db/schema";
import { initializeTestDatabase } from "./db-fixture";

test("a group recent retains its original group, never silently dialing an individual", () => {
  using sqlite = new Database(":memory:");
  initializeTestDatabase(sqlite);
  const db = drizzle(sqlite, { schema });
  const history = createCallHistory(db);
  const record = {
    id: "call",
    peerKey: "a",
    startedAt: 1,
    direction: "incoming",
    outcome: "missed",
  } as const;
  saveCallRecord(db, { ...record, groupId: "abc123", participantKeys: ["a"] });
  const [group] = history.snapshot();
  expect(recentCallDestination(group, true)).toEqual({
    kind: "group",
    group: "abc123",
  });
  expect(recentCallDestination(group, false)).toEqual({
    kind: "participants",
    keys: ["a"],
  });
  saveCallRecord(db, {
    ...record,
    invitationIds: ["new"],
    participantKeys: ["b"],
  });
  history.invalidate();
  expect(history.snapshot()[0].groupId).toBe("abc123");
  const conference = { ...history.snapshot()[0], groupId: null };
  expect(recentCallDestination(conference, true)).toEqual({
    kind: "participants",
    keys: ["a", "b"],
  });
  expect(
    recentCallDestination({ ...conference, participantKeys: ["a"] }, false),
  ).toEqual({ kind: "direct", peer: "a" });
});

test("recents and profile headers have populated first snapshots, indexed lookups and bounded queries", () => {
  using sqlite = new Database(":memory:");
  initializeTestDatabase(sqlite);
  const db = drizzle(sqlite, { schema });
  const history = createCallHistory(db);
  for (let index = 0; index < 110; index++) {
    saveCallRecord(db, {
      id: String(index),
      peerKey: index < 10 ? "a" : "b",
      direction: "outgoing",
      startedAt: index,
      outcome: "completed",
    });
  }
  expect(history.snapshot().length).toBe(100);
  const rows = history.snapshot("a");
  expect(rows.map((row) => row.startedAt)).toEqual([9, 8, 7]);
  expect(history.snapshot("a")).toBe(rows);
  expect(
    JSON.stringify(
      sqlite
        .query(
          "EXPLAIN QUERY PLAN SELECT * FROM call_history WHERE peer_key=? ORDER BY started_at DESC LIMIT 3",
        )
        .all("a"),
    ),
  ).toContain("call_history_peer_recent");
  let changes = 0;
  const stop = history.subscribe("a", () => changes++);
  sqlite.run("DELETE FROM call_history");
  history.invalidate();
  expect(changes).toBe(1);
  expect(history.snapshot("a")).toEqual([]);
  stop();
  history.retire();
  sqlite.close();
  expect(history.snapshot()).toEqual([]);
});

test("call sections respect local midnight, retain row identity, and regroup filtered history", () => {
  const calls = [
    new Date(2026, 4, 2, 12),
    new Date(2026, 4, 2, 0, 0),
    new Date(2026, 4, 1, 23, 59),
  ].map((time) => ({ startedAt: time.getTime() }));
  const rows = callHistoryRows(calls);
  expect(rows[0].entry).toBe(calls[0]);
  expect(rows.map(({ first, last }) => [first, last])).toEqual([
    [true, false],
    [false, true],
    [true, true],
  ]);
  expect(
    callHistoryRows(calls.slice(1)).every(({ first, last }) => first && last),
  ).toBeTrue();
  expect(callHistoryRows([])).toEqual([]);
});
