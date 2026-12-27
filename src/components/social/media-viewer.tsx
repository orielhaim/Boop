import { setStringAsync } from "expo-clipboard";
import { Image } from "expo-image";
import { LinearGradient } from "expo-linear-gradient";
import { StatusBar } from "expo-status-bar";
import { neventEncode } from "nostr-tools/nip19";
import {
  useLayoutEffect,
  useRef,
  useState,
  type ComponentRef,
  type ReactNode,
} from "react";
import {
  Pressable,
  ScrollView,
  Share,
  View,
  type LayoutRectangle,
} from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { useTranslation } from "react-i18next";
import { StyleSheet } from "react-native-unistyles";
import { usePersonIdentity } from "@/components/people/use-person";
import { ActionMenu } from "@/components/ui/action-menu";
import { DialogModal, useDialog } from "@/components/ui/dialog";
import { Avatar, Icon, IconButton, Ink } from "@/components/ui/kit";
import type {
  SocialAttachment,
  SocialPost,
  SocialSessionHandle,
} from "@/core/social/native";
import { directionFor, resolveLanguage } from "@/i18n";
import { ScaleCarousel } from "@/components/ui/scale-carousel";
import { useTheme } from "@/theme";
import { SocialFollowButton, SocialPostInteractions } from "./interactions";
import type { GalleryMedia } from "./media";
import { useSocialNavigation } from "./navigation";

type ViewerProps = {
  post: SocialPost;
  session: SocialSessionHandle;
  authorLabel: string;
  initialIndex: number;
  onSelect(index: number): void;
  media: ReadonlyMap<number, GalleryMedia>;
  revealed: ReadonlySet<number>;
  renderSlide: (
    attachment: SocialAttachment,
    index: number,
    selected: boolean,
  ) => ReactNode;
  openThread?: () => void;
  openProfile: () => void;
  previewReaction: (reaction: { label: string; url: string }) => void;
  onClose: () => void;
};

export function SocialMediaViewer(props: ViewerProps) {
  const { reduceMotion } = useTheme();
  return (
    <DialogModal
      animationType={reduceMotion ? "none" : "fade"}
      statusBarTranslucent
      navigationBarTranslucent
      onRequestClose={props.onClose}
    >
      <ViewerContent {...props} />
    </DialogModal>
  );
}

function ViewerContent({
  post,
  session,
  authorLabel,
  initialIndex,
  onSelect,
  media,
  revealed,
  renderSlide,
  openThread,
  openProfile,
  previewReaction,
  onClose,
}: ViewerProps) {
  const { attachments } = post;
  const { t, i18n } = useTranslation("social");
  const { colors, reduceMotion, reduceTransparency } = useTheme();
  const rtl = directionFor(resolveLanguage(i18n.resolvedLanguage)) === "rtl";
  const insets = useSafeAreaInsets();
  const dialog = useDialog();
  const navigation = useSocialNavigation();
  const { name } = usePersonIdentity(session.account);
  const [selected, setSelected] = useState(initialIndex);
  const [stage, setStage] =
    useState<Pick<LayoutRectangle, "width" | "height">>();
  const [footerHeight, setFooterHeight] = useState(0);
  const [showChrome, setShowChrome] = useState(true);
  const attachment = attachments[selected];
  const current =
    !attachment?.spoiler || revealed.has(selected)
      ? media.get(selected)
      : undefined;
  const isImage =
    current?.kind === "ready" && current.mime.startsWith("image/");
  const tiles = attachments.map((item, index) => ({ item, index }));
  if (rtl) tiles.reverse();
  const page = (index: number) =>
    rtl ? attachments.length - 1 - index : index;
  const reply = () => {
    onClose();
    navigation.reply(post);
  };
  const postUri = () => "nostr:" + neventEncode({ id: post.id });
  const share = () =>
    void Share.share({
      message: postUri(),
    }).catch(() => {});
  const viewPost = () => {
    onClose();
    openThread?.();
  };
  const caption =
    post.title ||
    post.content?.original
      .slice(0, 640)
      .split(/\s+/u)
      .filter((word) => !attachments.some((item) => word === item.url))
      .join(" ")
      .trim();

  return (
    <View style={styles.root}>
      <StatusBar style="light" />
      <View
        style={styles.stage}
        onLayout={({
          nativeEvent: {
            layout: { width, height },
          },
        }) =>
          setStage((current) =>
            current?.width === width && current.height === height
              ? current
              : { width, height },
          )
        }
      >
        {stage && stage.width > 0 && stage.height > 0 ? (
          <ScaleCarousel
            key={`${stage.width}:${rtl}`}
            data={tiles}
            itemWidth={stage.width}
            itemHeight={stage.height}
            initialIndex={page(selected)}
            selectedIndex={page(selected)}
            reduceMotion={reduceMotion}
            onSelect={(index) => {
              const next = page(index);
              setSelected(next);
              onSelect(next);
            }}
            keyExtractor={({ item, index }) => `${item.url}:${index}`}
            renderItem={({ item, index }) => {
              const source = media.get(index);
              const image =
                source?.kind === "ready" && source.mime.startsWith("image/");
              const video =
                source?.kind === "ready" && source.mime.startsWith("video/");
              return (
                <View
                  style={[
                    styles.slide,
                    video && {
                      paddingTop: insets.top + 60,
                      paddingBottom: Math.min(footerHeight, stage.height / 2),
                    },
                  ]}
                >
                  {image ? (
                    <Pressable
                      accessibilityRole="button"
                      accessibilityLabel={t(
                        showChrome
                          ? "media.hideControls"
                          : "media.showControls",
                      )}
                      accessible={!item.spoiler || revealed.has(index)}
                      disabled={
                        selected !== index ||
                        (!!item.spoiler && !revealed.has(index))
                      }
                      onPress={() => setShowChrome((visible) => !visible)}
                      style={styles.slide}
                    >
                      {renderSlide(item, index, selected === index)}
                    </Pressable>
                  ) : (
                    renderSlide(item, index, selected === index)
                  )}
                </View>
              );
            }}
          />
        ) : null}
      </View>
      <View
        pointerEvents="box-none"
        style={[
          styles.top,
          {
            top: insets.top,
            left: insets.left,
            right: insets.right,
            direction: rtl ? "rtl" : "ltr",
          },
        ]}
      >
        <IconButton
          icon={rtl ? "continue" : "back"}
          label={t("media.close")}
          onPress={onClose}
          tone="plain"
          iconColor={colors.onMedia}
          style={styles.control}
        />
        {(showChrome || !isImage) && attachments.length > 1 ? (
          <Ink kind="caption" style={[styles.ink, styles.position]}>
            {t("media.position", {
              index: selected + 1,
              count: attachments.length,
            })}
          </Ink>
        ) : null}
        {showChrome || !isImage ? (
          <ActionMenu
            label={t("post.moreActions")}
            actions={[
              { id: "copy", title: t("media.copyPostLink"), icon: "copy" },
              ...(attachment?.alt &&
              (!attachment.spoiler || current?.kind === "ready")
                ? [
                    {
                      id: "alt",
                      title: t("media.description"),
                      icon: "info" as const,
                    },
                  ]
                : []),
            ]}
            onSelect={(action) => {
              if (action === "copy")
                void setStringAsync(postUri()).catch(() => {});
              if (action === "alt" && attachment?.alt)
                void dialog.show({
                  title: t("media.description"),
                  message: attachment.alt,
                });
            }}
          >
            <View style={styles.menuControl}>
              <Icon name="moreVertical" size={22} color={colors.onMedia} />
            </View>
          </ActionMenu>
        ) : null}
      </View>
      <View
        pointerEvents={showChrome || !isImage ? "box-none" : "none"}
        accessibilityElementsHidden={!showChrome && isImage}
        importantForAccessibility={
          !showChrome && isImage ? "no-hide-descendants" : "auto"
        }
        onLayout={(event) => setFooterHeight(event.nativeEvent.layout.height)}
        style={[
          styles.footer,
          !showChrome && isImage && { opacity: 0 },
          {
            paddingBottom: insets.bottom + 12,
            paddingLeft: insets.left,
            paddingRight: insets.right,
            direction: rtl ? "rtl" : "ltr",
          },
        ]}
      >
        {reduceTransparency ? (
          <View
            pointerEvents="none"
            style={[StyleSheet.absoluteFillObject, styles.opaqueFooter]}
          />
        ) : (
          <LinearGradient
            pointerEvents="none"
            colors={["transparent", "rgba(10, 11, 15, 0.70)", "#101116"]}
            locations={[0, 0.58, 1]}
            style={StyleSheet.absoluteFillObject}
          />
        )}
        {tiles.length > 1 ? (
          <Thumbnails
            revealed={revealed}
            tiles={tiles}
            media={media}
            selected={selected}
            page={page(selected)}
            reduceMotion={reduceMotion}
            select={(index) => {
              setSelected(index);
              onSelect(index);
            }}
          />
        ) : null}
        <View style={styles.post}>
          <View style={styles.authorRow}>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={t("post.openProfile", {
                name: authorLabel,
              })}
              style={styles.author}
              onPress={() => {
                onClose();
                openProfile();
              }}
            >
              <Avatar
                name={authorLabel}
                publicKey={post.author.public_key}
                autoLoad={false}
                size="md"
              />
              <View style={styles.authorText}>
                <Ink kind="label" numberOfLines={1} style={styles.ink}>
                  {authorLabel}
                </Ink>
                {post.author.name && post.author.name !== authorLabel ? (
                  <Ink kind="caption" numberOfLines={1} style={styles.muted}>
                    {post.author.name}
                  </Ink>
                ) : null}
              </View>
            </Pressable>
            {!post.relationship.is_self &&
            post.relationship.follows !== null ? (
              <SocialFollowButton
                publicKey={post.author.public_key}
                following={post.relationship.follows}
                media
              />
            ) : null}
          </View>
          {caption && openThread ? (
            <Pressable accessibilityRole="button" onPress={viewPost}>
              <Ink numberOfLines={2} style={styles.ink}>
                {caption}
              </Ink>
            </Pressable>
          ) : caption ? (
            <Ink numberOfLines={2} style={styles.ink}>
              {caption}
            </Ink>
          ) : openThread ? (
            <Pressable accessibilityRole="button" onPress={viewPost}>
              <Ink kind="label" style={styles.ink}>
                {t("post.openPost")}
              </Ink>
            </Pressable>
          ) : null}
          <SocialPostInteractions
            post={post}
            session={session}
            previewReaction={(reaction) => {
              onClose();
              previewReaction(reaction);
            }}
            media={{ reply, share, close: onClose }}
          />
          <Pressable
            accessibilityRole="button"
            onPress={reply}
            style={styles.reply}
          >
            <Avatar
              name={name}
              publicKey={session.account}
              autoLoad={false}
              size="sm"
            />
            <Ink numberOfLines={1} style={styles.replyLabel}>
              {t("media.writeReply")}
            </Ink>
            <Icon name="fullscreen" size={19} color={colors.onMedia} />
          </Pressable>
        </View>
      </View>
    </View>
  );
}

const thumbSize = 48;
const thumbGap = 6;

function Thumbnails({
  revealed,
  tiles,
  media,
  selected,
  page,
  reduceMotion,
  select,
}: {
  tiles: { item: SocialAttachment; index: number }[];
  revealed: ReadonlySet<number>;
  media: ReadonlyMap<number, GalleryMedia>;
  selected: number;
  page: number;
  reduceMotion: boolean;
  select: (index: number) => void;
}) {
  const { t } = useTranslation("social");
  const { colors } = useTheme();
  const scroll = useRef<ComponentRef<typeof ScrollView>>(null);
  const [width, setWidth] = useState(0);
  useLayoutEffect(() => {
    if (!width) return;
    scroll.current?.scrollTo({
      x: Math.max(0, page * (thumbSize + thumbGap) - (width - thumbSize) / 2),
      animated: !reduceMotion,
    });
  }, [page, reduceMotion, width]);
  return (
    <ScrollView
      ref={scroll}
      horizontal
      onLayout={(event) => setWidth(event.nativeEvent.layout.width)}
      showsHorizontalScrollIndicator={false}
      contentContainerStyle={styles.thumbnails}
      style={styles.thumbnailScroll}
    >
      {tiles.map(({ item, index }) => {
        const resource = media.get(index);
        return (
          <Pressable
            key={`${item.url}:${index}`}
            accessibilityRole="button"
            accessibilityLabel={t("media.position", {
              index: index + 1,
              count: tiles.length,
            })}
            accessibilityState={{ selected: selected === index }}
            style={[
              styles.thumbnail,
              selected === index && styles.selectedThumbnail,
            ]}
            onPress={() => select(index)}
          >
            {(!item.spoiler || revealed.has(index)) &&
            resource?.kind === "ready" &&
            resource.mime.startsWith("image/") ? (
              <Image
                source={{ uri: resource.uri }}
                recyclingKey={resource.uri}
                cachePolicy="none"
                allowDownscaling
                contentFit="cover"
                style={styles.thumbnailImage}
              />
            ) : item.spoiler ? (
              <Icon name="eyeOff" size={19} color={colors.onMedia} />
            ) : item.blurhash ? (
              <Image
                placeholder={{ blurhash: item.blurhash }}
                placeholderContentFit="cover"
                recyclingKey={item.url}
                style={styles.thumbnailImage}
              />
            ) : (
              <Icon
                name={
                  item.mime_type?.startsWith("video/")
                    ? "play"
                    : item.mime_type?.startsWith("audio/")
                      ? "audio"
                      : "media"
                }
                color={colors.onMedia}
                size={19}
              />
            )}
          </Pressable>
        );
      })}
    </ScrollView>
  );
}

const styles = StyleSheet.create(({ colors, space }) => ({
  root: { flex: 1, backgroundColor: "#090A0D" },
  stage: { ...StyleSheet.absoluteFillObject },
  slide: { flex: 1 },
  top: {
    position: "absolute",
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    paddingHorizontal: space.lg,
    paddingTop: space.sm,
    gap: space.sm,
  },
  control: { backgroundColor: "#2B303C", borderRadius: 24 },
  menuControl: {
    width: 48,
    height: 48,
    borderRadius: 24,
    backgroundColor: "#2B303C",
    alignItems: "center",
    justifyContent: "center",
  },
  position: {
    backgroundColor: "#2B303C",
    borderRadius: 16,
    paddingHorizontal: space.md,
    paddingVertical: space.xs,
  },
  footer: {
    position: "absolute",
    bottom: 0,
    left: 0,
    right: 0,
    paddingTop: space.xl,
    gap: space.sm,
  },
  opaqueFooter: { backgroundColor: "#101116" },
  thumbnailScroll: { direction: "ltr", flexGrow: 0 },
  thumbnails: {
    flexGrow: 1,
    justifyContent: "center",
    paddingHorizontal: space.lg,
    gap: thumbGap,
  },
  thumbnail: {
    width: thumbSize,
    height: thumbSize,
    borderRadius: 12,
    overflow: "hidden",
    justifyContent: "center",
    alignItems: "center",
    borderWidth: 2,
    borderColor: "transparent",
    backgroundColor: "#363C4C",
  },
  selectedThumbnail: { borderColor: colors.onMedia },
  thumbnailImage: { width: "100%", height: "100%" },
  post: { gap: space.sm, paddingHorizontal: space.lg },
  authorRow: { flexDirection: "row", alignItems: "center", gap: space.sm },
  author: {
    flex: 1,
    minHeight: 48,
    flexDirection: "row",
    alignItems: "center",
    gap: space.sm,
  },
  authorText: { flex: 1 },
  ink: { color: colors.onMedia },
  muted: { color: "#BCC3D2" },
  reply: {
    minHeight: 50,
    flexDirection: "row",
    alignItems: "center",
    gap: space.sm,
    borderRadius: 28,
    backgroundColor: "rgba(50, 54, 69, 0.68)",
    borderColor: "rgba(255, 255, 255, 0.15)",
    borderWidth: StyleSheet.hairlineWidth,
    paddingStart: space.xs,
    paddingEnd: space.md,
  },
  replyLabel: { flex: 1, color: "#D0D5E2" },
}));
