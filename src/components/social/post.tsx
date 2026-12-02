import { useRecyclingState } from "@legendapp/list/react-native";
import {
  memo,
  useCallback,
  useMemo,
  useState,
  useSyncExternalStore,
  type ReactNode,
} from "react";
import { Pressable, Text, View, type TextStyle } from "react-native";
import { useTranslation } from "react-i18next";
import { StyleSheet } from "react-native-unistyles";
import {
  GlassSheet,
  GlassSheetContent,
  GlassSheetTitle,
} from "@/components/glassyui/glass-sheet";
import { Avatar, Icon, Ink } from "@/components/ui/kit";
import type {
  SocialAttachment,
  SocialDocument,
  SocialPost,
  SocialProfile,
  SocialSessionHandle,
  SocialTarget,
} from "@/core/social/native";
import { space, useTheme } from "@/theme";
import { SocialMedia, SocialMediaGallery, SocialMediaOwner } from "./media";
import {
  POST_MENU_SIZE,
  SocialFollowButton,
  SocialPostInteractions,
} from "./interactions";
import {
  formatPostDate,
  relativePostTime,
  subscribePostTime,
} from "./post-time";

type CustomEmoji = { label: string; url: string };

export type SocialPostRowProps = {
  post: SocialPost;
  session: SocialSessionHandle | null;
  focused?: boolean;
  visible?: boolean;
  active: boolean;
  showReplyReference?: boolean;
  onTarget(target: SocialTarget): void;
  onProfile(key: string): void;
  onHashtag(hashtag: string): void;
  openLink(value: string): void;
  allowHideRecommendation?: boolean;
};

export const SocialPostRow = memo(function SocialPostRow({
  post,
  session,
  focused = false,
  visible = true,
  active,
  showReplyReference = true,
  onTarget,
  onProfile,
  onHashtag,
  openLink,
  allowHideRecommendation,
}: SocialPostRowProps) {
  const { t } = useTranslation("social");
  const { colors } = useTheme();
  const [showSensitive, setRevealed] = useRecyclingState(false);
  const [emoji, setEmoji] = useState<CustomEmoji & { postId: string }>();
  const previewEmoji = useCallback(
    (emoji: CustomEmoji) => setEmoji({ ...emoji, postId: post.id }),
    [post.id],
  );
  const openThread = useCallback(
    () => onTarget({ kind: "event", id: post.id }),
    [onTarget, post.id],
  );
  const openAuthor = useCallback(
    () => onProfile(post.author.public_key),
    [onProfile, post.author.public_key],
  );
  const supported =
    post.visibility === "visible" || post.visibility === "sensitive";
  const contentRevealed = post.visibility !== "sensitive" || showSensitive;
  const mediaOwner = useMemo(
    () => ({ id: post.id, visible, session }),
    [post.id, visible, session],
  );
  const hiddenText = visibilityText(post.visibility, t);
  const authorLabel = profileLabel(post.author, t("post.unknownAuthor"));
  const quote =
    post.quote?.preview?.visibility === "visible"
      ? post.quote.preview
      : undefined;
  const repost =
    post.repost?.preview?.visibility === "visible"
      ? post.repost.preview
      : undefined;

  if (emoji && (emoji.postId !== post.id || !active || !supported))
    setEmoji(undefined);

  if (!supported) {
    return (
      <View style={styles.row}>
        <Ink muted>{hiddenText}</Ink>
      </View>
    );
  }

  return (
    <SocialMediaOwner value={mediaOwner}>
      <View style={[styles.row, focused && styles.detail]}>
        <Pressable
          accessible={false}
          focusable={false}
          disabled={focused}
          hitSlop={space.md}
          onPress={openThread}
          style={styles.content}
        >
          <View style={[styles.header, session && styles.headerWithMenu]}>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={t("post.openProfile", { name: authorLabel })}
              accessibilityActions={
                focused
                  ? undefined
                  : [{ name: "openPost", label: t("post.openPost") }]
              }
              onAccessibilityAction={(event) => {
                if (!focused && event.nativeEvent.actionName === "openPost")
                  openThread();
              }}
              onPress={openAuthor}
              style={[styles.author, focused && styles.detailAuthor]}
            >
              <Avatar
                name={authorLabel}
                publicKey={post.author.public_key}
                size={focused ? "md" : "sm"}
                autoLoad={false}
              />
              <View style={styles.authorText}>
                <Ink kind={focused ? "section" : "label"} numberOfLines={1}>
                  {authorLabel}
                </Ink>
                {focused ? (
                  post.author.name && post.author.name !== authorLabel ? (
                    <Ink kind="caption" muted numberOfLines={1}>
                      {post.author.name}
                    </Ink>
                  ) : null
                ) : (
                  <PostTime seconds={post.created_at} visible={visible} />
                )}
              </View>
            </Pressable>
            {post.kind !== "note" && (
              <Ink kind="caption" muted>
                {kindLabel(post.kind, t)}
              </Ink>
            )}
            {focused &&
            !post.relationship.is_self &&
            post.relationship.follows !== null ? (
              <SocialFollowButton
                publicKey={post.author.public_key}
                following={post.relationship.follows}
                active={active}
              />
            ) : null}
          </View>

          {post.title && contentRevealed ? (
            <Ink kind="heading">{post.title}</Ink>
          ) : null}

          {post.content_warning ? (
            <View
              style={[styles.warning, { backgroundColor: colors.selected }]}
            >
              <Icon name="warning" size={18} />
              <Ink kind="label" style={styles.warningText}>
                {post.content_warning}
              </Ink>
            </View>
          ) : null}

          {!contentRevealed ? (
            <Pressable
              accessibilityRole="button"
              onPress={() => setRevealed(true)}
              style={[styles.reveal, { backgroundColor: colors.selected }]}
            >
              <Icon name="warning" size={18} />
              <Ink kind="label">{t("post.revealSensitive")}</Ink>
            </Pressable>
          ) : (
            <>
              {post.content ? (
                <PostContent
                  post={post}
                  onTarget={onTarget}
                  onProfile={onProfile}
                  onHashtag={onHashtag}
                  openLink={openLink}
                  onEmoji={previewEmoji}
                  focused={focused}
                />
              ) : null}
              {post.reply_to && showReplyReference ? (
                <TargetCard
                  label={t("post.replyingTo")}
                  target={post.reply_to}
                  onTarget={onTarget}
                />
              ) : null}
              <SocialMediaGallery
                post={post}
                authorLabel={authorLabel}
                openThread={focused ? undefined : openThread}
                openProfile={openAuthor}
                previewReaction={previewEmoji}
              />
              {post.quote ? (
                <ReferenceCard
                  label={t("post.quotedPost")}
                  profile={quote?.author}
                  text={quote?.title ?? quote?.excerpt}
                  target={post.quote.target}
                  onTarget={onTarget}
                  onProfile={onProfile}
                />
              ) : null}
              {post.repost ? (
                <ReferenceCard
                  label={t("post.repostedPost")}
                  profile={repost?.author}
                  text={repost?.title ?? repost?.excerpt}
                  target={post.repost.target}
                  onTarget={onTarget}
                  onProfile={onProfile}
                />
              ) : null}
            </>
          )}
        </Pressable>
        {focused ? <PostDate seconds={post.created_at} /> : null}
        {contentRevealed ? (
          <>
            <SocialPostInteractions
              post={post}
              session={session}
              visible={visible}
              active={active}
              allowHideRecommendation={allowHideRecommendation}
              detail={focused}
              menuStyle={[styles.menu, focused && styles.detailMenu]}
              previewReaction={previewEmoji}
            />
            {emoji && active ? (
              <GlassSheet
                open
                onOpenChange={(open) => {
                  if (!open) setEmoji(undefined);
                }}
              >
                <GlassSheetContent>
                  <GlassSheetTitle>{emoji.label}</GlassSheetTitle>
                  <SocialMedia
                    attachment={inlineImage(emoji.url, emoji.label)}
                    compact
                  />
                </GlassSheetContent>
              </GlassSheet>
            ) : null}
          </>
        ) : null}
      </View>
    </SocialMediaOwner>
  );
});

type ContentMark = Extract<
  SocialDocument["nodes"][number],
  { kind: "start" }
>["mark"];

function plainPostText(content: SocialDocument | null): string | null {
  if (!content || content.format !== "plain_text") return null;
  let text = "";
  for (const node of content.nodes) {
    if (node.kind !== "text") return null;
    text += node.text;
  }
  return text || null;
}

function plainPostPreview(text: string): { text: string; truncated: boolean } {
  let remaining = POST_PREVIEW_LENGTH;
  let end = 0;
  for (const character of text) {
    remaining -= character === "\n" ? PREVIEW_LINE_BREAK_COST : 1;
    if (remaining < 0) break;
    end += character.length;
  }
  if (end === text.length) return { text, truncated: false };

  let preview = text.slice(0, end).trimEnd();
  if (end > 0 && !/\s/.test(text.charAt(end))) {
    const lastSpace = preview.search(/\s+\S*$/u);
    if (lastSpace > 0 && preview.length - lastSpace <= 24)
      preview = preview.slice(0, lastSpace);
  }
  return { text: preview, truncated: true };
}

const blockMarks: ReadonlySet<ContentMark["kind"]> = new Set([
  "paragraph",
  "heading",
  "quote",
  "code_block",
  "list",
  "list_item",
]);
const POST_PREVIEW_LENGTH = 320;
const PREVIEW_LINE_BREAK_COST = 32;

const PostContent = memo(function PostContent({
  post,
  onTarget,
  onProfile,
  onHashtag,
  openLink,
  onEmoji,
  focused,
}: Pick<
  SocialPostRowProps,
  "post" | "onTarget" | "onProfile" | "onHashtag" | "openLink"
> & {
  focused: boolean;
  onEmoji: (emoji: CustomEmoji) => void;
}) {
  const { t } = useTranslation("social");
  const [expanded, setExpanded] = useRecyclingState(false);
  const expandPreview = () => setExpanded(true);
  // Native gives plain-text posts the same immutable wire document as rich
  // posts. Flatten this common case once per document instead of allocating
  // spans, marks, and callbacks for each text node on every row render.
  const plainText = useMemo(() => plainPostText(post.content), [post.content]);
  const preview = useMemo(
    () =>
      plainText === null || focused || expanded
        ? null
        : plainPostPreview(plainText),
    [expanded, focused, plainText],
  );

  if (plainText !== null) {
    const text = preview?.text ?? plainText;
    return (
      <View style={styles.content}>
        <Ink
          accessibilityActions={
            preview?.truncated
              ? [{ name: "expand", label: t("post.readMore") }]
              : undefined
          }
          onAccessibilityAction={preview?.truncated ? expandPreview : undefined}
          kind="body"
          style={focused && styles.detailText}
        >
          {text}
          {preview?.truncated ? (
            <>
              {text ? "… " : ""}
              <Text
                accessibilityRole="button"
                onPress={(event) => {
                  event.stopPropagation();
                  expandPreview();
                }}
                style={styles.readMore}
              >
                {t("post.readMore")}
              </Text>
            </>
          ) : null}
        </Ink>
      </View>
    );
  }

  let remaining = focused || expanded ? Infinity : POST_PREVIEW_LENGTH;
  let truncated = false;
  const blocks: ReactNode[] = [];
  let spans: ReactNode[] = [];
  const marks: { mark: ContentMark; next?: number }[] = [];
  const authorNames = new Map(
    post.mentions.map((profile) => [
      profile.public_key,
      profileLabel(profile, profile.public_key.slice(0, 8)),
    ]),
  );
  const flush = () => {
    if (!spans.length) return;
    blocks.push(
      <Ink
        key={blocks.length}
        accessibilityActions={
          truncated
            ? [{ name: "expand", label: t("post.readMore") }]
            : undefined
        }
        onAccessibilityAction={truncated ? expandPreview : undefined}
        kind={
          marks.some(({ mark }) => mark.kind === "heading") ? "heading" : "body"
        }
        style={[
          focused && styles.detailText,
          marks.some(({ mark }) => mark.kind === "quote") && styles.quoteBody,
        ]}
      >
        {spans}
      </Ink>,
    );
    spans = [];
  };
  const link = (key: number, label: string, action: () => void) => (
    <Text
      key={key}
      accessibilityRole="link"
      onPress={(event) => {
        event.stopPropagation();
        action();
      }}
      style={styles.link}
    >
      {label}
    </Text>
  );
  const append = (
    text: string,
    render: (part: string) => ReactNode = (part) => part,
  ) => {
    if (!text) return;
    if (remaining === Infinity) {
      spans.push(render(text));
      return;
    }
    if (!spans.length && blocks.length) remaining -= PREVIEW_LINE_BREAK_COST;
    let end = 0;
    for (const character of text) {
      remaining -= character === "\n" ? PREVIEW_LINE_BREAK_COST : 1;
      if (remaining < 0) {
        truncated = true;
        break;
      }
      end += character.length;
    }
    let part = truncated ? text.slice(0, end).trimEnd() : text;
    if (truncated && end > 0 && !/\s/.test(text.charAt(end))) {
      const lastSpace = part.search(/\s+\S*$/u);
      if (lastSpace > 0 && part.length - lastSpace <= 24) {
        part = part.slice(0, lastSpace);
      }
    }
    if (part) spans.push(render(part));
  };

  for (const [index, node] of post.content?.nodes.entries() ?? []) {
    if (truncated) break;
    switch (node.kind) {
      case "start": {
        const mark = node.mark;
        if (blockMarks.has(mark.kind) || mark.kind === "image") flush();
        const entry = {
          mark,
          next: mark.kind === "list" ? (mark.start ?? undefined) : undefined,
        };
        if (mark.kind === "list_item") {
          const list = marks.findLast(({ mark }) => mark.kind === "list");
          append(
            list?.next === undefined ? "\u2022 " : String(list.next++) + ". ",
          );
        }
        marks.push(entry);
        if (mark.kind === "image") {
          blocks.push(
            <SocialMedia
              key={blocks.length}
              attachment={inlineImage(mark.url, t("post.articleImage"))}
              compact
            />,
          );
        }
        break;
      }
      case "end": {
        const end = marks.at(-1)?.mark;
        if (end && blockMarks.has(end.kind)) flush();
        marks.pop();
        break;
      }
      case "text":
      case "code": {
        if (marks.some(({ mark }) => mark.kind === "image")) break;
        const enclosing = marks.findLast(
          ({ mark }) => mark.kind === "link",
        )?.mark;
        append(node.text, (part) =>
          enclosing?.kind === "link" ? (
            link(index, part, () => openLink(enclosing.url))
          ) : (
            <Text
              key={index}
              style={markStyle(
                marks.map(({ mark }) => mark.kind),
                node.kind === "code",
              )}
            >
              {part}
            </Text>
          ),
        );
        break;
      }
      case "soft_break":
        append(" ");
        break;
      case "hard_break":
        append("\n");
        break;
      case "rule":
        flush();
        blocks.push(<View key={blocks.length} style={styles.rule} />);
        break;
      case "hashtag":
        append("#" + node.name, (part) =>
          link(index, part, () => onHashtag(node.name)),
        );
        break;
      case "mention":
        append(
          "@" +
            (authorNames.get(node.public_key) ?? node.public_key.slice(0, 8)),
          (part) => link(index, part, () => onProfile(node.public_key)),
        );
        break;
      case "event":
        append(t("post.referencedPost"), (part) =>
          link(index, part, () => onTarget({ kind: "event", id: node.id })),
        );
        break;
      case "address":
        append(t("post.referencedPost"), (part) =>
          link(index, part, () =>
            onTarget({
              kind: "address",
              coordinate: [
                node.address_kind,
                node.author,
                node.identifier,
              ].join(":"),
            }),
          ),
        );
        break;
      case "link":
        append(node.label, (part) =>
          link(index, part, () => openLink(node.url)),
        );
        break;
      case "emoji": {
        const label = ":" + node.shortcode + ":";
        append(label, (part) =>
          link(index, part, () => onEmoji({ label, url: node.image_url })),
        );
        break;
      }
      default: {
        const exhaustive: never = node;
        void exhaustive;
      }
    }
  }
  if (truncated) {
    if (spans.length) spans.push("… ");
    spans.push(
      <Text
        key="read-more"
        accessibilityRole="button"
        onPress={(event) => {
          event.stopPropagation();
          expandPreview();
        }}
        style={styles.readMore}
      >
        {t("post.readMore")}
      </Text>,
    );
  }
  flush();
  return blocks.length > 0 ? (
    <View style={styles.content}>{blocks}</View>
  ) : null;
});

function markStyle(
  marks: ContentMark["kind"][],
  inlineCode: boolean,
): TextStyle {
  return {
    fontWeight: marks.includes("strong") ? "700" : undefined,
    fontStyle: marks.includes("emphasis") ? "italic" : undefined,
    textDecorationLine: marks.includes("strikethrough")
      ? "line-through"
      : undefined,
    fontFamily:
      inlineCode || marks.includes("code_block") ? "monospace" : undefined,
  };
}

function ReferenceCard({
  label,
  profile,
  text,
  target,
  onTarget,
  onProfile,
}: {
  label: string;
  profile?: SocialProfile;
  text?: string | null;
  target: SocialTarget;
  onTarget(target: SocialTarget): void;
  onProfile(key: string): void;
}) {
  const { t } = useTranslation("social");
  const key = profile?.public_key;
  const name = profile
    ? profileLabel(profile, t("post.unknownAuthor"))
    : undefined;
  return (
    <Pressable
      accessibilityRole="button"
      onPress={() => onTarget(target)}
      style={styles.reference}
    >
      <Ink kind="caption" muted>
        {label}
      </Ink>
      {profile && name ? (
        <Pressable
          accessibilityRole="button"
          onPress={(event) => {
            event.stopPropagation();
            if (key) onProfile(key);
          }}
        >
          <Ink kind="label">{name}</Ink>
        </Pressable>
      ) : null}
      {text ? (
        <Ink numberOfLines={3}>{text}</Ink>
      ) : (
        <Ink muted>{t("post.referenceUnavailable")}</Ink>
      )}
    </Pressable>
  );
}

function TargetCard({
  label,
  target,
  onTarget,
}: {
  label: string;
  target: SocialTarget;
  onTarget(target: SocialTarget): void;
}) {
  return (
    <Pressable
      accessibilityRole="button"
      onPress={() => onTarget(target)}
      style={styles.target}
    >
      <Ink kind="caption" muted>
        {label}
      </Ink>
      <Ink kind="label" style={styles.link}>
        {targetLabel(target)}
      </Ink>
    </Pressable>
  );
}

function targetLabel(target: SocialTarget) {
  switch (target.kind) {
    case "event":
      return target.id.slice(0, 12);
    case "address":
      return target.coordinate;
    case "external":
      return target.identifier;
  }
}

function profileLabel(profile: SocialProfile, fallback: string) {
  return profile.display_name?.trim() || profile.name?.trim() || fallback;
}

function PostTime({ seconds, visible }: { seconds: number; visible: boolean }) {
  const { t, i18n } = useTranslation("social");
  const locale = i18n.resolvedLanguage;
  const subscribe = useCallback(
    (listener: () => void) =>
      visible ? subscribePostTime(seconds, listener) : () => {},
    [visible, seconds],
  );
  const getLabel = useCallback(() => {
    const relative = relativePostTime(seconds, Date.now());
    if (!relative) return formatPostDate(seconds, locale);
    const { unit, count } = relative;
    if (unit === "day") return t("post.daysAgo", { count });
    if (unit === "hour") return t("post.hoursAgo", { count });
    return count ? t("post.minutesAgo", { count }) : t("post.justNow");
  }, [locale, seconds, t]);
  const label = useSyncExternalStore(subscribe, getLabel, getLabel);
  return (
    <Ink kind="caption" muted numberOfLines={1}>
      {label}
    </Ink>
  );
}

function PostDate({ seconds }: { seconds: number }) {
  const { i18n } = useTranslation("social");
  const locale = i18n.resolvedLanguage;
  const label = useMemo(
    () => formatPostDate(seconds, locale, true),
    [locale, seconds],
  );
  return label ? (
    <Ink kind="caption" muted>
      {label}
    </Ink>
  ) : null;
}

function inlineImage(url: string, alt: string): SocialAttachment {
  return {
    url,
    mime_type: null,
    sha256: null,
    size: null,
    width: null,
    height: null,
    alt,
    blurhash: null,
    preview_url: null,
    preview_sha256: null,
    fallbacks: [],
    blossom_author: null,
  };
}

function kindLabel(kind: SocialPost["kind"], t: (key: string) => string) {
  switch (kind) {
    case "note":
      return t("post.kind.note");
    case "picture":
      return t("post.kind.picture");
    case "video":
      return t("post.kind.video");
    case "article":
      return t("post.kind.article");
    case "comment":
      return t("post.kind.comment");
    case "repost":
      return t("post.kind.repost");
    case "poll":
      return t("post.kind.poll");
    default: {
      const exhaustive: never = kind;
      return exhaustive;
    }
  }
}

function visibilityText(
  visibility: SocialPost["visibility"],
  t: (key: string) => string,
) {
  switch (visibility) {
    case "expired":
      return t("post.expired");
    case "withdrawn":
      return t("post.withdrawn");
    case "muted":
      return t("post.muted");
    case "superseded":
      return t("post.superseded");
    case "blocked":
      return t("post.blocked");
    case "hidden":
      return t("post.hidden");
    case "filtered":
      return t("post.filtered");
    case "distance_unavailable":
      return t("post.distanceUnavailable");
    case "moderation_unavailable":
      return t("post.moderationUnavailable");
    case "visible":
    case "sensitive":
      return "";
    default: {
      const exhaustive: never = visibility;
      return exhaustive;
    }
  }
}

const styles = StyleSheet.create(({ colors, space }) => ({
  row: {
    paddingVertical: space.md,
    paddingHorizontal: space.md,
    borderBottomWidth: StyleSheet.hairlineWidth,
    borderColor: colors.line,
    gap: space.sm,
  },
  detail: { paddingTop: space.lg, gap: space.md },
  detailText: { fontSize: 18, lineHeight: 25 },
  header: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: space.sm,
  },
  headerWithMenu: {
    minHeight: POST_MENU_SIZE,
    paddingEnd: POST_MENU_SIZE + space.xs,
  },
  menu: {
    position: "absolute",
    top: space.md,
    end: space.md,
    width: POST_MENU_SIZE,
    height: POST_MENU_SIZE,
    zIndex: 1,
  },
  detailMenu: { top: space.lg },
  author: {
    flexShrink: 1,
    minWidth: 0,
    flexDirection: "row",
    alignItems: "center",
    gap: space.sm,
  },
  detailAuthor: { flex: 1 },
  authorText: { flexShrink: 1, minWidth: 0, gap: 2 },
  warning: {
    flexDirection: "row",
    alignItems: "center",
    padding: space.sm,
    borderRadius: 12,
    gap: space.xs,
  },
  warningText: { flex: 1 },
  reveal: {
    minHeight: 54,
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "center",
    gap: space.sm,
    borderRadius: 14,
  },
  content: { gap: space.sm },
  link: { color: colors.accent, textDecorationLine: "underline" },
  readMore: { color: colors.accent, fontWeight: "600" },
  quoteBody: {
    borderStartWidth: 2,
    borderStartColor: colors.line,
    paddingStart: space.sm,
  },
  rule: {
    borderBottomWidth: StyleSheet.hairlineWidth,
    borderColor: colors.line,
  },
  reference: {
    width: "100%",
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: colors.line,
    borderRadius: 14,
    padding: space.sm,
    gap: space.xs,
  },
  target: {
    width: "100%",
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: colors.line,
    borderRadius: 14,
    padding: space.sm,
    gap: space.xs,
  },
  poll: {
    width: "100%",
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: colors.line,
    borderRadius: 14,
    padding: space.sm,
    gap: space.xs,
  },
  pollChoice: {
    flexDirection: "row",
    justifyContent: "space-between",
    gap: space.sm,
  },
  pollLabel: { flex: 1 },
}));
