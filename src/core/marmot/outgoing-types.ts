import { z } from "zod";
import type { MarmotUpload } from "./native";

const opaqueId = z.string().min(1).max(256);
const publicKey = z.string().regex(/^[0-9a-f]{64}$/i);
const attachment = z.object({
  file: z.object({
    name: z.string(),
    type: z.string(),
    dimensions: z.string().optional(),
    thumbhash: z.string().optional(),
    duration: z.string().optional(),
    waveform: z.string().optional(),
    presentation: z.enum(["voice", "round"]).optional(),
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
    kind: z.literal("text"),
    text: z.string().min(1),
    reply: replySchema,
  }),
  z.object({
    kind: z.literal("special"),
    eventKind: z.union([z.literal(24881), z.literal(24883)]),
    body: z.string().min(1),
    reply: replySchema,
  }),
  z.object({
    kind: z.literal("later"),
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
    reply: z.null(),
  }),
  z.object({
    kind: z.literal("media"),
    files: z.array(attachment).min(1).max(64),
    caption: z.string().nullable(),
    reply: replySchema,
  }),
  z.object({
    kind: z.literal("draft"),
    sizes: z.array(z.number().int().positive()).min(1).max(64),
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
  attempts: z.number().int().nonnegative(),
  retryAt: z.number().int().nonnegative(),
  failure: z.enum(["rejected", "blocked", "invalid", "unavailable"]).optional(),
});

export type StagedOutgoingFile = z.infer<typeof attachment>;
export type OutgoingRecord = z.infer<typeof outgoingRecord>;
type Request = OutgoingRecord["request"];
type LegacyInput = Extract<Request, { kind: "later" | "draft" }> & {
  token?: string;
};
export type OutgoingInput = (
  | (Exclude<Request, { kind: "media" | "later" | "draft" }> & {
      token?: never;
    })
  | LegacyInput
  | (Omit<Extract<Request, { kind: "media" }>, "files"> & {
      files: MarmotUpload[];
      token?: never;
    })
) & { peer?: string; sourcePeer?: string };

export function outgoingReplyId(reply: z.infer<typeof replySchema>) {
  return typeof reply === "string" ? reply : (reply?.id ?? null);
}
