import type {
  SocialPost,
  SocialSnapshot,
  SocialUpdate,
  SocialTarget,
} from "./native";
import type { OutgoingReply, PrivateReply } from "./wire";

export function threadDisplayOrder(
  posts: SocialSnapshot["posts"],
  thread: NonNullable<SocialSnapshot["info"]["thread"]>,
) {
  if (!thread.focus_id) return posts;
  const byId = new Map(posts.map((post) => [post.id, post]));
  const path = [...thread.ancestors, thread.focus_id].flatMap((id) => {
    const post = byId.get(id);
    byId.delete(id);
    return post ? [post] : [];
  });
  const replies = thread.replies.flatMap(({ post_id }) => {
    const reply = byId.get(post_id);
    byId.delete(post_id);
    return reply ? [reply] : [];
  });
  return [...path, ...replies, ...byId.values()];
}

export type ThreadLink = "start" | "middle" | "end";

type ThreadItem =
  | {
      kind: "post";
      post: SocialPost;
      focused: boolean;
      showReplyReference: boolean;
      link?: ThreadLink;
      depth: number;
    }
  | { kind: "private"; reply: PrivateReply; depth: number }
  | { kind: "outgoing"; reply: OutgoingReply; depth: number };

function createdAt(row: ThreadItem) {
  return row.kind === "post" ? row.post.created_at : row.reply.created_at;
}

// The SDK ranks public siblings before paging. Merge local rows only after
// that boundary so private activity can never affect the public ranking.
export function threadRows(
  posts: SocialSnapshot["posts"],
  thread: NonNullable<SocialSnapshot["info"]["thread"]>,
) {
  const rows: ThreadItem[] = [];
  const children = new Map<string, ThreadItem[]>();
  const identifiers = new Map<string, string>();
  const replies = new Map(thread.replies.map((row) => [row.post_id, row]));
  const focus = thread.focus_id;
  const privateAnchors = new Set(
    thread.private_replies.map((row) => row.target.post_id),
  );
  const included =
    thread.order === "private"
      ? posts.filter(({ id }) => !replies.has(id) || privateAnchors.has(id))
      : posts;
  for (const post of included) {
    identifiers.set(post.id, post.id);
    if (post.coordinate) identifiers.set(post.coordinate, post.id);
    children.set(post.id, []);
  }
  const parentId = (target?: SocialTarget) =>
    target && target.kind !== "external"
      ? identifiers.get(target.kind === "event" ? target.id : target.coordinate)
      : undefined;
  const ordered = threadDisplayOrder(included, thread);
  const links = new Map<string, ThreadLink>();
  // Only draw through consecutive, visible parents. A partial ancestry,
  // hidden post or repost must not imply a direct reply relationship.
  for (
    let index = 1;
    index < ordered.length && ordered[index - 1].id !== focus;
    index++
  ) {
    const previous = ordered[index - 1];
    const child = ordered[index];
    if (
      !focus ||
      replies.has(child.id) ||
      parentId(child.reply_to?.target) !== previous.id ||
      !(
        previous.visibility === "visible" || previous.visibility === "sensitive"
      )
    )
      continue;
    links.set(previous.id, links.has(previous.id) ? "middle" : "start");
    links.set(child.id, "end");
  }
  for (const post of ordered) {
    const reply = replies.get(post.id);
    const parent = parentId(reply?.parent ?? post.reply_to?.target);
    const row: ThreadItem = {
      kind: "post",
      post,
      depth:
        reply && !reply.detached
          ? Math.max(0, Math.min(reply.depth - 1, 3))
          : 0,
      focused: post.id === focus,
      link: links.get(post.id),
      showReplyReference: !parent || Boolean(reply?.detached),
    };
    // Missing page parents remain independently readable with their preview.
    const group =
      reply && focus
        ? children.get(parent && replies.has(parent) ? parent : focus)
        : undefined;
    if (group) group.push(row);
    else rows.push(row);
  }
  const depth = (id: string) => Math.min(3, replies.get(id)?.depth ?? 0);
  if (thread.order !== "private") {
    for (const reply of thread.outgoing_replies) {
      if (!identifiers.has(reply.id))
        children
          .get(reply.post_id)
          ?.push({ kind: "outgoing", reply, depth: depth(reply.post_id) });
    }
  }
  const privateChildren = new Map<string, ThreadItem[]>();
  for (const reply of thread.private_replies) privateChildren.set(reply.id, []);
  for (const reply of thread.private_replies) {
    const { post_id, parent_id } = reply.target;
    const group = parent_id ? privateChildren.get(parent_id) : undefined;
    // The parent may be on an earlier private page. In that case the
    // authenticated excerpt still travels with the child.
    (group ?? children.get(post_id))?.push({
      kind: "private",
      reply,
      depth: Math.min(3, depth(post_id) + (parent_id ? 1 : 0)),
    });
  }
  const result: ThreadItem[] = [];
  function emit(row: ThreadItem) {
    result.push(row);
    if (row.kind === "outgoing") return;
    if (row.kind === "private") {
      const nested = privateChildren.get(row.reply.id);
      privateChildren.delete(row.reply.id);
      nested?.forEach(emit);
      return;
    }
    const group = children.get(row.post.id);
    if (!group?.length) return;
    children.delete(row.post.id);
    if (thread.order === "newest")
      group.sort((a, b) => createdAt(b) - createdAt(a));
    else if (thread.order === "popular")
      group.sort(
        (a, b) => Number(b.kind === "outgoing") - Number(a.kind === "outgoing"),
      );
    group.forEach(emit);
  }
  rows.forEach(emit);
  return result;
}

export function applySocialUpdate(
  current: SocialSnapshot,
  update: SocialUpdate,
): SocialSnapshot | null {
  if (update.kind === "snapshot") {
    return update.snapshot.revision.generation ===
      current.revision.generation &&
      BigInt(update.snapshot.revision.sequence) >=
        BigInt(current.revision.sequence)
      ? update.snapshot
      : null;
  }
  const { delta } = update;
  if (
    delta.revision.generation !== current.revision.generation ||
    delta.previous_sequence !== current.revision.sequence ||
    BigInt(delta.revision.sequence) <= BigInt(current.revision.sequence)
  )
    return null;
  if (!delta.order && !delta.removed.length) {
    let posts = current.posts;
    if (delta.upserted.length) {
      const replacements = new Map(
        delta.upserted.map((post) => [post.id, post]),
      );
      posts = current.posts.map((post) => {
        const replacement = replacements.get(post.id);
        if (replacement) replacements.delete(post.id);
        return replacement ?? post;
      });
      if (replacements.size) return null;
    }
    return {
      revision: delta.revision,
      info: delta.info ?? current.info,
      posts,
    };
  }
  const posts = new Map(current.posts.map((post) => [post.id, post]));
  for (const id of delta.removed) posts.delete(id);
  for (const post of delta.upserted) posts.set(post.id, post);
  const order =
    delta.order ??
    current.posts.map((post) => post.id).filter((id) => posts.has(id));
  if (
    order.length !== posts.size ||
    order.some((id) => !posts.has(id)) ||
    new Set(order).size !== order.length
  )
    return null;
  const ordered = order.flatMap((id) => {
    const post = posts.get(id);
    return post ? [post] : [];
  });
  return {
    revision: delta.revision,
    info: delta.info ?? current.info,
    posts:
      ordered.length === current.posts.length &&
      ordered.every((post, index) => post === current.posts[index])
        ? current.posts
        : ordered,
  };
}
