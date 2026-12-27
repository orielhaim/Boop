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
  privateReplyTargetSchema,
  publicationStateSchema,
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
  spoiler: z.boolean().optional(),
});
const extras = {
  hashtags: z.array(text).default([]),
  sensitive: z.boolean().default(false),
  attachments: z.array(attachment).default([]),
};
const post = z.object({
  text,
  mentioned_authors: z.array(text),
  ...extras,
});
const poll = z.object({
  ...extras,
  title: label.default(null),
  summary: label.default(null),
  question: text,
  choices: z.array(z.object({ id: text, label: text })),
  multiple: z.boolean(),
  ends_at: integer.nullable(),
});
const article = z.object({
  ...extras,
  identifier: text,
  title: text,
  summary: label,
  text,
});

const content = z
  .union([
    z.object({ Post: z.object({ post }) }),
    z.object({ Reply: z.object({ post, parent: targetSchema }) }),
    z.strictObject({
      PrivateReply: z.strictObject({ text, target: privateReplyTargetSchema }),
    }),
    z.object({ Quote: z.object({ post, target: targetSchema }) }),
    z.object({ Poll: z.object({ poll }) }),
    z.object({ Article: z.object({ article }) }),
  ])
  .transform((value) => {
    if ("Post" in value) return { kind: "post" as const, ...value.Post };
    if ("PrivateReply" in value)
      return { kind: "private_reply" as const, ...value.PrivateReply };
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
const editorDraft = draft.omit({ content: true }).extend({
  kind: z.enum(["post", "quote", "reply", "private_reply", "poll", "article"]),
  preview: text,
  attachments: integer,
  published_event: hexId.nullable(),
});
const publication = z.object({
  token: text,
  created_at: integer,
  event_id: hexId.nullable(),
  private_post_id: hexId.nullable(),
  state: publicationStateSchema,
  cancelled: z.boolean(),
  local_cache_pending: z.boolean(),
  relays: z.array(
    z.object({
      url: text,
      sender_copy: z.boolean(),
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
const moderationSettings = z.object({
  muted_authors: z.array(text),
  muted_words: z.array(text),
  muted_hashtags: z.array(text),
  hidden_events: z.array(text),
  excluded_kinds: z.array(z.number().int().nonnegative()),
  sensitive_media: z.enum(["Show", "Warn", "Hide"]),
  filter_spam: z.boolean(),
  max_social_distance: z.union([z.literal(1), z.literal(2)]).nullable(),
});
export const socialReportReasonSchema = z.enum([
  "nudity",
  "malware",
  "profanity",
  "illegal",
  "spam",
  "impersonation",
  "other",
]);

export type SocialDraft = z.infer<typeof draft>;
export type SocialDraftPreview = z.infer<typeof editorDraft>;
export type SocialDraftContent = SocialDraft["content"];
export type SocialPostAttachment = z.infer<typeof attachment>;
export type SocialPublication = z.infer<typeof publication>;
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
export type SocialModerationSettings = z.infer<typeof moderationSettings>;
export const discoverEngagementLevel = z.enum(["low", "medium", "high"]);
export type DiscoverEngagementLevel = z.infer<typeof discoverEngagementLevel>;
const settingsSnapshot = z.object({
  personalization_enabled: z.boolean(),
  discover_engagement: discoverEngagementLevel,
  moderation: moderationSettings,
  notification_device_alerts: z.boolean(),
});
export type SocialSettingsSnapshot = z.infer<typeof settingsSnapshot>;
export type SocialReportReason = z.infer<typeof socialReportReasonSchema>;
export type SocialModerationUpdate =
  | {
      kind: "list_entry";
      list:
        "muted_authors" | "muted_words" | "muted_hashtags" | "hidden_events";
      value: string;
      present: boolean;
    }
  | {
      kind: "sensitive_media";
      policy: SocialModerationSettings["sensitive_media"];
    }
  | { kind: "filter_spam"; enabled: boolean }
  | { kind: "social_distance"; maximum: 1 | 2 | null }
  | { kind: "excluded_kinds"; event_kinds: number[]; excluded: boolean };

export type SocialSettingsMutation =
  | { kind: "personalization_enable"; enabled: boolean }
  | { kind: "personalization_reset" }
  | { kind: "set_discover_engagement"; level: DiscoverEngagementLevel }
  | { kind: "moderation_update"; change: SocialModerationUpdate }
  | { kind: "set_notification_device_alerts"; enabled: boolean };

const results = {
  settings_snapshot: settingsSnapshot,
  set_discover_engagement: z.object({
    level: discoverEngagementLevel,
    revision: decimal,
  }),
  set_notification_device_alerts: z.boolean(),
  retry_notification_delivery: z.null(),
  drafts: z.array(editorDraft),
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
  personalization_enable: z.object({}),
  personalization_reset: z.object({}),
  personalization_hide: z.object({}),
  personalization_dwell: z.object({}),
  personalization_profile_dwell: z.object({}),
  personalization_topic_dwell: z.object({}),
  react: publication,
  set_like: publication.nullable(),
  repost: publication,
  vote: publication,
  engagement,
  read_list: list.nullable(),
  edit_list: publication.nullable(),
  moderation_settings: moderationSettings,
  moderation_update: z.object({}),
  report: publication,
};

type DraftRevision = Pick<SocialDraft, "id" | "revision">;
type Token = { token: string };
type Target = { target: SocialTarget };
type Request =
  | SocialSettingsMutation
  | { kind: "settings_snapshot" }
  | { kind: "retry_notification_delivery" }
  | { kind: "drafts" | "publications" }
  | ({ kind: "read_draft" } & Pick<SocialDraft, "id">)
  | { kind: "create_draft"; content: SocialDraftContent }
  | ({ kind: "update_draft"; content: SocialDraftContent } & DraftRevision)
  | ({ kind: "discard_draft" | "publish_draft" } & DraftRevision)
  | ({
      kind: "publication" | "retry_publication" | "cancel_publication";
    } & Token)
  | ({ kind: "follow"; pubkey: string; following: boolean } & Token)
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
  | ({ kind: "set_like"; liked: boolean; previous: string | null } & Target &
      Token)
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
    } & Token)
  | { kind: "moderation_settings" }
  | ({
      kind: "report";
      author: string;
      event_id: string | null;
      reason: SocialReportReason;
      details: string;
      confirmed: boolean;
    } & Token);

function encodeContent(value: SocialDraftContent) {
  switch (value.kind) {
    case "post":
      return { Post: { post: value.post } };
    case "private_reply":
      return { PrivateReply: { target: value.target, text: value.text } };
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
