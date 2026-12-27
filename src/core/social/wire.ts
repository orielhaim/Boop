import { z } from "zod";

export const hexId = z.string().regex(/^[0-9a-f]{64}$/);
export const decimal = z.string().regex(/^\d+$/);
const count = z.number().int().nonnegative();
const unsignedMetadata = z.number().nonnegative().refine(Number.isInteger);
const text = z.string();
const optionalText = text.nullable();

export type SocialTarget =
  | { kind: "event"; id: string }
  | { kind: "address"; coordinate: string }
  | { kind: "external"; identifier: string };

export type SocialConnectionDirection = "following" | "followers" | "shared";

export const targetSchema = z
  .union([
    z.object({ Event: z.object({ id: hexId }) }),
    z.object({ Address: z.object({ coordinate: text }) }),
    z.object({ External: z.object({ identifier: text }) }),
  ])
  .transform((value): SocialTarget => {
    if ("Event" in value) return { kind: "event", ...value.Event };
    if ("Address" in value) return { kind: "address", ...value.Address };
    return { kind: "external", ...value.External };
  });

export function encodeTarget(value: SocialTarget) {
  switch (value.kind) {
    case "event":
      return { Event: { id: value.id } };
    case "address":
      return { Address: { coordinate: value.coordinate } };
    case "external":
      return { External: { identifier: value.identifier } };
  }
}

const target = targetSchema;
const node = <Kind extends string>(kind: Kind) =>
  z.object({ kind: z.literal(kind) });
const mark = z.discriminatedUnion("kind", [
  node("paragraph"),
  node("heading").extend({ level: count }),
  node("quote"),
  node("code_block").extend({ language: optionalText }),
  node("list").extend({ start: unsignedMetadata.nullable() }),
  node("list_item"),
  node("emphasis"),
  node("strong"),
  node("strikethrough"),
  node("link").extend({ url: text }),
  node("image").extend({ url: text }),
]);
const document = z.object({
  format: z.enum(["plain_text", "markdown"]),
  original: text,
  nodes: z.array(
    z.discriminatedUnion("kind", [
      node("text").extend({ text }),
      node("code").extend({ text }),
      node("link").extend({ url: text, label: text }),
      node("mention").extend({ public_key: hexId, relay_hints: z.array(text) }),
      node("event").extend({
        id: hexId,
        author: hexId.nullable(),
        relay_hints: z.array(text),
      }),
      node("address").extend({
        author: hexId,
        address_kind: count,
        identifier: text,
        relay_hints: z.array(text),
      }),
      node("hashtag").extend({ name: text }),
      node("emoji").extend({ shortcode: text, image_url: text }),
      node("start").extend({ mark }),
      node("end"),
      node("soft_break"),
      node("hard_break"),
      node("rule"),
    ]),
  ),
});
const attachment = z.object({
  url: text,
  mime_type: optionalText,
  sha256: hexId.nullable(),
  size: unsignedMetadata.nullable(),
  width: unsignedMetadata.nullable(),
  height: unsignedMetadata.nullable(),
  alt: optionalText,
  spoiler: z.boolean().optional(),
  blurhash: optionalText,
  preview_url: optionalText,
  preview_sha256: hexId.nullable(),
  fallbacks: z.array(text),
  blossom_author: hexId.nullable(),
});
const profile = z.object({
  public_key: hexId,
  metadata_event_id: hexId.nullable(),
  name: optionalText,
  display_name: optionalText,
  about: optionalText,
  picture: optionalText,
  banner: optionalText,
  website: optionalText,
  nip05: optionalText,
  media: z.array(attachment),
});
const visibility = z.enum([
  "visible",
  "sensitive",
  "expired",
  "withdrawn",
  "muted",
  "superseded",
  "blocked",
  "hidden",
  "filtered",
  "distance_unavailable",
  "moderation_unavailable",
]);
const postKind = z.enum([
  "note",
  "picture",
  "video",
  "article",
  "comment",
  "repost",
  "poll",
]);
const preview = z.object({
  id: hexId,
  kind: postKind,
  author: profile,
  created_at: unsignedMetadata,
  expires_at: unsignedMetadata.nullable(),
  title: optionalText,
  excerpt: optionalText,
  visibility,
});
const reference = z.object({
  target,
  preview: preview.nullable(),
  preview_attachment: attachment.optional(),
});
export const reactionLabelSchema = z.object({ text, emoji_url: optionalText });
const reaction = reactionLabelSchema;
const engagement = z.object({
  known_replies: count,
  known_reposts: count,
  known_quotes: count,
  reactions: z.array(z.object({ reaction, known_count: count })),
  your_reactions: z.array(reaction),
  your_repost: z.boolean(),
  scan_limited: z.boolean(),
});
const poll = z.object({
  multiple: z.boolean(),
  ends_at: unsignedMetadata.nullable(),
  choices: z.array(
    z.object({
      choice: z.object({ id: text, label: text }),
      known_votes: count,
      selected: z.boolean(),
    }),
  ),
  scan_limited: z.boolean(),
});
export const publicationStateSchema = z.enum([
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
]);
export const privateReplyTargetSchema = z.strictObject({
  post_id: hexId,
  parent_id: hexId.nullable(),
});
const privateReply = z.object({
  id: hexId,
  target: privateReplyTargetSchema,
  author: hexId,
  author_name: optionalText,
  peer: hexId,
  peer_name: optionalText,
  created_at: count,
  text,
  parent_excerpt: optionalText,
  older: z.boolean(),
  newer: z.boolean(),
  delivery: publicationStateSchema.nullable(),
});
export type PrivateReplyTarget = z.infer<typeof privateReplyTargetSchema>;
export type PrivateReply = z.infer<typeof privateReply>;

const post = z.object({
  id: hexId,
  coordinate: optionalText,
  kind: postKind,
  author: profile,
  created_at: unsignedMetadata,
  expires_at: unsignedMetadata.nullable(),
  title: optionalText,
  summary: optionalText.optional(),
  topics: z.array(text).optional(),
  content_warning: optionalText,
  content: document.nullable(),
  attachments: z.array(attachment),
  mentions: z.array(profile),
  references: z.array(reference),
  reply_to: reference.nullable(),
  thread_root: target.nullable(),
  quote: reference.nullable(),
  repost: reference.nullable(),
  engagement,
  poll: poll.nullable(),
  relationship: z.object({
    is_self: z.boolean(),
    follows: z.boolean().nullable(),
    follows_you: z.boolean().nullable(),
    muted: z.boolean(),
    social_distance: count.nullable(),
  }),
  publication: publicationStateSchema.nullable(),
  visibility,
});
const replyOrder = z.enum(["newest", "popular", "private"]);
export type ReplyOrder = z.infer<typeof replyOrder>;
const outgoingReply = z.object({
  id: hexId,
  post_id: hexId,
  text,
  created_at: unsignedMetadata,
  failed: z.boolean(),
});
export type OutgoingReply = z.infer<typeof outgoingReply>;
const thread = z.object({
  outgoing_replies: z.array(outgoingReply),
  order: replyOrder,
  focus: target,
  focus_id: hexId.nullable(),
  root: target,
  root_id: hexId.nullable(),
  ancestors: z.array(hexId),
  private_replies: z.array(privateReply),
  replies: z.array(
    z.object({
      post_id: hexId,
      parent: target,
      depth: count,
      detached: z.boolean(),
    }),
  ),
  incomplete: z.boolean(),
  limited: z.boolean(),
});
const info = z.object({
  anchor: hexId.nullable(),
  previous_cached: z.boolean(),
  next_cached: z.boolean(),
  next: z.enum([
    "ready",
    "searchable",
    "preparing",
    "unavailable",
    "exhausted",
  ]),
  sync: z.enum([
    "local",
    "syncing",
    "current",
    "partial",
    "offline",
    "suspended",
  ]),
  thread: thread.nullable(),
  pending: z.object({
    count,
    more: z.boolean(),
    eligibility_changed: z.boolean(),
  }),
});

export const revisionSchema = z.object({
  generation: decimal,
  sequence: decimal,
});
export const snapshotSchema = z.object({
  revision: revisionSchema,
  info,
  posts: z.array(post),
});
export const updateSchema = z.discriminatedUnion("kind", [
  node("snapshot").extend({ snapshot: snapshotSchema }),
  node("delta").extend({
    delta: z.object({
      revision: revisionSchema,
      previous_sequence: decimal,
      info: info.nullable(),
      upserted: z.array(post),
      removed: z.array(hexId),
      order: z.array(hexId).nullable(),
    }),
  }),
]);
export const commandSchema = z.object({
  revision: revisionSchema,
  target: hexId.nullable(),
});

export const feedSourceSchema = z.discriminatedUnion("kind", [
  node("following"),
  node("liked"),
  node("discover"),
  node("profile").extend({ public_key: hexId }),
  node("follow_set").extend({ coordinate: text }),
  node("hashtag").extend({ hashtag: text }),
  node("community").extend({ coordinate: text }),
  node("bookmarks").extend({ identifier: optionalText }),
  node("private_bookmarks").extend({ identifier: optionalText }),
  node("relay").extend({ url: text }),
]);
export type SocialFeedSource = z.infer<typeof feedSourceSchema>;
export type SocialPost = z.infer<typeof post>;
export type SocialProfile = z.infer<typeof profile>;
export type SocialAttachment = z.infer<typeof attachment>;
export type SocialDocument = z.infer<typeof document>;
export type SocialContentReference = z.infer<typeof reference>;
export type SocialSnapshot = z.infer<typeof snapshotSchema>;
export type SocialUpdate = z.infer<typeof updateSchema>;
export type SocialRevision = z.infer<typeof revisionSchema>;

const coverageState = z.enum([
  "complete",
  "partial",
  "limit_truncated",
  "unavailable",
  "interrupted",
  "uncommitted",
]);
export const relayCoverage = z.object({
  relay_url: text,
  state: coverageState,
});
const observation = z.object({
  matched_locally: z.boolean(),
  remote_relays: z.array(text),
});

export const browseResults = {
  search: z.object({
    hits: z.array(
      z.discriminatedUnion("kind", [
        node("post").extend({ post, source: observation }),
        node("profile").extend({ profile, source: observation }),
      ]),
    ),
    local_coverage: z.object({
      native_text_limited: z.boolean(),
      native_profiles_limited: z.boolean(),
      recent_posts_limited: z.boolean(),
      recent_profiles_limited: z.boolean(),
      result_limit_reached: z.boolean(),
    }),
    relay_coverage: z.array(
      relayCoverage.extend({ committed: count, invalid_or_irrelevant: count }),
    ),
  }),
  profile: z.object({
    profile,
    relationship: z.object({
      public_key: hexId,
      follows: z.boolean().nullable(),
      followed_by: z.boolean().nullable(),
      publicly_muted: z.boolean().nullable(),
      distance: count.nullable(),
      mutual_connections: count,
      following_count: count,
      followers_count: count,
      frontier_truncated: z.boolean(),
      distance_coverage_complete: z.boolean(),
    }),
    relay_coverage: z.array(relayCoverage),
  }),
  reference,
  private_reply_context: z.object({
    id: hexId,
    author: z.object({ public_key: hexId, name: optionalText }),
    recipient: z.object({ public_key: hexId, name: optionalText }),
    excerpt: text,
    expires_at: count.nullable(),
  }),
  hidden_post: reference,
  muted_accounts: z.array(profile),
  connections: z.object({
    public_keys: z.array(hexId),
    observed_total: count,
    limited: z.boolean(),
    next_cursor: optionalText,
  }),
  discover: z.object({
    candidates: z.array(
      z.object({
        profile,
        distance: count.nullable(),
        followed_by_connections: count,
      }),
    ),
    topics: z.array(z.object({ hashtag: text })),
    communities: z.array(z.object({ coordinate: text, name: text })),
    frontier_truncated: z.boolean(),
    coverage_complete: z.boolean(),
  }),
  lists: z.object({
    lists: z.array(
      z.object({
        id: hexId,
        owner: hexId,
        title: optionalText,
        coordinate: text,
        identifier: text,
        kind: z.enum(["follow_set", "bookmark_set"]),
      }),
    ),
    limited: z.boolean(),
  }),
  notifications: z.object({
    revision: decimal,
    notifications: z.array(
      z.object({
        id: hexId,
        kind: z.enum([
          "mention",
          "reply",
          "reaction",
          "repost",
          "quote",
          "follow",
          "poll_response",
        ]),
        event_id: hexId,
        target: target.nullable(),
        author: hexId,
        created_at: unsignedMetadata,
        read: z.boolean(),
        delivery: z.enum([
          "pending",
          "delivered",
          "permission_unavailable",
          "suppressed",
          "temporary_failure",
        ]),
      }),
    ),
    next_cursor: optionalText,
    coverage: z.array(
      relayCoverage.extend({ complete_through: unsignedMetadata.nullable() }),
    ),
    resolution_pending: count,
    resolution_incomplete: z.boolean(),
    retention_limited: z.boolean(),
  }),
  observe_notifications: decimal,
  mark_read: z.null(),
};

type BrowseInputs = {
  search: {
    text: string;
    scope: "all" | "posts" | "profiles";
    remote_relays: string[];
  };
  profile: { public_key: string; refresh: boolean };
  hidden_post: { event_id: string };
  muted_accounts: { public_keys: string[] };
  reference: { target: z.input<typeof target> };
  private_reply_context: { target: PrivateReplyTarget };
  connections: {
    public_key: string;
    direction: SocialConnectionDirection;
    after: string | null;
  };
  discover: Record<never, never>;
  lists: { refresh: boolean };
  notifications: { cursor: string | null; limit?: number };
  observe_notifications: { revision: string };
  mark_read: { ids: string[] };
};
export type BrowseKind = keyof typeof browseResults;
export type BrowseRequest = {
  [Kind in BrowseKind]: { kind: Kind } & BrowseInputs[Kind];
}[BrowseKind];
export type BrowseResult<Kind extends BrowseKind> = z.output<
  (typeof browseResults)[Kind]
>;
export type SocialSearchResult = BrowseResult<"search">;
export type SocialProfileView = BrowseResult<"profile">;
export type SocialConnections = BrowseResult<"connections">;
export type SocialDiscoveryResult = BrowseResult<"discover">;
export type SocialListInventory = BrowseResult<"lists">;
export type SocialNotificationPage = BrowseResult<"notifications">;
