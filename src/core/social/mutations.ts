import { z } from "zod";
import {
  socialActionJson,
  socialUploadAttachmentJson,
  type SocialSessionHandle,
} from "./native";
import { socialCall } from "./errors";
import {
  decimal,
  encodeTarget,
  hexId,
  reactionLabelSchema,
  relayCoverage,
  targetSchema,
  type SocialTarget,
} from "./wire";

const integer = z.number().int().nonnegative();
const text = z.string();
const label = text.nullable();
const attachment = z.object({
  url: text,
  mime_type: text,
  sha256: hexId,
  size: integer,
  width: integer.nullable(),
  height: integer.nullable(),
  alt: label,
});
const post = z.object({
  text,
  hashtags: z.array(text),
  mentioned_authors: z.array(text),
  sensitive: z.boolean(),
  attachments: z.array(attachment).default([]),
});
const poll = z.object({
  question: text,
  choices: z.array(z.object({ id: text, label: text })),
  multiple: z.boolean(),
  ends_at: integer.nullable(),
});
const article = z.object({
  identifier: text,
  title: text,
  summary: label,
  text,
});

const content = z
  .union([
    z.object({ Post: z.object({ post }) }),
    z.object({ Reply: z.object({ post, parent: targetSchema }) }),
    z.object({ Quote: z.object({ post, target: targetSchema }) }),
    z.object({ Poll: z.object({ poll }) }),
    z.object({ Article: z.object({ article }) }),
  ])
  .transform((value) => {
    if ("Post" in value) return { kind: "post" as const, ...value.Post };
    if ("Reply" in value) return { kind: "reply" as const, ...value.Reply };
    if ("Quote" in value) return { kind: "quote" as const, ...value.Quote };
    if ("Poll" in value) return { kind: "poll" as const, ...value.Poll };
    return { kind: "article" as const, ...value.Article };
  });

const draft = z.object({
  id: text.regex(/^[0-9a-f]{32}$/),
  revision: decimal,
  updated_at: integer,
  content,
});
const publication = z.object({
  token: text,
  event_id: hexId.nullable(),
  state: z.enum([
    "queued",
    "signing",
    "signed",
    "publishing",
    "acknowledged",
    "partially_replicated",
    "replicated",
    "retry_pending",
    "rejected",
    "possibly_published",
    "cancelled",
  ]),
  cancelled: z.boolean(),
  local_cache_pending: z.boolean(),
  relays: z.array(
    z.object({
      url: text,
      state: z.enum([
        "pending",
        "publishing",
        "acknowledged",
        "retry_pending",
        "rejected",
        "possibly_published",
        "cancelled",
        "skipped",
      ]),
      attempts: integer,
      next_attempt_at: integer.nullable(),
      uncertain: z.boolean(),
    }),
  ),
});
const listAddress = z.object({
  kind: z.enum([
    "bookmarks",
    "bookmark_set",
    "follow_set",
    "article_set",
    "video_set",
    "picture_set",
  ]),
  identifier: label,
});
const listEntry = z.object({
  kind: z.enum(["event", "public_key", "address", "hashtag", "word"]),
  value: text,
});
const list = z.object({
  event_id: hexId,
  owner: hexId,
  title: label,
  address: listAddress,
  public_entries: z.array(listEntry),
  private_entries: z
    .array(listEntry)
    .nullable()
    .transform((entries) => entries ?? []),
});
const engagement = z.object({
  entries: z.array(
    z.object({
      event_id: hexId,
      author: hexId,
      created_at: integer,
      reaction: reactionLabelSchema.nullable(),
      reposted: z.boolean(),
      quoted: z.boolean(),
    }),
  ),
  scan_limited: z.boolean(),
  relay_coverage: z.array(relayCoverage),
});

export type SocialDraft = z.infer<typeof draft>;
export type SocialDraftContent = SocialDraft["content"];
export type SocialPostAttachment = z.infer<typeof attachment>;
export type SocialPublication = z.infer<typeof publication>;
export type SocialPersonalizationStatus = z.infer<
  (typeof results)["personalization_status"]
>;
export type SocialListAddress = z.infer<typeof listAddress>;
export type SocialListEntry = z.infer<typeof listEntry>;
export type SocialList = z.infer<typeof list>;
export type SocialEngagementDetails = z.infer<typeof engagement>;
export type SocialReaction =
  | { kind: "like" | "dislike" }
  | { kind: "emoji"; text: string }
  | { kind: "custom_emoji"; shortcode: string; image_url: string };
export type SocialListChange =
  | { kind: "metadata"; title: string | null }
  | {
      kind: "entry";
      entry: SocialListEntry;
      privacy: "public" | "private";
      present: boolean;
    };

const results = {
  drafts: z.array(draft),
  read_draft: draft.nullable(),
  create_draft: draft,
  update_draft: draft,
  discard_draft: z.null(),
  publish_draft: publication,
  publications: z.array(publication),
  publication: publication.nullable(),
  retry_publication: publication,
  cancel_publication: publication,
  follow: publication.nullable(),
  personalization_status: z.object({ enabled: z.boolean(), revision: decimal }),
  personalization_enable: z.object({}),
  personalization_reset: z.object({}),
  personalization_hide: z.object({}),
  personalization_dwell: z.object({}),
  personalization_profile_dwell: z.object({}),
  personalization_topic_dwell: z.object({}),
  react: publication,
  repost: publication,
  vote: publication,
  engagement,
  read_list: list.nullable(),
  edit_list: publication.nullable(),
};

type DraftRevision = Pick<SocialDraft, "id" | "revision">;
type Token = { token: string };
type Target = { target: SocialTarget };
type Request =
  | { kind: "drafts" | "publications" }
  | ({ kind: "read_draft" } & Pick<SocialDraft, "id">)
  | { kind: "create_draft"; content: SocialDraftContent }
  | ({ kind: "update_draft"; content: SocialDraftContent } & DraftRevision)
  | ({ kind: "discard_draft" | "publish_draft" } & DraftRevision)
  | ({
      kind: "publication" | "retry_publication" | "cancel_publication";
    } & Token)
  | ({ kind: "follow"; pubkey: string; following: boolean } & Token)
  | { kind: "personalization_status" }
  | { kind: "personalization_enable"; enabled: boolean }
  | { kind: "personalization_reset" }
  | { kind: "personalization_hide"; event_id: string }
  | {
      kind: "personalization_dwell";
      event_id: string;
      foreground_seconds: number;
    }
  | {
      kind: "personalization_profile_dwell";
      public_key: string;
      foreground_seconds: number;
    }
  | {
      kind: "personalization_topic_dwell";
      topic: string;
      foreground_seconds: number;
    }
  | ({ kind: "react"; reaction: SocialReaction } & Target & Token)
  | ({ kind: "repost" } & Target & Token)
  | ({ kind: "vote"; choices: string[] } & Target & Token)
  | ({
      kind: "engagement";
      detail: "likes" | "reactions" | "reposts" | "reposts_and_quotes";
    } & Target)
  | { kind: "read_list"; address: SocialListAddress }
  | ({
      kind: "edit_list";
      address: SocialListAddress;
      base: string | null;
      change: SocialListChange;
    } & Token);

function encodeContent(value: SocialDraftContent) {
  switch (value.kind) {
    case "post":
      return { Post: { post: value.post } };
    case "reply":
      return {
        Reply: { post: value.post, parent: encodeTarget(value.parent) },
      };
    case "quote":
      return {
        Quote: { post: value.post, target: encodeTarget(value.target) },
      };
    case "poll":
      return { Poll: { poll: value.poll } };
    case "article":
      return { Article: { article: value.article } };
  }
}

function encodeReaction(value: SocialReaction) {
  switch (value.kind) {
    case "like":
      return "Like";
    case "dislike":
      return "Dislike";
    case "emoji":
      return { Emoji: { text: value.text } };
    case "custom_emoji":
      return {
        CustomEmoji: { shortcode: value.shortcode, image_url: value.image_url },
      };
  }
}

function encode(request: Request) {
  if ("content" in request)
    return { ...request, content: encodeContent(request.content) };
  if (request.kind === "react")
    return {
      ...request,
      target: encodeTarget(request.target),
      reaction: encodeReaction(request.reaction),
    };
  if ("target" in request)
    return { ...request, target: encodeTarget(request.target) };
  return request;
}

export function draftPublicationToken({ id, revision }: DraftRevision) {
  return `draft:${id}:${revision}`;
}

export function socialAction<Kind extends Request["kind"]>(
  session: SocialSessionHandle,
  request: Request & { kind: Kind },
  signal?: AbortSignal,
): Promise<z.output<(typeof results)[Kind]>>;
export function socialAction(
  session: SocialSessionHandle,
  request: Request,
  signal?: AbortSignal,
) {
  return socialCall(async () => {
    const json = await socialActionJson(session, encode(request), signal);
    return results[request.kind].parse(JSON.parse(json));
  });
}

export function uploadSocialAttachment(
  session: SocialSessionHandle,
  source: { uri: string; mime: string; server: string },
  signal?: AbortSignal,
) {
  return socialCall(async () => {
    const json = await socialUploadAttachmentJson(session, source, signal);
    return attachment.parse(JSON.parse(json));
  });
}
