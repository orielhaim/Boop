import { describe, expect, test } from "bun:test";
import {
  type SocialPost,
  type SocialSnapshot,
  type SocialUpdate,
} from "@/core/social/native";
import { applySocialUpdate } from "@/core/social/projection";

const post = (id: string, text: string): SocialPost => ({
  id: id.repeat(64),
  kind: "note",
  createdAt: "1",
  title: null,
  text,
  contentWarning: null,
  author: { publicKey: "a".repeat(64), name: "Alice", displayName: null },
  visibility: "visible",
});

const initial: SocialSnapshot = {
  revision: { generation: "2", sequence: "8" },
  info: {
    anchor: null,
    previousCached: false,
    nextCached: false,
    sync: "local",
    pending: { count: 0, more: false, eligibilityChanged: false },
  },
  posts: [post("1", "older"), post("2", "middle")],
};

describe("Social window updates", () => {
  test("applies the SDK's order, removals and replacements", () => {
    const newest = post("3", "newest");
    const replacement = post("2", "edited");
    const update: SocialUpdate = {
      kind: "delta",
      delta: {
        revision: { generation: "2", sequence: "9" },
        previousSequence: "8",
        info: { ...initial.info, sync: "current" },
        upserted: [newest, replacement],
        removed: [post("1", "older").id],
        order: [newest.id, replacement.id],
      },
    };
    const applied = applySocialUpdate(initial, update);
    expect(applied?.posts.map((row) => row.text)).toEqual(["newest", "edited"]);
    expect(applied?.info.sync).toBe("current");
    expect(applied?.revision.sequence).toBe("9");
  });

  test("requires a snapshot when the revision chain breaks", () => {
    const update: SocialUpdate = {
      kind: "delta",
      delta: {
        revision: { generation: "2", sequence: "10" },
        previousSequence: "9",
        info: null,
        upserted: [],
        removed: [],
        order: null,
      },
    };
    expect(applySocialUpdate(initial, update)).toBeNull();
    expect(
      applySocialUpdate(initial, { kind: "snapshot", snapshot: initial }),
    ).toEqual(initial);
  });

  test("rejects stale generations and non-advancing deltas", () => {
    const base: SocialUpdate = {
      kind: "delta",
      delta: {
        revision: { generation: "3", sequence: "9" },
        previousSequence: "8",
        info: null,
        upserted: [],
        removed: [],
        order: null,
      },
    };
    expect(applySocialUpdate(initial, base)).toBeNull();
    if (base.kind !== "delta") return;
    expect(
      applySocialUpdate(initial, {
        kind: "delta",
        delta: { ...base.delta, revision: { generation: "2", sequence: "8" } },
      }),
    ).toBeNull();
    expect(
      applySocialUpdate(initial, {
        kind: "delta",
        delta: {
          ...base.delta,
          revision: { generation: "2", sequence: "9" },
          order: ["f".repeat(64)],
        },
      }),
    ).toBeNull();
  });
});
