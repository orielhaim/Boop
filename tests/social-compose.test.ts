import { expect, test } from "bun:test";
import {
  draftPublicationToken,
  isSubmitted,
  publicationPostTarget,
  replyContent,
  targetForPost,
  newFields,
  contentFields,
  hasContent,
  toContent,
  validTopics,
  utf8ByteLength,
} from "../src/core/social/compose";
import {
  postPreview,
  postDisplayNodes,
  previewLink,
  markedLinkLabel,
  socialWebURL,
} from "../src/core/social/post-preview";

test("poll, heading, topics and individual media survive edits and draft restoration together", () => {
  const attachment = {
    url: "https://example.org/photo.jpg",
    sha256: "f".repeat(64),
    size: 2048,
    mime_type: "image/jpeg",
    width: 90,
    height: 60,
    alt: null,
    spoiler: true,
  };
  const fields = {
    ...newFields("article"),
    text: "Which route?",
    title: "Our walk",
    summary: "First meeting",
    identifier: "walk",
    topics: "#טיול, #route טיול",
    sensitive: true,
    choices: ["A", "B"],
    multiple: true,
    poll: true,
    attachments: [attachment],
  };
  const draft = toContent(fields);
  if (draft?.kind !== "poll") throw new Error("Expected a poll");
  expect(draft.poll).toMatchObject({
    question: fields.text,
    title: fields.title,
    summary: fields.summary,
    hashtags: ["טיול", "route"],
    sensitive: true,
    attachments: [attachment],
    multiple: true,
  });
  expect(toContent(contentFields(draft))).toEqual(draft);
  const article = toContent({ ...fields, poll: false });
  if (article?.kind !== "article") throw new Error("Expected an article");
  expect(article.article.attachments).toEqual([attachment]);
  expect(toContent(contentFields(article))).toEqual(article);
  expect(
    hasContent({
      ...draft,
      poll: {
        ...draft.poll,
        title: null,
        summary: null,
        hashtags: [],
        question: "",
        choices: [],
        sensitive: false,
      },
    }),
  ).toBe(true);
  expect(validTopics(fields.topics)).toBe(true);
  expect(validTopics("א".repeat(65))).toBe(false);
  expect(validTopics("hello!")).toBe(false);
  expect(
    validTopics(Array.from({ length: 33 }, (_, i) => "t" + i).join(",")),
  ).toBe(false);
});

test("a formatted link is assessed with one label, excluding surrounding text", () => {
  expect(
    markedLinkLabel(
      [
        { kind: "text", text: "surrounding" },
        { kind: "start", mark: { kind: "link", url: "https://example.net" } },
        { kind: "text", text: "https://pay" },
        { kind: "start", mark: { kind: "strong" } },
        { kind: "text", text: "pal" },
        { kind: "end" },
        { kind: "code", text: ".com" },
        { kind: "end" },
        { kind: "text", text: "other" },
      ],
      1,
    ),
  ).toBe("https://paypal.com");
});

test("reply to the stable address of an article or the exact event for a note", () => {
  const id = "a".repeat(64);
  const coordinate = "30023:" + "d".repeat(64) + ":article";
  expect(targetForPost({ id, coordinate: null })).toEqual({
    kind: "event",
    id,
  });
  expect(targetForPost({ id, coordinate })).toEqual({
    kind: "address",
    coordinate,
  });
});

test("a private branch cannot be downgraded, retargeted or sent through the public uploader", () => {
  const post = {
    text: "Only us",
    attachments: [],
    mentioned_authors: [],
    hashtags: [],
    sensitive: false,
  };
  const anchor = { kind: "event" as const, id: "a".repeat(64) };
  const direct = { post_id: anchor.id, parent_id: null };
  const branch = { ...direct, parent_id: "b".repeat(64) };
  expect(replyContent(post, anchor, undefined, undefined)).toEqual({
    kind: "reply",
    post,
    parent: anchor,
  });
  expect(replyContent(post, anchor, direct, undefined)).toEqual({
    kind: "private_reply",
    text: post.text,
    target: direct,
  });
  expect(replyContent(post, anchor, branch, branch)).toEqual({
    kind: "private_reply",
    text: post.text,
    target: branch,
  });
  expect(replyContent(post, anchor, undefined, branch)).toBeUndefined();
  expect(replyContent(post, anchor, direct, branch)).toBeUndefined();
  expect(
    replyContent(
      post,
      anchor,
      { ...branch, parent_id: "c".repeat(64) },
      branch,
    ),
  ).toBeUndefined();
  expect(
    replyContent(post, { ...anchor, id: "f".repeat(64) }, branch, branch),
  ).toBeUndefined();
  expect(
    replyContent(
      {
        ...post,
        attachments: [
          {
            url: "https://example.org/file",
            mime_type: "image/jpeg",
            sha256: "a".repeat(64),
            size: 12,
            width: null,
            height: null,
            alt: null,
          },
        ],
      },
      anchor,
      direct,
      undefined,
    ),
  ).toBeUndefined();
});

test("the composer counts encoded bytes, including incomplete composing characters", () => {
  for (const value of [
    "",
    "line\nbreak",
    "בדיקה בעברית",
    "🏳️‍🌈",
    "\ud801",
    "\udc00",
    "e\u0308",
    "ש".repeat(4096),
    "🚴".repeat(2049),
  ])
    expect(utf8ByteLength(value)).toBe(
      new TextEncoder().encode(value).byteLength,
    );
});

test("only a submitted draft receipt with a signed event can open a post", () => {
  const event_id = "b".repeat(64);
  const token = draftPublicationToken({ id: "a".repeat(32), revision: "123" });
  const receipt = {
    token,
    state: "replicated" as const,
    event_id,
    private_post_id: null,
  };
  const anchor = "d".repeat(64);
  expect(
    publicationPostTarget({
      ...receipt,
      private_post_id: anchor,
      event_id: null,
    }),
  ).toEqual({ kind: "event", id: anchor });
  expect(publicationPostTarget(receipt)).toEqual({
    kind: "event",
    id: event_id,
  });
  expect(publicationPostTarget({ ...receipt, event_id: null })).toBeUndefined();
  for (const value of [token + "0oops", "react:" + token, "draft:bad:5", ""])
    expect(publicationPostTarget({ ...receipt, token: value })).toBeUndefined();
  for (const state of ["rejected", "cancelled"] as const) {
    expect(isSubmitted({ state })).toBe(false);
    expect(publicationPostTarget({ ...receipt, state })).toBeUndefined();
  }
  expect(isSubmitted(null)).toBe(false);
  for (const state of [
    "possibly_published",
    "retry_pending",
    "queued",
    "publishing",
  ] as const)
    expect(isSubmitted({ state })).toBe(true);
});

test("rich and plain post previews consume the same Unicode and line budget", () => {
  const text = "אבג🚀\nלילה";
  expect(postPreview(text, 40)).toEqual({
    text,
    remaining: 0,
    truncated: false,
  });
  const first = postPreview("אבג🚀", 40);
  expect(first.remaining).toBe(36);
  expect(postPreview("\nלילה", first.remaining)).toEqual({
    text: "\nלילה",
    remaining: 0,
    truncated: false,
  });
  expect(postPreview("🚀🍊🍐", 2).text).toBe("🚀🍊");
  expect(postPreview("Hello friend", 8).text).toBe("Hello");
  expect(postPreview("before\nafter", 20).truncated).toBe(true);
  expect(postPreview(text, Infinity)).toEqual({
    text,
    remaining: Infinity,
    truncated: false,
  });
});

test("inline media does not consume the caption budget or erase an authored link", () => {
  const url = "https://images.example.org/photo.jpg";
  const link = { kind: "link" as const, label: url, url };
  const caption = { kind: "text" as const, text: "\n\nכותרת\n" };
  const nodes = [link, caption, link];
  expect(postDisplayNodes(nodes, [{ url }])).toEqual([
    { kind: "text", text: "כותרת" },
  ]);
  expect(nodes[1]).toEqual({ kind: "text", text: "\n\nכותרת\n" });
  expect(
    postDisplayNodes([link, { kind: "hard_break" }, link], [{ url }]),
  ).toEqual([]);
  const named = { ...link, label: "View original" };
  expect(postDisplayNodes([named], [{ url }])).toEqual([named]);
  expect(postDisplayNodes(nodes, [])).toBe(nodes);
});

test("compact URLs keep destination boundaries and authored link text", () => {
  const target =
    "https://example.net:9443/updates/345?utm_campaign=large#section";
  expect(previewLink(target, target)).toBe("example.net:9443/updates/345…");
  expect(previewLink("Read the article", target)).toBe("Read the article");
  expect(previewLink("https://org.example", target)).toBe(
    "https://org.example",
  );
  expect(previewLink("http://example.net", "http://example.net/")).toBe(
    "http://example.net",
  );
  expect(previewLink("https://example.net", "https://example.net/")).toBe(
    "example.net",
  );
  const long = "https://" + "x".repeat(48) + ".example.net/hello?abc";
  expect(previewLink(long, long)).toBe("x".repeat(48) + ".example.net…");
  for (const unsafe of [
    "javascript:alert(1)",
    "file:///path",
    "https://okay.org@different.example",
    "invalid",
  ]) {
    expect(socialWebURL(unsafe)).toBeUndefined();
    expect(previewLink(unsafe, unsafe)).toBe(unsafe);
  }
  expect(socialWebURL(target)?.href).toBe(target);
});
