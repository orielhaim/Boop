import { externalTreeInvite, sameTreeOffer } from "@/core/marmot/external-tree";
import { expect, test } from "bun:test";
import {
  messageContent,
  socialReference,
  plainMessageText,
  quoteText,
} from "../src/core/marmot/message-content";
import {
  acceptedAttachments,
  canForwardMessage,
  delivery,
  message,
  messageReactions,
} from "../src/core/marmot/message-projection";
import { mergeRows, windowDelta } from "../src/core/marmot/window-projection";
import {
  contactIdentity,
  contactText,
  contactPrefix,
} from "@/core/marmot/contact-share";
import { presentChatPreview } from "@/core/marmot/chat-preview";
import { createMarmotViewport } from "@/core/marmot/viewport";
import { toNpub } from "@/core/identity/keys";

const text = (value: string) => ({ kind: "text", text: value });

test("reaction pills preserve native totals, reflect the viewer outside a sample and settle once", () => {
  const who = "viewer";
  const change = { emoji: "🎈", remove: false };
  const reaction = { emoji: "🎈", count: 24, users: ["peer"], own: true };
  const projected = [{ emoji: "🎈", count: 24, userIds: ["peer", who] }];
  expect(messageReactions([reaction], who)).toEqual(projected);
  expect(messageReactions([reaction], who, change)).toEqual(projected);
  expect(
    messageReactions([{ ...reaction, count: 23, own: false }], who, change),
  ).toEqual(projected);
  expect(messageReactions([], who, change)).toEqual([
    { emoji: "🎈", count: 1, userIds: [who] },
  ]);
  expect(
    messageReactions([{ ...reaction, count: 1, users: [who] }], who, {
      ...change,
      remove: true,
    }),
  ).toEqual([]);
  expect(
    messageReactions([reaction], who, { ...change, remove: true }),
  ).toEqual([{ emoji: "🎈", count: 23, userIds: ["peer"] }]);
  expect(reaction.users).toEqual(["peer"]);
});
const content = {
  truncated: false,
  blocks: [
    {
      kind: "paragraph",
      children: [
        { kind: "bold", children: [text("Hi ")] },
        { kind: "nostr", text: "npub1reference", target: null },
        text(" "),
        {
          kind: "link",
          linkVerdict: {
            kind: "external",
            url: "https://example.org/",
            displayHost: { ascii: "example.org", unicode: "example.org" },
            confirmationReasons: [],
          },
          children: [text("docs")],
        },
        text(" "),
        { kind: "code", text: "@npub1reference" },
      ],
    },
  ],
};
const wireMessage = {
  id: "opaque-message",
  token: "device-local-token",
  sender: "sender",
  text: "raw copy and translation input",
  content,
  sentAt: 1_730_000_000,
  retentionSeconds: "18446744073709551615",
  eventKind: 1111,
  replyTo: "thread-parent",
  thread: { root: "thread-root", parent: "thread-parent" },
  mentions: ["authoritative-account-reference"],
  reactions: [
    { emoji: "👍", users: ["first", "second"], own: true, count: 32 },
  ],
  attachments: [],
  edited: false,
  deleted: false,
  deletionSource: "unknown",
  recipientConfirmed: false,
  historyImport: "backup",
};

const publicKey =
  "79be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798";
const body = contactText(publicKey);
const share = { ...wireMessage, eventKind: 9, text: body };

test("forwarding refuses polls even when projected on an ordinary message or selected in a batch", () => {
  const poll = {
    question: "Pick one",
    multiple: false,
    open: true,
    participants: 1,
    selected: ["b"],
    options: [
      { id: "a", name: "No", votes: 0 },
      { id: "b", name: "Yes", votes: 1 },
    ],
  };
  const text = message.parse(wireMessage);
  expect(canForwardMessage(text)).toBe(true);
  expect(canForwardMessage(message.parse(share))).toBe(true);
  for (const change of [
    { poll },
    { eventKind: 1068 },
    { eventKind: 1068, poll },
    { deleted: true },
    { invalidationStatus: "unavailable" },
    { expiresAt: 1 },
  ])
    expect(
      [text, message.parse({ ...wireMessage, ...change })].every(
        canForwardMessage,
      ),
    ).toBe(false);
});

test("a spoiler only covers its own authenticated image slot", () => {
  const projected = message.parse({
    ...wireMessage,
    attachments: ["image/jpeg", "application/pdf", "image/png"].map(
      (type, index) => ({
        type,
        index,
        outcome: "accepted",
        name: "upload",
        metadata: ["200", "", "", index === 2 ? "file" : "spoiler"],
      }),
    ),
  });
  expect(
    acceptedAttachments(projected).map((item) => Boolean(item.spoiler)),
  ).toEqual([true, false, false]);
});

test("only an exact, valid public contact reference is eligible for a card", () => {
  expect(body).toBe(
    "👤 nostr:npub10xlxvlhemja6c4dqv22uapctqupfhlxm9h8z3k2e72q4k9hcz7vqpkge6d",
  );
  expect(contactIdentity(body)).toBe(publicKey);
  for (const invalid of [
    "nostr:" + toNpub(publicKey),
    "Hi " + body,
    body + " ",
    body + "\n",
    body + body,
    body.slice(0, -1) + "a",
    contactPrefix + toNpub("0".repeat(64)),
    contactPrefix + publicKey,
    body.replace("npub1", "nsec1"),
  ])
    expect(contactIdentity(invalid)).toBeUndefined();
  for (const change of [
    { deleted: true },
    { edited: true },
    { eventKind: 1111 },
    { invalidationStatus: "rejected" },
    {
      attachments: [{ outcome: "rejected", index: 0, reason: "missing_field" }],
    },
  ])
    expect(
      message.parse({ ...share, ...change }).sharedContact,
    ).toBeUndefined();
});

test("contact cards use the same identity in inbox, linked, backup and quote projections", () => {
  for (const historyImport of ["device", "backup", null]) {
    const row = message.parse({ ...share, historyImport, replyPreview: share });
    expect(row.sharedContact).toBe(publicKey);
    expect(row.replyPreview?.sharedContact).toBe(publicKey);
    expect(row.text).toBe(body);
  }
  const preview = { id: "contact", sender: "alice", kind: 9, text: body };
  expect(presentChatPreview(preview)).toEqual({
    kind: "activity",
    icon: "person",
    label: "messages:chatPreview.contact",
  });
  expect(presentChatPreview({ ...preview, deleted: true })).toMatchObject({
    icon: "trash",
  });
  expect(presentChatPreview({ ...preview, text: "See " + body })).toMatchObject(
    { kind: "text" },
  );
});

test("contact privacy checks both identities and the live viewport independently of translation", () => {
  let active = true;
  let valid = true;
  const blocked = new Set<string>();
  const viewport = createMarmotViewport(
    "self",
    () => active,
    (key) => blocked.has(key),
  );
  const chat = viewport.open("chat", () => valid);
  const row = message.parse(share);
  const allowed = () => viewport.authorizeContact("chat", row.id, publicKey);
  const visible = () => viewport.isContactVisible("chat", row.id, publicKey);
  expect(visible()).toBeFalse();
  expect(allowed()).toBeFalse();
  chat.update([row]);
  expect(allowed()).toBeTrue();
  expect(visible()).toBeTrue();
  expect(viewport.isContactVisible("chat", row.id, row.sender)).toBeFalse();
  expect(viewport.incomingText(row.id)).toBeUndefined();
  expect(viewport.authorizeContact("other", row.id, publicKey)).toBeFalse();
  for (const key of [row.sender, publicKey]) {
    blocked.add(key);
    expect(allowed()).toBeFalse();
    blocked.clear();
  }
  active = false;
  expect(allowed()).toBeFalse();
  active = true;
  valid = false;
  expect(allowed()).toBeFalse();
  valid = true;
  for (const change of [
    { deleted: true },
    { expiresAt: 1 },
    { invalidationStatus: "invalid" },
    { sharedContact: undefined },
  ]) {
    chat.update([{ ...row, ...change }]);
    expect(allowed()).toBeFalse();
  }
  chat.update([row]);
  chat.close();
  expect(visible()).toBeFalse();
  expect(allowed()).toBeFalse();
});

test("inline timestamps are limited to unmodified text without previews", () => {
  const plain = messageContent.parse({
    truncated: false,
    blocks: [{ kind: "paragraph", children: [text("שלום")] }],
  });
  expect(plainMessageText("שלום", plain)).toBeTrue();
  expect(plainMessageText("🦉")).toBeTrue();
  expect(plainMessageText("translated", plain)).toBeFalse();
  expect(plainMessageText("שלום", { ...plain, truncated: true })).toBeFalse();
  expect(plainMessageText("Hi", messageContent.parse(content))).toBeFalse();
  for (const body of [
    "",
    "see HTTPS://example.org",
    "nostr:note1abc",
    "blossom:abcd",
    "magnet:?xt=urn:test",
  ]) {
    expect(plainMessageText(body)).toBeFalse();
  }
});

test("prepared reply text uses only native mention and formatting nodes", () => {
  const doc = messageContent.parse(content);
  const aliases = new Map([["npub1reference", "Ada"]]);
  expect(quoteText(doc, "raw", aliases)).toBe("Hi @Ada docs @npub1reference");
  expect(quoteText({ ...doc, truncated: true }, "complete raw", aliases)).toBe(
    "complete raw",
  );
});

test("keeps independent conversation semantics and uint64 retention", () => {
  const row = message.parse({
    ...wireMessage,
    replyPreview: {
      id: "thread-parent",
      sender: "author",
      text: "",
      eventKind: 9,
      content,
      deleted: true,
      deletionSource: "admin",
      mentions: [],
    },
  });
  expect(row.retentionSeconds).toBe("18446744073709551615");
  expect(row.thread).toEqual({ root: "thread-root", parent: "thread-parent" });
  expect(row.replyPreview?.deletionSource).toBe("admin");
  expect(row.reactions[0]?.count).toBe(32);
  expect(row.reactions[0]?.users).toEqual(["first", "second"]);
  expect(row.historyImport).toBe("backup");
  expect(row.token).toBe("device-local-token");
});

test("delivery derives from evidence and preserves native failure reasons", () => {
  const pending = message.parse(wireMessage);
  const received = message.parse({ ...wireMessage, recipientConfirmed: true });
  const published = message.parse({ ...wireMessage, sourceId: "source-event" });
  const failed = message.parse({
    ...wireMessage,
    sourceId: "source-event",
    invalidationStatus: "losing_branch",
  });
  expect(delivery(pending)).toBe("pending");
  expect(delivery(received)).toBe("received");
  expect(received.sourceId).toBeUndefined();
  expect(delivery(published)).toBe("published");
  expect(delivery(failed)).toBe("failed");
  expect(failed.invalidationStatus).toBe("losing_branch");
});

test("keeps attachment indices and rejects only unavailable siblings", () => {
  const row = message.parse({
    ...wireMessage,
    attachments: [
      {
        outcome: "accepted",
        index: 0,
        name: "voice",
        type: "audio/ogg",
        metadata: ["13", "3.5", "0,15,31,90", "voice"],
      },
      { outcome: "rejected", index: 1, reason: "unsupported_format" },
      {
        outcome: "accepted",
        index: 2,
        name: "video",
        type: "video/mp4",
        metadata: ["9007199254740992", "Infinity", "", "round"],
      },
    ],
  });
  expect(row.attachments.map(({ outcome, index }) => [outcome, index])).toEqual(
    [
      ["accepted", 0],
      ["rejected", 1],
      ["accepted", 2],
    ],
  );
  const [voice, video] = acceptedAttachments(row);
  expect(voice).toMatchObject({
    size: 13,
    duration: 3.5,
    waveform: [0, 15, 31],
    voice: true,
  });
  expect(video).toMatchObject({
    size: undefined,
    duration: undefined,
    round: true,
  });
});

test("a delta parses only replaced rows and refuses missing or duplicate IDs", () => {
  const row = message.parse(wireMessage);
  const delta = windowDelta.parse({
    field: "messages",
    base: "9007199254740992",
    metadata: {
      generation: "opaque-window",
      sequence: "9007199254740993",
      hasMoreBefore: true,
      hasMoreAfter: false,
    },
    order: [row.id, "new"],
    changed: [{ ...wireMessage, id: "new", token: null }],
  });
  const next = mergeRows([row], delta, message);
  expect(next[0]).toBe(row);
  expect(next[1]?.token).toBeNull();
  expect(mergeRows(next, { ...delta, changed: [] }, message)).toBe(next);
  expect(() =>
    mergeRows([row], { ...delta, order: ["missing"] }, message),
  ).toThrow("InvalidWindowProjection");
  expect(() =>
    mergeRows([row], { ...delta, order: [row.id, row.id] }, message),
  ).toThrow("InvalidWindowProjection");
});

test("Social previews only follow native references in active Markdown", () => {
  const id = "1".repeat(64);
  const event = { kind: "event" as const, id };
  const mention = { kind: "nostr", text: "note1example", target: event };
  const inert = {
    kind: "link",
    linkVerdict: { kind: "inert" },
    children: [mention],
  };
  const link = {
    kind: "link",
    linkVerdict: { kind: "inApp", url: "nostr:note1example", target: event },
    children: [],
  };
  const parse = (blocks: unknown[], truncated = false) =>
    messageContent.parse({ truncated, blocks });
  expect(
    socialReference(
      parse([inert, { kind: "code", text: "nostr:note1example" }]),
    ),
  ).toBeNull();
  expect(socialReference(parse([mention], true))).toBeNull();
  expect(socialReference(parse([link]))).toEqual(event);
  expect(socialReference(parse([mention]))).toEqual(event);
});

test("ratchet-tree consent is limited to the exact displayed offer", () => {
  const original = externalTreeInvite.parse({
    deliveryId: "d1",
    transportSender: "sender",
    unverifiedGroupId: "g1",
    unverifiedGroupName: "Planning",
    unverifiedGroupDescription: "Project",
    externalHosts: [
      { ascii: "files.example.org", unicode: "files.example.org" },
    ],
    blobSize: 3000,
    receivedAt: 2000,
    availableUntil: 3000,
  });
  expect(sameTreeOffer(original, structuredClone(original))).toBe(true);
  for (const change of [
    { deliveryId: "other" },
    { transportSender: "other" },
    { unverifiedGroupId: "other" },
    { unverifiedGroupName: "other" },
    { unverifiedGroupDescription: "other" },
    { blobSize: 3001 },
    { receivedAt: 2001 },
    { availableUntil: 3001 },
    { externalHosts: [] },
    {
      externalHosts: [
        { ascii: "new.example.org", unicode: "files.example.org" },
      ],
    },
    { externalHosts: [...original.externalHosts, ...original.externalHosts] },
  ])
    expect(sameTreeOffer(original, { ...original, ...change })).toBe(false);
  expect(
    externalTreeInvite.safeParse({
      ...original,
      availableUntil: Number.MAX_SAFE_INTEGER,
    }).success,
  ).toBe(false);
});
