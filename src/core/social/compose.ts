import type {
  SocialDraft,
  SocialDraftContent,
  SocialPublication,
} from "./mutations";
import type { SocialPost, SocialTarget } from "./wire";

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
