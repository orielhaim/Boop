import type { SocialSnapshot, SocialUpdate } from "./native";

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
  return [...path, ...byId.values()];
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
