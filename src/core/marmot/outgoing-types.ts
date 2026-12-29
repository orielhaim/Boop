import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex, utf8ToBytes } from "@noble/hashes/utils.js";
import { z } from "zod";
import { publicKeySchema } from "../identity/public-key";
import type { MarmotUpload } from "./native";

const opaqueId = z.string().min(1).max(256);
export const nativeSendStatus = z.union([
  z.object({ state: z.enum(["admitted", "owned"]), id: opaqueId }),
  z.object({ state: z.enum(["absent", "completed", "rejected", "refused"]) }),
]);
export type NativeSendStatus = z.infer<typeof nativeSendStatus>;

// The local token never leaves the device. A stable, domain-separated nonce
// distinguishes two deliberate identical sends in one protocol second.
export function submissionTags(token: string, reply?: string | null) {
  const nonce = bytesToHex(sha256(utf8ToBytes("boop.send.v1\0" + token)));
  const tags = [["boop-send-nonce", nonce]];
  if (reply) tags.push(["e", reply, "", "reply"]);
  return tags;
}

const publicKey = z.string().regex(/^[0-9a-f]{64}$/i);
const recipients = z.array(publicKey).min(1);
export function recipientAccounts(
  owner: string,
  members: readonly string[] | undefined,
) {
  if (!members?.includes(owner)) throw new Error("NotGroupMember");
  return recipients.parse([...new Set(members)].sort());
}

const attachment = z.object({
  file: z.object({
    name: z.string(),
    type: z.string(),
    dimensions: z.string().optional(),
    thumbhash: z.string().optional(),
    duration: z.string().optional(),
    waveform: z.string().optional(),
    presentation: z.enum(["voice", "round", "spoiler"]).optional(),
  }),
  size: z.number().int().positive(),
  key: z.string().regex(/^[0-9a-f]{64}$/),
});

const replySchema = z.union([
  opaqueId,
  z.object({ id: opaqueId, text: z.string(), author: z.string() }),
  z.null(),
]);

const request = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("contact"),
    publicKey: publicKeySchema,
    reply: replySchema,
  }),
  z.object({
    kind: z.literal("text"),
    text: z.string().min(1),
    reply: replySchema,
  }),
  z.object({
    kind: z.literal("location"),
    recipients,
    body: z.string().min(1),
    reply: replySchema,
  }),
  z.object({
    kind: z.literal("later"),
    recipients,
    text: z.string().min(1),
    requestedAt: z.number().int(),
    body: z.string().optional(),
    reply: replySchema,
  }),
  z.object({
    kind: z.literal("poll"),
    question: z.string().min(1),
    options: z.array(z.string().min(1)).min(2).max(10),
    multiple: z.boolean(),
    expiresAt: z.number().int().nullable(),
    reply: replySchema,
  }),
  z.object({
    kind: z.literal("media"),
    files: z.array(attachment).min(1).max(64),
    caption: z.string().nullable(),
    reply: replySchema,
  }),
]);

export const outgoingRecord = z.object({
  id: z.uuid(),
  token: z.uuid(),
  group: opaqueId,
  sequence: z.number().int().positive(),
  createdAt: z.number().int(),
  peer: publicKey.optional(),
  sourcePeer: publicKey.optional(),
  request,
  attempted: z.boolean(),
  admittedId: opaqueId.optional(),
  attempts: z.number().int().nonnegative(),
  retryAt: z.number().int().nonnegative(),
  failure: z
    .enum(["rejected", "refused", "blocked", "invalid", "unavailable"])
    .optional(),
});

export type StagedOutgoingFile = z.infer<typeof attachment>;
export type OutgoingRecord = z.infer<typeof outgoingRecord>;
type Request = OutgoingRecord["request"];
export type OutgoingInput = (
  | Exclude<Request, { kind: "media" | "later" }>
  | Omit<Extract<Request, { kind: "later" }>, "body">
  | (Omit<Extract<Request, { kind: "media" }>, "files"> & {
      files: MarmotUpload[];
    })
) & { peer?: string; sourcePeer?: string };

export function outgoingReplyId(reply: z.infer<typeof replySchema>) {
  return typeof reply === "string" ? reply : (reply?.id ?? null);
}
