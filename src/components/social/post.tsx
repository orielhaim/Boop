import { useRecyclingState } from "@legendapp/list/react-native";
import {
  memo,
  useCallback,
  useContext,
  useMemo,
  useState,
  useSyncExternalStore,
  type ReactNode,
} from "react";
import { Pressable, Text, View, type TextStyle } from "react-native";
import { useTranslation } from "react-i18next";
import { StyleSheet } from "react-native-unistyles";
import { GlassSheet } from "@/components/glassyui/glass-sheet";
import { Avatar, Icon, Ink } from "@/components/ui/kit";
import { useLinkMenu } from "@/components/ui/link-menu";
import type {
  SocialAttachment,
  SocialContentReference,
  SocialDocument,
  SocialPost,
  SocialProfile,
  SocialSessionHandle,
  SocialTarget,
} from "@/core/social/native";
import {
  postPreview,
  postDisplayNodes,
  postPreviewLength,
  lineBreakCost,
  previewLink,
  markedLinkLabel,
  socialWebURL,
} from "@/core/social/post-preview";
import type { ThreadLink } from "@/core/social/projection";
import { isolateText } from "@/i18n/format";
import type { OutgoingReply } from "@/core/social/wire";
import { useLocal } from "@/services/local-context";
import { router } from "expo-router";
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
  link?: ThreadLink;
  visible?: boolean;
  active: boolean;
  showReplyReference?: boolean;
  afterActions?: ReactNode;
  onTarget(target: SocialTarget): void;
  onProfile(key: string, profile?: SocialProfile): void;
  onHashtag(hashtag: string): void;
  openLink(value: string, reviewed?: boolean): void;
  allowHideRecommendation?: boolean;
};

export const SocialPostRow = memo(function SocialPostRow({
  post,
  session,
  focused = false,
  link,
  visible = true,
  active,
  showReplyReference = true,
  afterActions,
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
    () => onProfile(post.author.public_key, post.author),
    [onProfile, post.author],
  );
  const supported =
    post.visibility === "visible" || post.visibility === "sensitive";
  const contentRevealed = post.visibility !== "sensitive" || showSensitive;
  const topics = useMemo(() => {
    const standalone = new Set(post.topics);
    if (standalone.size) {
      for (const node of post.content?.nodes ?? []) {
        if (node.kind === "hashtag") standalone.delete(node.name);
      }
    }
    return [...standalone];
  }, [post.content, post.topics]);
  const mediaOwner = useMemo(
    () => ({
      id: post.id,
      visible: active && visible && contentRevealed,
      session,
      automatic: true,
    }),
    [post.id, active, visible, contentRevealed, session],
  );
  const hiddenText = visibilityText(post.visibility, t);
  const authorLabel = profileLabel(post.author, t("post.unknownAuthor"));
  if (emoji && (emoji.postId !== post.id || !active || !supported))
    setEmoji(undefined);

  if (!supported) {
    return (
      <View style={styles.row}>
        <Ink muted>{hiddenText}</Ink>
      </View>
    );
  }

  const ancestor = link === "start" || link === "middle";
  const avatar = (
    <Avatar
      name={authorLabel}
      publicKey={post.author.public_key}
      size={focused ? "dock" : "md"}
      autoLoad={false}
    />
  );
  return (
    <SocialMediaOwner value={mediaOwner}>
      <View
        style={[
          styles.row,
          focused && styles.detail,
          focused &&
            Boolean(afterActions) &&
            contentRevealed &&
            styles.withMenu,
          ancestor && styles.ancestor,
        ]}
      >
        {link ? (
          <View
            style={styles.threadLine}
            pointerEvents="none"
            accessible={false}
          >
            {link !== "start" ? (
              <View
                style={[
                  styles.stroke,
                  { height: (focused ? space.lg : space.md) - space.xs },
                ]}
              />
            ) : null}
            {ancestor ? (
              <View style={[styles.stroke, styles.downstroke]} />
            ) : null}
          </View>
        ) : null}
        <Pressable
          accessible={false}
          focusable={false}
          disabled={focused}
          hitSlop={space.md}
          onPress={openThread}
          style={({ pressed }) => [styles.content, pressed && styles.pressed]}
        >
          <View
            style={[
              styles.header,
              session && styles.headerWithMenu,
              ancestor && styles.ancestorHeader,
              link && styles.linkedHeader,
            ]}
          >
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
              style={({ pressed }) => [
                styles.author,
                focused && styles.detailAuthor,
                pressed && styles.pressed,
              ]}
            >
              {link ? <View style={styles.avatarSlot}>{avatar}</View> : avatar}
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

          {post.summary &&
            contentRevealed &&
            post.summary !== post.content?.original && (
              <Ink muted kind="body" numberOfLines={focused ? undefined : 3}>
                {post.summary}
              </Ink>
            )}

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
              {topics.length ? (
                <Ink kind="caption">
                  {topics.map((name) => (
                    <Text
                      key={name}
                      accessibilityRole="button"
                      style={styles.link}
                      onPress={(event) => {
                        event.stopPropagation();
                        onHashtag(name);
                      }}
                    >
                      {isolateText("#" + name)}
                      {"  "}
                    </Text>
                  ))}
                </Ink>
              ) : null}
              {post.reply_to && showReplyReference ? (
                <ReferenceCard
                  label={t("post.replyingTo")}
                  reference={post.reply_to}
                  visible={visible}
                  onTarget={focused ? onTarget : openThread}
                  onProfile={onProfile}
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
                  reference={post.quote}
                  visible={visible}
                  onTarget={onTarget}
                  onProfile={onProfile}
                />
              ) : null}
              {post.repost ? (
                <ReferenceCard
                  label={t("post.repostedPost")}
                  reference={post.repost}
                  visible={visible}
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
              afterActions={focused ? afterActions : undefined}
              menuStyle={[styles.menu, focused && styles.detailMenu]}
              previewReaction={previewEmoji}
            />
            {emoji && active ? (
              <GlassSheet
                title={emoji.label}
                open
                onOpenChange={(open) => {
                  if (!open) setEmoji(undefined);
                }}
              >
                <SocialMedia
                  attachment={inlineImage(emoji.url, emoji.label)}
                  compact
                />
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

const blockMarks: ReadonlySet<ContentMark["kind"]> = new Set([
  "paragraph",
  "heading",
  "quote",
  "code_block",
  "list",
  "list_item",
]);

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
  const menu = useLinkMenu(post.id);
  const [expanded, setExpanded] = useRecyclingState(false);
  const expandPreview = () => setExpanded(true);
  // Native gives plain-text posts the same immutable wire document as rich
  // posts. Flatten this common case once per document instead of allocating
  // spans, marks, and callbacks for each text node on every row render.
  const plainText = useMemo(() => plainPostText(post.content), [post.content]);
  const preview = useMemo(
    () =>
      plainText === null || focused || expanded ? null : postPreview(plainText),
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

  let remaining = focused || expanded ? Infinity : postPreviewLength;
  let truncated = false;
  const blocks: ReactNode[] = [];
  let spans: ReactNode[] = [];
  const marks: { mark: ContentMark; next?: number; label?: string }[] = [];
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
  const link = (
    key: number,
    label: string,
    action: (reviewed?: boolean) => void,
    destination?: string,
    sourceLabel?: string,
  ) => (
    <Text
      key={key}
      accessibilityRole={destination ? "link" : "button"}
      accessibilityLabel={
        sourceLabel !== undefined && sourceLabel !== destination
          ? destination
          : undefined
      }
      {...(destination
        ? menu.bind({
            url: destination,
            label: sourceLabel,
            open: socialWebURL(destination) ? action : undefined,
          })
        : {
            onPress(event) {
              event.stopPropagation();
              action();
            },
          })}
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
    if (!spans.length && blocks.length) remaining -= lineBreakCost;
    const preview = postPreview(text, remaining);
    remaining = preview.remaining;
    truncated = preview.truncated;
    if (preview.text) spans.push(render(preview.text));
  };

  const nodes = postDisplayNodes(post.content?.nodes ?? [], post.attachments);
  for (const [index, node] of nodes.entries()) {
    if (truncated) break;
    switch (node.kind) {
      case "start": {
        const mark = node.mark;
        if (blockMarks.has(mark.kind) || mark.kind === "image") flush();
        const entry = {
          mark,
          label:
            mark.kind === "link" && post.content
              ? markedLinkLabel(nodes, index)
              : undefined,
          next: mark.kind === "list" ? (mark.start ?? undefined) : undefined,
        };
        if (mark.kind === "list_item") {
          const list = marks.findLast(({ mark }) => mark.kind === "list");
          append(
            list?.next === undefined ? "\u2022 " : String(list.next++) + ". ",
          );
        }
        marks.push(entry);
        if (
          mark.kind === "image" &&
          !post.attachments.some((item) => item.url === mark.url)
        ) {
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
        const owner = marks.findLast(({ mark }) => mark.kind === "link");
        const enclosing = owner?.mark;
        append(node.text, (part) =>
          enclosing?.kind === "link" ? (
            link(
              index,
              part,
              (reviewed) => openLink(enclosing.url, reviewed),
              enclosing.url,
              owner?.label ?? node.text,
            )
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
      case "link": {
        const label =
          focused || expanded ? node.label : previewLink(node.label, node.url);
        append(label, (part) =>
          link(
            index,
            isolateText(part),
            (reviewed) => openLink(node.url, reviewed),
            node.url,
            node.label,
          ),
        );
        break;
      }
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

export function OutgoingThreadReply({ reply }: { reply: OutgoingReply }) {
  const { identity, initialProfile } = useLocal();
  const { t } = useTranslation("social");
  const { colors } = useTheme();
  const name = initialProfile.name || t("composer.you");
  return (
    <View style={styles.row}>
      <View style={styles.content}>
        <View style={styles.author}>
          <Avatar
            publicKey={identity.publicKey}
            autoLoad={false}
            name={name}
            size="md"
          />
          <View style={styles.authorText}>
            <Ink kind="label" numberOfLines={1}>
              {name}
            </Ink>
            <PostTime seconds={reply.created_at} visible />
          </View>
        </View>
        <Ink>{reply.text}</Ink>
      </View>
      {reply.failed ? (
        <Pressable
          accessibilityRole="button"
          style={styles.failedReply}
          onPress={() => router.push("/social-compose/publications")}
        >
          <Icon name="warning" size={17} color={colors.danger} />
          <Ink kind="caption">{t("composer.replyFailed")}</Ink>
        </Pressable>
      ) : null}
    </View>
  );
}

export function ReferenceCard({
  label,
  reference,
  visible,
  onTarget,
  onProfile,
}: {
  label: string;
  reference: SocialContentReference;
  visible: boolean;
  onTarget?(target: SocialTarget): void;
  onProfile?(key: string, profile?: SocialProfile): void;
}) {
  const { t } = useTranslation("social");
  const owner = useContext(SocialMediaOwner);
  const preview =
    reference.preview?.visibility === "visible" ? reference.preview : null;
  if (!preview) return <UnavailablePost />;
  const name = profileLabel(preview.author, t("post.unknownAuthor"));
  const attachment = reference.preview_attachment;
  const excerpt = attachment
    ? preview.excerpt?.replace(attachment.url, "").trim()
    : preview.excerpt;
  return (
    <Pressable
      accessibilityRole={onTarget ? "button" : undefined}
      accessibilityHint={label}
      disabled={!onTarget}
      onPress={(event) => {
        event.stopPropagation();
        onTarget?.(reference.target);
      }}
      style={({ pressed }) => [styles.reference, pressed && styles.pressed]}
    >
      <View style={styles.referenceHeader}>
        <Pressable
          accessibilityRole={onProfile ? "button" : undefined}
          disabled={!onProfile}
          accessibilityLabel={t("post.openProfile", { name })}
          hitSlop={space.xs}
          onPress={(event) => {
            event.stopPropagation();
            onProfile?.(preview.author.public_key, preview.author);
          }}
          style={styles.referenceAuthor}
        >
          <Avatar
            name={name}
            publicKey={preview.author.public_key}
            autoLoad={false}
            size="xs"
          />
          <Ink numberOfLines={1} kind="label" style={styles.referenceName}>
            {name}
          </Ink>
        </Pressable>
        <PostTime seconds={preview.created_at} visible={visible} />
      </View>
      {preview.title ? (
        <Ink kind="label" numberOfLines={2}>
          {preview.title}
        </Ink>
      ) : null}
      {excerpt ? (
        <Ink numberOfLines={4}>{excerpt}</Ink>
      ) : !preview.title && !attachment ? (
        <Ink muted>{kindLabel(preview.kind, t)}</Ink>
      ) : null}
      {attachment ? (
        <SocialMediaOwner
          value={{
            id: preview.id,
            visible: visible && !!owner?.visible,
            session: owner?.session ?? null,
            automatic: !!owner?.automatic,
          }}
        >
          <SocialMedia attachment={attachment} compact />
        </SocialMediaOwner>
      ) : null}
    </Pressable>
  );
}

export function UnavailablePost() {
  const { t } = useTranslation("social");
  return (
    <View style={styles.reference}>
      <Ink muted>{t("post.referenceUnavailable")}</Ink>
    </View>
  );
}

function profileLabel(profile: SocialProfile, fallback: string) {
  return profile.display_name?.trim() || profile.name?.trim() || fallback;
}

export function PostTime({
  seconds,
  visible,
}: {
  seconds: number;
  visible: boolean;
}) {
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

const avatarSlot = 48;
const styles = StyleSheet.create(({ colors, space }) => ({
  row: {
    paddingVertical: space.md,
    paddingHorizontal: space.md,
    borderBottomWidth: StyleSheet.hairlineWidth,
    borderColor: colors.line,
    gap: space.xs,
  },
  failedReply: {
    minHeight: 44,
    flexDirection: "row",
    alignItems: "center",
    gap: space.xs,
  },
  pressed: { opacity: 0.8 },
  detail: { paddingTop: space.lg, gap: space.sm },
  withMenu: { paddingBottom: 0 },
  ancestor: {
    borderBottomWidth: 0,
    paddingStart: space.md + avatarSlot + space.sm,
    paddingBottom: 0,
  },
  ancestorHeader: { marginStart: -(avatarSlot + space.sm) },
  linkedHeader: { alignItems: "flex-start" },
  avatarSlot: {
    width: avatarSlot,
    height: avatarSlot,
    alignItems: "center",
    justifyContent: "center",
    alignSelf: "flex-start",
  },
  threadLine: {
    position: "absolute",
    start: space.md,
    width: avatarSlot,
    top: 0,
    bottom: 0,
    alignItems: "center",
    justifyContent: "space-between",
  },
  stroke: { width: 2, backgroundColor: colors.line },
  downstroke: {
    position: "absolute",
    top: space.md + avatarSlot + space.xs,
    bottom: 0,
    borderTopLeftRadius: 1,
    borderTopRightRadius: 1,
  },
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
    minHeight: 48,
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
  referenceHeader: {
    flexDirection: "row",
    alignItems: "center",
    gap: space.sm,
  },
  referenceAuthor: {
    flexShrink: 1,
    minWidth: 0,
    flexDirection: "row",
    alignItems: "center",
    gap: space.xs,
  },
  referenceName: { flexShrink: 1 },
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
