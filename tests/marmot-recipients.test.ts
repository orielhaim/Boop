import { expect, test } from "bun:test";
import type { MarmotChatRow } from "@/core/marmot/native";
import {
  recipientDestination,
  recipientSections,
} from "@/core/marmot/recipients";

const self = "a".repeat(64);
const blocked = "b".repeat(64);
const daniel = "c".repeat(64);
const rose = "d".repeat(64);
const invited = "e".repeat(64);

const all = [self, blocked, daniel, rose, invited].map((publicKey, index) => ({
  publicKey,
  name: ["Myself", "Blocked", "Private alias", "ורד", "Request"][index]!,
  favorite: false,
  allowIncomingVideo: false,
  localAvatarFile: null,
}));
const directory = {
  all,
  byKey: new Map(all.map((row) => [row.publicKey, row])),
};
function chat(id: string, peer?: string): MarmotChatRow {
  return {
    id,
    peer,
    title: peer ? "Daniel" : "Walkers",
    lifecycle: "stable",
    membership: "member",
    kind: peer ? "direct" : "group",
    invited: false,
    pinned: false,
    muted: false,
    archived: false,
    unread: 0,
    mentioned: false,
    manualUnread: false,
    updatedAt: 1,
    previewSelection: "empty",
  };
}
test("recent chats and saved contacts are unique and exclude unsafe destinations", () => {
  const rows = [
    chat("source"),
    chat("direct", daniel),
    chat("walk"),
    chat("blocked", blocked),
    { ...chat("pending", invited), invited: true },
    { ...chat("removed"), membership: "removed" },
    { ...chat("done"), lifecycle: "disbanded" },
    chat("self", self),
  ];
  const sections = (q: string) =>
    recipientSections(rows, directory, new Set([blocked]), self, q, "source");
  expect(sections("").recent.map((row) => row.id)).toEqual(["direct", "walk"]);
  const newer = { ...chat("newest"), updatedAt: 42 };
  expect(
    recipientSections(
      [...rows, newer],
      directory,
      new Set([blocked]),
      self,
      "",
      "source",
    ).recent[0]?.id,
  ).toBe("newest");
  expect(sections("").contacts.map((row) => row.publicKey)).toEqual([rose]);
  expect(sections("alias").recent.map((row) => row.id)).toEqual(["direct"]);
  expect(sections("ורד").contacts[0]?.publicKey).toBe(rose);
  expect(sections("WALK").recent.map((row) => row.id)).toEqual(["walk"]);
});
test("recipient selection checks eligibility before creating a direct chat and again after every await", async () => {
  let allowed = true;
  let opened = 0;
  const chats: Parameters<typeof recipientDestination>[1] = {
    existingDirectConversation: async () => null,
    startDirect: async () => {
      opened++;
      return "new";
    },
    groupAccess: async (id) => ({
      id,
      membership: "member",
      lifecycle: "stable",
      encryptionStatus: "post_quantum",
      reinitialized: false,
      pendingInvitation: false,
      pendingLeave: false,
      disbanding: false,
      unrecoverable: false,
      members: [self, rose],
    }),
  };
  const choose = () =>
    recipientDestination(
      { peer: rose },
      chats,
      () => allowed,
      "original",
      true,
    );
  expect(await choose()).toEqual({ id: "new", members: [self, rose] });
  expect(opened).toBe(1);
  chats.existingDirectConversation = async () => "original";
  expect(await choose()).toBeUndefined();
  chats.existingDirectConversation = async () => {
    allowed = false;
    return null;
  };
  expect(await choose()).toBeUndefined();
  expect(opened).toBe(1);
  allowed = true;
  const access = chats.groupAccess;
  for (const lifecycle of [
    "disbanded",
    "unrecoverable",
    "reinitialized",
  ] as const) {
    chats.groupAccess = async (id) => ({ ...(await access(id)), lifecycle });
    await expect(
      recipientDestination({ group: "old" }, chats, () => allowed),
    ).rejects.toThrow("GroupNotActive");
  }
  chats.groupAccess = async (id) => ({
    ...(await access(id)),
    pendingLeave: true,
  });
  await expect(
    recipientDestination({ group: "leaving" }, chats, () => allowed),
  ).rejects.toThrow("GroupNotActive");
});
