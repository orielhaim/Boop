import { memo, useMemo, useState, type ReactNode } from "react";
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
  SocialTarget,
} from "@/core/social/native";
import { useTheme } from "@/theme";
import { SocialMedia, SocialMediaGallery } from "./media";

type CustomEmoji = { label: string; url: string };

export type SocialPostRowProps = {
  post: SocialPost;
  focused?: boolean;
  visible?: boolean;
  onTarget(target: SocialTarget): void;
  onProfile(key: string): void;
  onHashtag(hashtag: string): void;
  openLink(value: string): void;
};

export const SocialPostRow = memo(function SocialPostRow({
  post,
  focused = false,
  visible = true,
  onTarget,
  onProfile,
  onHashtag,
  openLink,
}: SocialPostRowProps) {
  const { t, i18n } = useTranslation("social");
  const { colors } = useTheme();
  const [revealed, setRevealed] = useState<string>();
  const [emoji, setEmoji] = useState<CustomEmoji>();
  const showSensitive = revealed === post.id;
  const supported =
    post.visibility === "visible" || post.visibility === "sensitive";
  const hiddenText = visibilityText(post.visibility, t);
  const authorLabel = profileLabel(post.author, post.author.public_key);
  const dateLabel = useMemo(() => {
    const createdAt = new Date(post.created_at * 1000);
    return Number.isFinite(createdAt.getTime())
      ? new Intl.DateTimeFormat(i18n.resolvedLanguage, {
          dateStyle: "medium",
          timeStyle: "short",
        }).format(createdAt)
      : "";
  }, [i18n.resolvedLanguage, post.created_at]);
  const quote =
    post.quote?.preview?.visibility === "visible"
      ? post.quote.preview
      : undefined;
  const repost =
    post.repost?.preview?.visibility === "visible"
      ? post.repost.preview
      : undefined;

  if (emoji && (!visible || !supported)) setEmoji(undefined);

  if (!supported) {
    return (
      <View style={[styles.row, { borderColor: colors.line }]}>
        <Ink muted>{hiddenText}</Ink>
      </View>
    );
  }

  return (
    <View
      style={[
        styles.row,
        focused && styles.focused,
        { borderColor: colors.line },
      ]}
    >
      <View style={styles.header}>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={t("post.openProfile", { name: authorLabel })}
          onPress={() => onProfile(post.author.public_key)}
          style={styles.author}
        >
          <Avatar
            name={authorLabel}
            publicKey={post.author.public_key}
            size="sm"
            autoLoad={false}
          />
          <View style={styles.authorText}>
            <Ink kind="label" numberOfLines={1}>
              {authorLabel}
            </Ink>
            <Ink kind="caption" muted numberOfLines={1}>
              {dateLabel}
            </Ink>
          </View>
        </Pressable>
        {post.kind !== "note" && (
          <Ink kind="caption" muted>
            {kindLabel(post.kind, t)}
          </Ink>
        )}
      </View>

      {post.title &&
      supported &&
      (post.visibility !== "sensitive" || showSensitive) ? (
        <Ink kind="heading">{post.title}</Ink>
      ) : null}

      {post.content_warning ? (
        <View style={[styles.warning, { backgroundColor: colors.selected }]}>
          <Icon name="warning" size={18} />
          <Ink kind="label" style={styles.warningText}>
            {post.content_warning}
          </Ink>
        </View>
      ) : null}

      {post.visibility === "sensitive" && !showSensitive ? (
        <Pressable
          accessibilityRole="button"
          onPress={() => setRevealed(post.id)}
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
              onEmoji={setEmoji}
              visible={visible}
            />
          ) : null}
          {post.reply_to ? (
            <TargetCard
              label={t("post.replyingTo")}
              target={post.reply_to}
              onTarget={onTarget}
            />
          ) : null}
          <SocialMediaGallery
            attachments={post.attachments}
            visible={visible}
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
          {post.poll ? <PollCard poll={post.poll} /> : null}
          <Engagement
            post={post}
            onTarget={focused ? undefined : onTarget}
            onEmoji={setEmoji}
          />
          {emoji && visible ? (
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
      )}
    </View>
  );
});

type ContentMark = Extract<
  SocialDocument["nodes"][number],
  { kind: "start" }
>["mark"];
const blockMarks: ReadonlySet<ContentMark["kind"]> = new Set([
  "paragraph",
  "heading",
  "quote",
  "code_block",
  "list",
  "list_item",
]);

function PostContent({
  post,
  onTarget,
  onProfile,
  onHashtag,
  openLink,
  onEmoji,
  visible,
}: Pick<
  SocialPostRowProps,
  "post" | "onTarget" | "onProfile" | "onHashtag" | "openLink"
> & {
  visible: boolean;
  onEmoji: (emoji: CustomEmoji) => void;
}) {
  const { t } = useTranslation("social");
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
        kind={
          marks.some(({ mark }) => mark.kind === "heading") ? "heading" : "body"
        }
        style={
          marks.some(({ mark }) => mark.kind === "quote")
            ? styles.quoteBody
            : undefined
        }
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
      onPress={action}
      style={styles.link}
    >
      {label}
    </Text>
  );

  for (const [index, node] of post.content?.nodes.entries() ?? []) {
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
          spans.push(
            list?.next === undefined ? "\u2022 " : String(list.next++) + ". ",
          );
        }
        marks.push(entry);
        if (mark.kind === "image") {
          blocks.push(
            <SocialMedia
              key={blocks.length}
              attachment={inlineImage(mark.url, t("post.articleImage"))}
              visible={visible}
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
        spans.push(
          enclosing?.kind === "link" ? (
            link(index, node.text, () => openLink(enclosing.url))
          ) : (
            <Text
              key={index}
              style={markStyle(
                marks.map(({ mark }) => mark.kind),
                node.kind === "code",
              )}
            >
              {node.text}
            </Text>
          ),
        );
        break;
      }
      case "soft_break":
        spans.push(" ");
        break;
      case "hard_break":
        spans.push("\n");
        break;
      case "rule":
        flush();
        blocks.push(<View key={blocks.length} style={styles.rule} />);
        break;
      case "hashtag":
        spans.push(link(index, "#" + node.name, () => onHashtag(node.name)));
        break;
      case "mention":
        spans.push(
          link(
            index,
            "@" +
              (authorNames.get(node.public_key) ?? node.public_key.slice(0, 8)),
            () => onProfile(node.public_key),
          ),
        );
        break;
      case "event":
        spans.push(
          link(index, t("post.referencedPost"), () =>
            onTarget({ kind: "event", id: node.id }),
          ),
        );
        break;
      case "address":
        spans.push(
          link(index, t("post.referencedPost"), () =>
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
        spans.push(link(index, node.label, () => openLink(node.url)));
        break;
      case "emoji": {
        const label = ":" + node.shortcode + ":";
        spans.push(
          link(index, label, () => onEmoji({ label, url: node.image_url })),
        );
        break;
      }
      default: {
        const exhaustive: never = node;
        void exhaustive;
      }
    }
  }
  flush();
  return blocks.length > 0 ? (
    <View style={styles.content}>{blocks}</View>
  ) : null;
}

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

function PollCard({ poll }: { poll: SocialPost["poll"] }) {
  const { t } = useTranslation("social");
  if (!poll) return null;
  return (
    <View style={styles.poll}>
      {poll.choices.map(({ choice, known_votes, selected }) => (
        <View key={choice.id} style={styles.pollChoice}>
          <Ink style={styles.pollLabel}>
            {selected
              ? `${choice.label} · ${t("post.yourVote")}`
              : choice.label}
          </Ink>
          <Ink kind="caption" muted>
            {t("post.knownVotes", { count: known_votes })}
          </Ink>
        </View>
      ))}
      <Ink kind="caption" muted>
        {poll.scan_limited ? t("post.pollPartial") : t("post.pollObserved")}
      </Ink>
    </View>
  );
}

function Engagement({
  post,
  onTarget,
  onEmoji,
}: {
  post: SocialPost;
  onTarget?: SocialPostRowProps["onTarget"];
  onEmoji: (emoji: CustomEmoji) => void;
}) {
  const { t, i18n } = useTranslation("social");
  const counts = [
    ["post.reposts", post.engagement.known_reposts],
    ["post.quotes", post.engagement.known_quotes],
  ] as const;
  const hasReactions = post.engagement.reactions.length > 0;
  const replies = post.engagement.known_replies;
  const hasCounts = replies > 0 || counts.some(([, count]) => count > 0);
  const format = useMemo(
    () => new Intl.NumberFormat(i18n.resolvedLanguage),
    [i18n.resolvedLanguage],
  );
  if (!onTarget && !hasCounts && !hasReactions && !post.engagement.scan_limited)
    return null;
  return (
    <View style={styles.engagement}>
      {onTarget ? (
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={t("post.openThread")}
          onPress={() => onTarget({ kind: "event", id: post.id })}
          style={styles.reply}
        >
          <Icon name="chat" size={17} />
          <Ink kind="caption" muted>
            {format.format(replies)}
          </Ink>
        </Pressable>
      ) : replies > 0 ? (
        <Ink kind="caption" muted>
          {t("post.replies", { count: replies })}
        </Ink>
      ) : null}
      {counts
        .filter(([, count]) => count > 0)
        .map(([label, count]) => (
          <Ink key={label} kind="caption" muted>
            {t(label, { count })}
          </Ink>
        ))}
      {post.engagement.reactions.map(({ reaction, known_count }) => {
        const label = reaction.text + " " + format.format(known_count);
        const url = reaction.emoji_url;
        return url ? (
          <Pressable
            key={reaction.text + url}
            accessibilityRole="button"
            accessibilityLabel={t("post.customReaction", { label })}
            onPress={() => onEmoji({ label: reaction.text, url })}
            hitSlop={8}
          >
            <Ink kind="caption" style={styles.link}>
              {label}
            </Ink>
          </Pressable>
        ) : (
          <Ink key={reaction.text} kind="caption" muted>
            {label}
          </Ink>
        );
      })}
      {post.engagement.scan_limited ? (
        <Ink kind="caption" muted>
          {t("post.engagementPartial")}
        </Ink>
      ) : null}
    </View>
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
  return profile.display_name || profile.name || fallback;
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
    gap: space.sm,
  },
  focused: { borderRadius: 18, borderWidth: 1, borderBottomWidth: 1 },
  header: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: space.sm,
  },
  author: {
    flex: 1,
    minWidth: 0,
    flexDirection: "row",
    alignItems: "center",
    gap: space.sm,
  },
  authorText: { minWidth: 0, gap: 2 },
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
  engagement: {
    width: "100%",
    flexDirection: "row",
    flexWrap: "wrap",
    alignItems: "center",
    gap: space.md,
  },
  reply: {
    flexDirection: "row",
    alignItems: "center",
    minWidth: 44,
    minHeight: 44,
    gap: space.xs,
  },
}));
