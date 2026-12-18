import { describe, expect, test } from "bun:test";
import {
  type SocialPost,
  type SocialSnapshot,
  type SocialUpdate,
} from "@/core/social/native";
import {
  applySocialUpdate,
  threadDisplayOrder,
  threadRows,
} from "@/core/social/projection";
import { browseResults, snapshotSchema } from "@/core/social/wire";

const post = (id: string, text: string): SocialPost => ({
  id: id.repeat(64),
  kind: "note",
  created_at: 1,
  coordinate: null,
  expires_at: null,
  title: null,
  content: {
    format: "plain_text",
    original: text,
    nodes: [{ kind: "text", text }],
  },
  content_warning: null,
  author: {
    public_key: "a".repeat(64),
    metadata_event_id: null,
    name: "Alice",
    display_name: null,
    about: null,
    picture: null,
    banner: null,
    website: null,
    nip05: null,
    media: [],
  },
  attachments: [],
  mentions: [],
  references: [],
  reply_to: null,
  thread_root: null,
  quote: null,
  repost: null,
  engagement: {
    known_replies: 0,
    known_reposts: 0,
    known_quotes: 0,
    reactions: [],
    your_reactions: [],
    your_repost: false,
    scan_limited: false,
  },
  poll: null,
  relationship: {
    is_self: false,
    follows: null,
    follows_you: null,
    muted: false,
    social_distance: null,
  },
  publication: null,
  visibility: "visible",
});

const initial: SocialSnapshot = {
  revision: { generation: "2", sequence: "8" },
  info: {
    anchor: null,
    previous_cached: false,
    next_cached: false,
    next: "exhausted",
    sync: "local",
    thread: null,
    pending: { count: 0, more: false, eligibility_changed: false },
  },
  posts: [post("1", "older"), post("2", "middle")],
};

describe("Social window updates", () => {
  test("ordinary quote previews decode without a chat media descriptor", () => {
    const original = post("3", "The quoted post");
    const quote = {
      target: { Event: { id: original.id } },
      preview: {
        id: original.id,
        kind: original.kind,
        author: original.author,
        created_at: original.created_at,
        expires_at: original.expires_at,
        title: original.title,
        excerpt: "The quoted post",
        visibility: original.visibility,
      },
    };
    const parsed = snapshotSchema.parse({
      ...initial,
      posts: [
        { ...post("4", "A quote"), quote },
        { ...post("5", "A reply"), reply_to: quote },
      ],
    });
    expect(parsed.posts[0]?.quote?.preview?.excerpt).toBe("The quoted post");
    expect(parsed.posts[1]?.reply_to).toEqual(parsed.posts[0]?.quote);
    expect(browseResults.reference.parse(quote).preview?.id).toBe(original.id);
  });

  test("shows known ancestors, the selected post, and replies in conversation order", () => {
    const root = post("1", "Root");
    const missing = post("2", "Missing ancestor");
    const parent = post("3", "Parent");
    const focus = post("4", "Selected post");
    const first = post("5", "First reply");
    const nested = post("6", "Nested reply");
    const last = post("7", "Later reply");
    const rows = threadDisplayOrder(
      [first, nested, last, parent, focus, root],
      {
        order: "newest",
        focus: { kind: "event", id: focus.id },
        focus_id: focus.id,
        root: { kind: "event", id: root.id },
        root_id: root.id,
        ancestors: [root.id, missing.id, parent.id],
        outgoing_replies: [],
        private_replies: [],
        replies: [
          {
            post_id: first.id,
            parent: { kind: "event", id: focus.id },
            depth: 3,
            detached: false,
          },
          {
            post_id: nested.id,
            parent: { kind: "event", id: first.id },
            depth: 4,
            detached: false,
          },
          {
            post_id: last.id,
            parent: { kind: "event", id: focus.id },
            depth: 3,
            detached: false,
          },
        ],
        incomplete: true,
        limited: false,
      },
    );
    expect(rows.map(({ content }) => content?.original)).toEqual([
      "Root",
      "Parent",
      "Selected post",
      "First reply",
      "Nested reply",
      "Later reply",
    ]);
    expect(rows[2]).toBe(focus);
  });

  test("links only the verified parent path and stops the line at the selected reply", () => {
    const root = post("1", "Root");
    const ref = (post: SocialPost) => ({ kind: "event" as const, id: post.id });
    const parent = {
      ...post("2", "Parent"),
      reply_to: { target: ref(root), preview: null },
    };
    const focus = {
      ...post("3", "Selected"),
      reply_to: { target: ref(parent), preview: null },
    };
    const nested = {
      ...post("4", "Child"),
      reply_to: { target: ref(focus), preview: null },
    };
    const context: NonNullable<SocialSnapshot["info"]["thread"]> = {
      order: "newest",
      focus: ref(focus),
      focus_id: focus.id,
      root: ref(root),
      root_id: root.id,
      ancestors: [root.id, parent.id],
      outgoing_replies: [],
      private_replies: [],
      replies: [
        { post_id: nested.id, parent: ref(focus), depth: 1, detached: false },
      ],
      limited: false,
      incomplete: false,
    };
    const links = (posts: SocialPost[]) =>
      threadRows(posts, context).map((row) =>
        row.kind === "post" ? row.link : undefined,
      );
    expect(links([nested, focus, root, parent])).toEqual([
      "start",
      "middle",
      "end",
      undefined,
    ]);
    expect(links([root, focus, nested])).toEqual([
      undefined,
      undefined,
      undefined,
    ]);
    expect(
      links([
        root,
        { ...parent, visibility: "withdrawn", reply_to: null },
        focus,
        nested,
      ]),
    ).toEqual([undefined, undefined, undefined, undefined]);
  });

  test("merges private and sending rows by parent without exposing them in public ranking", () => {
    const root = post("1", "Root");
    const focus = post("2", "Focus");
    const popular = { ...post("3", "Popular"), created_at: 2 };
    const newest = { ...post("4", "Newest"), created_at: 9 };
    const pending = post("5", "Pending");
    const target = { kind: "event", id: focus.id } as const;
    const first = {
      id: "6".repeat(64),
      author: root.author.public_key,
      author_name: "Alice",
      peer: root.author.public_key,
      peer_name: "Alice",
      text: "First private reply",
      target: { post_id: focus.id, parent_id: null },
      created_at: 4,
      parent_excerpt: null,
      older: false,
      newer: false,
      delivery: null,
    };
    const nested = {
      ...first,
      id: "7".repeat(64),
      target: { post_id: focus.id, parent_id: first.id },
      created_at: 12,
      text: "Nested private reply",
    };
    const context: NonNullable<SocialSnapshot["info"]["thread"]> = {
      focus: target,
      focus_id: focus.id,
      root: { kind: "event", id: root.id },
      root_id: root.id,
      ancestors: [root.id],
      order: "newest",
      limited: false,
      incomplete: false,
      private_replies: [nested, first],
      outgoing_replies: [
        {
          id: pending.id,
          post_id: focus.id,
          created_at: 10,
          text: "Pending",
          failed: false,
        },
      ],
      replies: [popular, newest].map((p) => ({
        post_id: p.id,
        depth: 1,
        detached: false,
        parent: target,
      })),
    };
    const posts = [root, focus, popular, newest];
    const order = (mode: typeof context.order, confirmed = false) =>
      threadRows(confirmed ? [...posts, pending] : posts, {
        ...context,
        order: mode,
      }).map((row) => (row.kind === "post" ? row.post.id : row.reply.id));
    expect(order("newest")).toEqual([
      root.id,
      focus.id,
      pending.id,
      newest.id,
      first.id,
      nested.id,
      popular.id,
    ]);
    expect(order("popular")).toEqual([
      root.id,
      focus.id,
      pending.id,
      popular.id,
      newest.id,
      first.id,
      nested.id,
    ]);
    expect(order("private")).toEqual([root.id, focus.id, first.id, nested.id]);
    expect(
      order("newest", true).filter((id) => id === pending.id),
    ).toHaveLength(1);
    expect(
      threadRows(posts, {
        ...context,
        order: "private",
        private_replies: [nested],
      }).at(-1),
    ).toMatchObject({ kind: "private", reply: nested });
    expect(focus.engagement.known_replies).toBe(0);
  });

  test("decodes a Discover suggestion with no known social connection", () => {
    const author = post("1", "Public post").author;
    const discovery = browseResults.discover.parse({
      candidates: [
        { profile: author, distance: null, followed_by_connections: 0 },
      ],
      topics: [{ hashtag: "woodcraft" }],
      communities: [],
      frontier_truncated: false,
      coverage_complete: false,
    });
    expect(discovery.candidates[0]?.profile).toEqual(author);
    expect(discovery.topics[0]?.hashtag).toBe("woodcraft");
  });

  test("keeps the rendered rows when a live arrival only changes the pending count", () => {
    const applied = applySocialUpdate(initial, {
      kind: "delta",
      delta: {
        revision: { generation: "2", sequence: "9" },
        previous_sequence: "8",
        info: {
          ...initial.info,
          pending: { ...initial.info.pending, count: 2 },
        },
        upserted: [],
        removed: [],
        order: null,
      },
    });
    expect(applied?.info.pending.count).toBe(2);
    expect(applied?.posts).toBe(initial.posts);
  });

  test("applies the SDK's order, removals and replacements", () => {
    const newest = post("3", "newest");
    const replacement = post("2", "edited");
    const update: SocialUpdate = {
      kind: "delta",
      delta: {
        revision: { generation: "2", sequence: "9" },
        previous_sequence: "8",
        info: { ...initial.info, sync: "current" },
        upserted: [newest, replacement],
        removed: [post("1", "older").id],
        order: [newest.id, replacement.id],
      },
    };
    const applied = applySocialUpdate(initial, update);
    expect(applied?.posts.map((row) => row.content?.original)).toEqual([
      "newest",
      "edited",
    ]);
    expect(applied?.info.sync).toBe("current");
    expect(applied?.revision.sequence).toBe("9");
  });

  test("updates engagement without replacing any other post or its position", () => {
    const [older, middle] = initial.posts;
    const updated = {
      ...middle,
      engagement: { ...middle.engagement, known_replies: 5 },
    };
    const applied = applySocialUpdate(initial, {
      kind: "delta",
      delta: {
        revision: { generation: "2", sequence: "9" },
        previous_sequence: "8",
        info: null,
        upserted: [updated],
        removed: [],
        order: null,
      },
    });
    expect(applied?.posts[0]).toBe(older);
    expect(applied?.posts[1]).toBe(updated);
    expect(applied?.info).toBe(initial.info);
  });

  test("requires a snapshot when the revision chain breaks", () => {
    const update: SocialUpdate = {
      kind: "delta",
      delta: {
        revision: { generation: "2", sequence: "10" },
        previous_sequence: "9",
        info: null,
        upserted: [],
        removed: [],
        order: null,
      },
    };
    expect(applySocialUpdate(initial, update)).toBeNull();
    expect(
      applySocialUpdate(initial, { kind: "snapshot", snapshot: initial }),
    ).toEqual(initial);
  });

  test("rejects stale generations and non-advancing deltas", () => {
    const base: SocialUpdate = {
      kind: "delta",
      delta: {
        revision: { generation: "3", sequence: "9" },
        previous_sequence: "8",
        info: null,
        upserted: [],
        removed: [],
        order: null,
      },
    };
    expect(applySocialUpdate(initial, base)).toBeNull();
    if (base.kind !== "delta") return;
    expect(
      applySocialUpdate(initial, {
        kind: "delta",
        delta: { ...base.delta, revision: { generation: "2", sequence: "8" } },
      }),
    ).toBeNull();
    expect(
      applySocialUpdate(initial, {
        kind: "delta",
        delta: {
          ...base.delta,
          revision: { generation: "2", sequence: "9" },
          order: ["f".repeat(64)],
        },
      }),
    ).toBeNull();
  });
});
