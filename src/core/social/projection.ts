import type { SocialSnapshot, SocialUpdate } from "./native";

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
  if (!delta.order && !delta.upserted.length && !delta.removed.length) {
    return {
      revision: delta.revision,
      info: delta.info ?? current.info,
      posts: current.posts,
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
  return {
    revision: delta.revision,
    info: delta.info ?? current.info,
    posts: order.flatMap((id) => {
      const post = posts.get(id);
      return post ? [post] : [];
    }),
  };
}
