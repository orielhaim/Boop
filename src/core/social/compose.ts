import type {
  SocialDraft,
  SocialDraftContent,
  SocialPublication,
  SocialPostAttachment,
} from "./mutations";
import type { PrivateReplyTarget, SocialPost, SocialTarget } from "./wire";

export const postByteLimit = 8192;
export const pollByteLimit = 2048;

// Match UTF-8 encoding (including replacement of lone surrogates) without
// allocating a string array or byte buffer on each keystroke.
export function utf8ByteLength(text: string) {
  let length = 0;
  for (let index = 0; index < text.length; index++) {
    const code = text.charCodeAt(index);
    if (code < 0x80) length++;
    else if (code < 0x800) length += 2;
    else if (
      code >= 0xd800 &&
      code <= 0xdbff &&
      text.charCodeAt(index + 1) >= 0xdc00 &&
      text.charCodeAt(index + 1) <= 0xdfff
    ) {
      length += 4;
      index++;
    } else length += 3;
  }
  return length;
}

export function targetForPost(
  post: Pick<SocialPost, "id" | "coordinate">,
): SocialTarget {
  return post.coordinate
    ? { kind: "address", coordinate: post.coordinate }
    : { kind: "event", id: post.id };
}

type ReplyDraft = Extract<SocialDraftContent, { kind: "reply" }>;
type PrivateDraft = Extract<SocialDraftContent, { kind: "private_reply" }>;

// A branch is bound when the user opens or restores the editor. A stale
// audience selection must never substitute the public post or a different peer.
export function replyContent(
  post: ReplyDraft["post"],
  parent: SocialTarget | undefined,
  selected: PrivateDraft["target"] | undefined,
  bound: PrivateDraft["target"] | undefined,
): ReplyDraft | PrivateDraft | undefined {
  if (
    bound?.parent_id &&
    (bound.post_id !== selected?.post_id ||
      bound.parent_id !== selected?.parent_id)
  )
    return;
  if (selected) {
    if (
      !parent ||
      parent.kind !== "event" ||
      selected.post_id !== parent.id ||
      selected.parent_id === selected.post_id ||
      post.attachments.length ||
      post.sensitive ||
      post.mentioned_authors.length ||
      post.hashtags.length
    )
      return;
    return { kind: "private_reply", target: selected, text: post.text };
  }
  if (parent) return { kind: "reply", post, parent };
}

export type EditorFields = {
  mode: "post" | "reply" | "quote" | "article";
  privateTarget?: PrivateReplyTarget;
  text: string;
  title: string;
  summary: string;
  topics: string;
  mentions: string[];
  identifier: string;
  sensitive: boolean;
  attachments: SocialPostAttachment[];
  poll: boolean;
  choices: string[];
  multiple: boolean;
  endsAt: number | null;
};

export function newFields(mode: EditorFields["mode"]): EditorFields {
  return {
    mode,
    text: "",
    title: "",
    summary: "",
    topics: "",
    mentions: [],
    identifier: "",
    sensitive: false,
    attachments: [],
    poll: false,
    choices: ["", ""],
    multiple: false,
    endsAt: null,
  };
}

export function postTopics(topics: string) {
  return [
    ...new Set(
      topics
        .split(/[\s,،]+/u)
        .map((topic) => topic.replace(/^[#＃﹟]/u, ""))
        .filter(Boolean),
    ),
  ];
}
export function validTopics(topics: string) {
  const names = postTopics(topics);
  return (
    names.length <= 32 &&
    names.every(
      (name) =>
        /^[\p{L}\p{M}\p{N}_]+$/u.test(name) && utf8ByteLength(name) <= 128,
    )
  );
}

// Poll choices and article details are independent tools. Only one event is
// published, using the poll kind whenever voting is enabled.
export function toContent(
  fields: EditorFields,
  target?: SocialTarget,
  bound?: PrivateReplyTarget,
): SocialDraftContent | undefined {
  const extras = {
    hashtags: postTopics(fields.topics),
    sensitive: fields.sensitive,
    attachments: fields.attachments,
  };
  const post = {
    ...extras,
    text: fields.text,
    mentioned_authors: fields.mentions,
  };
  if (fields.mode === "reply")
    return replyContent(post, target, fields.privateTarget, bound);
  if (fields.mode === "quote")
    return target ? { kind: "quote", post, target } : undefined;
  const heading = fields.mode === "article";
  if (fields.poll)
    return {
      kind: "poll",
      poll: {
        ...extras,
        title: heading ? fields.title : null,
        summary: heading && fields.summary ? fields.summary : null,
        question: fields.text,
        choices: fields.choices.map((label, index) => ({
          id: "choice" + (index + 1),
          label,
        })),
        multiple: fields.multiple,
        ends_at: fields.endsAt,
      },
    };
  if (heading)
    return {
      kind: "article",
      article: {
        ...extras,
        identifier: fields.identifier,
        title: fields.title,
        summary: fields.summary || null,
        text: fields.text,
      },
    };
  return { kind: "post", post };
}

export function contentFields(content: SocialDraftContent): EditorFields {
  if (content.kind === "private_reply")
    return {
      ...newFields("reply"),
      text: content.text,
      privateTarget: content.target,
    };
  const shared =
    content.kind === "article"
      ? content.article
      : content.kind === "poll"
        ? content.poll
        : content.post;
  const extras = {
    topics: shared.hashtags.join(" "),
    sensitive: shared.sensitive,
    attachments: shared.attachments,
  };
  switch (content.kind) {
    case "post":
    case "reply":
    case "quote":
      return {
        ...newFields(content.kind),
        ...extras,
        text: content.post.text,
        mentions: content.post.mentioned_authors,
      };
    case "article":
      return {
        ...newFields("article"),
        ...extras,
        identifier: content.article.identifier,
        title: content.article.title,
        summary: content.article.summary ?? "",
        text: content.article.text,
      };
    case "poll":
      return {
        ...newFields(
          content.poll.title != null || content.poll.summary != null
            ? "article"
            : "post",
        ),
        ...extras,
        poll: true,
        title: content.poll.title ?? "",
        summary: content.poll.summary ?? "",
        text: content.poll.question,
        choices: content.poll.choices.map(({ label }) => label),
        multiple: content.poll.multiple,
        endsAt: content.poll.ends_at,
      };
  }
}

export function hasContent(content: SocialDraftContent) {
  if (content.kind === "private_reply") return Boolean(content.text);
  const post =
    content.kind === "article"
      ? content.article
      : content.kind === "poll"
        ? content.poll
        : content.post;
  return Boolean(
    post.sensitive ||
    post.attachments.length ||
    post.hashtags.length ||
    ("title" in post && (post.title || post.summary)) ||
    ("question" in post
      ? post.question || post.choices.some(({ label }) => label)
      : post.text),
  );
}

export function isSubmitted(receipt: Pick<SocialPublication, "state"> | null) {
  return Boolean(
    receipt && receipt.state !== "rejected" && receipt.state !== "cancelled",
  );
}

export function draftPublicationToken({
  id,
  revision,
}: Pick<SocialDraft, "id" | "revision">) {
  return `draft:${id}:${revision}`;
}

// Receipts also represent likes, lists, deletions and other non-post events.
export function publicationPostTarget(
  receipt: Pick<
    SocialPublication,
    "event_id" | "token" | "state" | "private_post_id"
  >,
): SocialTarget | undefined {
  if (
    !(receipt.private_post_id || receipt.event_id) ||
    !isSubmitted(receipt) ||
    !/^draft:[a-f0-9]{32}:\d+$/.test(receipt.token)
  )
    return;
  const id = receipt.private_post_id ?? receipt.event_id;
  return id ? { kind: "event", id } : undefined;
}
