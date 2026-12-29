import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import { drizzle } from "drizzle-orm/bun-sqlite";
import {
  createConversationIds,
  watchConversationIds,
} from "@/core/marmot/conversation-ids";
import { createChatPreferences } from "@/core/marmot/chat-preferences";
import { createCallHistory } from "@/db/call-history";
import { createDerivedTextCache } from "@/db/derived-text";
import { preference, saveCallRecord } from "@/db/queries";
import * as schema from "@/db/schema";
import { initializeTestDatabase } from "./db-fixture";

test("only complete stitched chains can change a conversation key", () => {
  const ids = createConversationIds();
  expect(ids.replace({})).toBe(false);
  expect(ids.replace({ bb: "cc", aa: "bb", dd: "ee" })).toBe(true);
  expect(ids.replace({ dd: "ee", aa: "bb", bb: "cc" })).toBe(false);
  for (const hop of ["aa", "bb", "cc"]) {
    expect(ids.stable(hop)).toBe("aa");
    expect(ids.current(hop)).toBe("cc");
  }
  expect(ids.stable("ee")).toBe("dd");
  expect(ids.current("ff")).toBe("ff");
  for (const invalid of [
    { aa: "aa" },
    { aa: "bb", bb: "aa" },
    { aa: "cc", bb: "cc" },
    { aa: "pending" },
  ]) {
    expect(() => ids.replace(invalid)).toThrow();
    expect(ids.current("aa")).toBe("cc");
  }
  expect(() =>
    ids.replace({ aa: "dd" }, () => {
      throw new Error("db busy");
    }),
  ).toThrow();
  expect(ids.current("aa")).toBe("cc");
  expect(createConversationIds().stable("cc")).toBe("cc");
  expect(ids.replace({})).toBe(true);
  expect(ids.stable("cc")).toBe("cc");
});

test("out of order lineage invalidations and retired sessions discard stale snapshots", async () => {
  const reads: ((value: unknown) => void)[] = [];
  let epoch = 1;
  const installed: unknown[] = [];
  const watcher = watchConversationIds({
    allowed: () => true,
    revision: () => epoch,
    read: () => new Promise((resolve) => reads.push(resolve)),
    install: (value) => installed.push(value),
  });
  watcher.refresh();
  watcher.refresh();
  watcher.refresh();
  expect(reads.length).toBe(1);
  reads[0]({ aa: "bb" });
  await Bun.sleep(0);
  expect(installed).toEqual([]);
  expect(reads.length).toBe(2);
  reads[1]({ aa: "bb", bb: "cc" });
  await Bun.sleep(0);
  expect(installed).toEqual([{ aa: "bb", bb: "cc" }]);
  watcher.refresh();
  epoch++;
  reads[2]({});
  await Bun.sleep(0);
  watcher.refresh();
  watcher.stop();
  reads[3]({});
  await Bun.sleep(0);
  expect(installed.length).toBe(1);
});

test("a reopened account preserves local hiding, pins, playback, calls and sealed Open Later text across ReInit", () => {
  using sqlite = new Database(":memory:");
  initializeTestDatabase(sqlite);
  const db = drizzle(sqlite, { schema });
  const ids = createConversationIds();
  const prefs = createChatPreferences(db, ids.stable);
  prefs.setPin("aa", "pin", true);
  prefs.hide("aa", "hidden");
  prefs.setPin("bb", "hidden", true);
  prefs.markListened("bb", "voice");
  prefs.recordGroupCreation("aa", 10);
  prefs.recordGroupCreation("bb", 30);
  const cache = createDerivedTextCache(
    db,
    "owner",
    randomBytes(32),
    randomBytes,
    Date.now,
    ids.lineage,
  );
  const source = { group: "aa", id: "id", text: "message bytes" };
  cache.save("opened", source, "opened text");
  cache.save("opened", { ...source, group: "bb", id: "second" }, "other draft");
  saveCallRecord(db, {
    id: "c",
    groupId: "bb",
    peerKey: "user",
    direction: "incoming",
    outcome: "missed",
    startedAt: 1,
  });
  const chains = { aa: "bb", bb: "cc" };
  const seen: string[][] = [];
  const unsubscribe = prefs.subscribe(() => seen.push([...prefs.hidden("cc")]));
  ids.replace(chains, prefs.reconcileGroups);
  unsubscribe();
  expect(seen).toEqual([["hidden"]]);
  expect(prefs.hidden("cc")).toEqual(["hidden"]);
  expect(prefs.pinned("cc")).toEqual(["pin"]);
  expect(prefs.listened("cc")).toEqual(["voice"]);
  expect(prefs.groupCreatedAt("cc")).toBe(10);
  expect(preference(db, "chat.listened.bb")).toBeNull();
  expect(cache.read("opened", [{ ...source, group: "cc" }]).get("id")).toBe(
    "opened text",
  );
  expect(
    cache.read("opened", [{ ...source, group: "cc", text: "different" }]).size,
  ).toBe(0);
  expect(
    cache
      .read("opened", [{ ...source, group: "aa", id: "second" }])
      .get("second"),
  ).toBe("other draft");
  cache.remove("cc");
  expect(cache.read("opened", [source]).size).toBe(0);
  const reopened = createConversationIds();
  reopened.replace(chains);
  expect(createChatPreferences(db, reopened.stable).hidden("cc")).toEqual([
    "hidden",
  ]);
  const recent = createCallHistory(db, reopened.stable).snapshot()[0];
  expect(recent.groupId).toBe("aa");
  expect(reopened.current(recent.groupId ?? "")).toBe("cc");
});
