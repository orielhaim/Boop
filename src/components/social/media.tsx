import { Image } from "expo-image";
import { useAudioPlayer, useAudioPlayerStatus } from "expo-audio";
import { useVideoPlayer, VideoView } from "expo-video";
import {
  createContext,
  useCallback,
  useContext,
  memo,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
  type RefObject,
} from "react";
import {
  ActivityIndicator,
  Modal,
  Pressable,
  ScrollView,
  useWindowDimensions,
  View,
} from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { useTranslation } from "react-i18next";
import { StyleSheet } from "react-native-unistyles";
import { Icon, Ink } from "@/components/ui/kit";
import {
  FileNotice,
  useLeasedFile,
  type Review,
} from "@/components/media/file-review";
import type { FileReader } from "@/core/plugins/assessments";
import {
  openSocialMedia,
  type SocialAttachment,
  type SocialSessionHandle,
  type SocialPost,
} from "@/core/social/native";
import { useTheme } from "@/theme";
import { SocialMediaViewer } from "./media-viewer";

type Lease = Awaited<ReturnType<typeof openSocialMedia>>;
type VideoPositions = RefObject<Map<string, number>>;

export const SocialMediaOwner = createContext<{
  id: string;
  visible: boolean;
  session: SocialSessionHandle | null;
} | null>(null);

export const SocialMedia = memo(function SocialMedia({
  attachment,
  compact = false,
}: {
  attachment: SocialAttachment;
  compact?: boolean;
}) {
  const owner = useContext(SocialMediaOwner);
  const session = owner?.session;
  const active = Boolean(owner?.visible && session);
  const ownership = JSON.stringify([
    session?.account,
    session?.generation,
    owner?.id,
    attachment.url,
    attachment.sha256,
    attachment.mime_type,
    attachment.size,
    attachment.fallbacks,
    attachment.blossom_author,
  ]);
  const [acquisition, setAcquisition] = useState<string>();
  if (acquisition && (!active || acquisition !== ownership))
    setAcquisition(undefined);
  return (
    <View style={attachmentFrame(attachment, compact)}>
      {active && owner && session && acquisition === ownership ? (
        <ActiveSocialMedia
          key={ownership}
          attachment={attachment}
          session={session}
          compact={compact}
          postId={owner.id}
        />
      ) : (
        <MediaLoadTile
          attachment={attachment}
          compact={compact}
          onLoad={active ? () => setAcquisition(ownership) : undefined}
        />
      )}
    </View>
  );
});

function useSocialMediaLease(
  attachment: SocialAttachment,
  session: SocialSessionHandle,
  postId: string,
) {
  const [lease, setLease] = useState<Lease>();
  const [loading, setLoading] = useState(true);
  const [failed, setFailed] = useState(false);
  const request = useRef<AbortController | undefined>(undefined);
  const ownedLease = useRef<Lease>(undefined);
  const [acquiredAttachment] = useState(() => attachment);
  const acquire = useCallback(
    async (controller: AbortController) => {
      try {
        const opened = await openSocialMedia(
          session,
          postId,
          acquiredAttachment,
          controller.signal,
        );
        if (controller.signal.aborted) {
          await opened.close().catch(() => {});
          return;
        }
        ownedLease.current = opened;
        setLease(opened);
      } catch {
        if (!controller.signal.aborted) setFailed(true);
      } finally {
        if (request.current === controller) request.current = undefined;
        if (!controller.signal.aborted) setLoading(false);
      }
    },
    [acquiredAttachment, postId, session],
  );

  useLayoutEffect(() => {
    const controller = new AbortController();
    request.current = controller;
    void Promise.resolve().then(() => {
      if (!controller.signal.aborted) return acquire(controller);
    });
    return () => {
      const pending = request.current;
      request.current = undefined;
      pending?.abort();
      const owned = ownedLease.current;
      ownedLease.current = undefined;
      void owned?.close().catch(() => {});
    };
  }, [acquire]);

  const retry = useCallback(() => {
    if (request.current || ownedLease.current) return;
    const controller = new AbortController();
    request.current = controller;
    setLoading(true);
    setFailed(false);
    void acquire(controller);
  }, [acquire]);

  const read = useMemo<FileReader | undefined>(
    () =>
      lease
        ? async (consume) => {
            if (ownedLease.current !== lease) return;
            const path = lease.path.startsWith("file://")
              ? decodeURIComponent(lease.path.slice(7))
              : lease.path;
            if (path.startsWith("/")) await consume({ path });
          }
        : undefined,
    [lease],
  );
  const name = useMemo(() => {
    try {
      return decodeURIComponent(
        new URL(attachment.url).pathname.split("/").at(-1) || "media",
      );
    } catch {
      return "media";
    }
  }, [attachment.url]);
  const review = useLeasedFile(
    { name, type: attachment.mime_type ?? lease?.mime ?? "" },
    !!lease,
    read,
  );
  const withheld = useMemo(
    () =>
      lease && !review.preview
        ? { kind: "withheld" as const, review, open: review.reveal }
        : undefined,
    [lease, review],
  );
  return {
    lease: withheld ? undefined : lease,
    withheld,
    loading,
    failed,
    retry,
  };
}

function mediaUri(lease: NonNullable<Lease>) {
  return lease.path.startsWith("file:") ? lease.path : `file://${lease.path}`;
}

function ActiveSocialMedia({
  attachment,
  compact,
  session,
  postId,
}: {
  attachment: SocialAttachment;
  compact: boolean;
  session: SocialSessionHandle;
  postId: string;
}) {
  const { t } = useTranslation("social");
  const { lease, withheld, loading, failed, retry } = useSocialMediaLease(
    attachment,
    session,
    postId,
  );
  const [fullscreen, setFullscreen] = useState(false);
  const localUri = lease ? mediaUri(lease) : null;
  const isVideo = lease?.mime.startsWith("video/");
  const isAudio = lease?.mime.startsWith("audio/");
  const styles = mediaStyles;

  if (withheld)
    return (
      <View style={styles.tile}>
        <FileNotice {...withheld} />
      </View>
    );
  if (lease && localUri && isVideo) {
    return <LoadedVideo uri={localUri} alt={attachment.alt} />;
  }

  if (lease && localUri && isAudio) {
    return (
      <LoadedAudio uri={localUri} alt={attachment.alt} compact={compact} />
    );
  }

  if (lease && localUri && lease.mime.startsWith("image/")) {
    return (
      <View style={styles.loaded}>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={t("media.openImage")}
          onPress={() => setFullscreen(true)}
          style={styles.loaded}
        >
          <Image
            source={{ uri: localUri }}
            recyclingKey={localUri}
            allowDownscaling
            cachePolicy="none"
            contentFit="contain"
            accessibilityLabel={attachment.alt ?? t("media.image")}
            style={styles.fill}
          />
        </Pressable>
        {attachment.alt ? (
          <Ink kind="caption" numberOfLines={2} style={styles.caption}>
            {attachment.alt}
          </Ink>
        ) : null}
        {fullscreen ? (
          <MediaFullscreen
            alt={attachment.alt}
            onClose={() => setFullscreen(false)}
          >
            <Image
              source={{ uri: localUri }}
              cachePolicy="none"
              contentFit="contain"
              accessibilityLabel={attachment.alt ?? t("media.image")}
              style={styles.fullImage}
            />
          </MediaFullscreen>
        ) : null}
      </View>
    );
  }

  if (lease) {
    return (
      <View style={[styles.tile, compact && styles.compactTile]}>
        <Icon name="file" size={24} />
        <Ink kind="label">{lease.mime}</Ink>
      </View>
    );
  }

  return (
    <MediaLoadTile
      attachment={attachment}
      compact={compact}
      loading={loading}
      failed={failed}
      onLoad={retry}
    />
  );
}

function MediaLoadTile({
  attachment,
  compact,
  loading,
  failed,
  onLoad,
}: {
  attachment: SocialAttachment;
  compact: boolean;
  loading?: boolean;
  failed?: boolean;
  onLoad?: () => void;
}) {
  const { t } = useTranslation("social");
  const { colors } = useTheme();
  const label = loading
    ? t("media.loading")
    : failed
      ? t("media.failed")
      : t("media.load");
  const content = (
    <>
      {loading ? (
        <ActivityIndicator color={colors.accent} />
      ) : (
        <Icon
          name={attachment.mime_type?.startsWith("video/") ? "play" : "media"}
          size={24}
        />
      )}
      <Ink kind="label" style={mediaStyles.tileText}>
        {label}
      </Ink>
      {attachment.alt ? (
        <Ink kind="caption" numberOfLines={2} style={mediaStyles.caption}>
          {attachment.alt}
        </Ink>
      ) : null}
    </>
  );
  const style = [mediaStyles.tile, compact && mediaStyles.compactTile];
  return onLoad ? (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={label}
      disabled={loading}
      onPress={onLoad}
      style={style}
    >
      {content}
    </Pressable>
  ) : (
    <View style={style}>{content}</View>
  );
}

export type GalleryMedia =
  | { kind: "ready"; uri: string; mime: string }
  | { kind: "withheld"; review: Review; open(): void }
  | { kind: "loading" }
  | { kind: "failed"; retry: () => void };

type GalleryProps = {
  post: SocialPost;
  authorLabel: string;
  openThread?: () => void;
  openProfile: () => void;
  previewReaction: (reaction: { label: string; url: string }) => void;
};

export const SocialMediaGallery = memo(function SocialMediaGallery(
  props: GalleryProps,
) {
  const owner = useContext(SocialMediaOwner);
  if (!props.post.attachments.length) return null;
  if (!owner?.visible || !owner.session) {
    return (
      <GalleryLayout key={props.post.id} attachments={props.post.attachments}>
        {(attachment, compact) => (
          <MediaLoadTile attachment={attachment} compact={compact} />
        )}
      </GalleryLayout>
    );
  }
  return (
    <ActiveGallery
      key={JSON.stringify([
        owner.session.account,
        owner.session.generation,
        owner.id,
        props.post.attachments,
      ])}
      {...props}
      session={owner.session}
    />
  );
});

function ActiveGallery({
  post,
  session,
  ...chrome
}: GalleryProps & { session: SocialSessionHandle }) {
  const [media, setMedia] = useState<ReadonlyMap<number, GalleryMedia>>(
    () => new Map(),
  );
  const [opened, setOpened] = useState<number>();
  const videoPositions = useRef(new Map<string, number>());
  const audioPositions = useRef(new Map<number, number>());
  const publish = useCallback((index: number, item: GalleryMedia) => {
    setMedia((current) =>
      item.kind === "loading" && current.get(index)?.kind === "loading"
        ? current
        : new Map(current).set(index, item),
    );
  }, []);
  const load = (index: number) => {
    setMedia((current) =>
      current.has(index)
        ? current
        : new Map(current).set(index, { kind: "loading" }),
    );
  };
  const open = (index: number) => {
    if (media.get(index)?.kind === "ready") setOpened(index);
  };
  return (
    <>
      <GalleryLayout attachments={post.attachments}>
        {(attachment, compact, index) => (
          <>
            {media.has(index) ? (
              <GalleryAcquisition
                attachment={attachment}
                index={index}
                postId={post.id}
                session={session}
                publish={publish}
              />
            ) : null}
            <GalleryTile
              attachment={attachment}
              compact={compact}
              media={media.get(index)}
              viewerOpen={opened !== undefined}
              videoPositions={videoPositions}
              audioPosition={{ positions: audioPositions, index }}
              onLoad={() => load(index)}
              onOpen={() => open(index)}
            />
          </>
        )}
      </GalleryLayout>
      {opened !== undefined ? (
        <SocialMediaViewer
          {...chrome}
          post={post}
          session={session}
          initialIndex={opened}
          media={media}
          renderSlide={(attachment, index, selected) => (
            <GallerySlide
              attachment={attachment}
              media={media.get(index)}
              selected={selected}
              load={() => load(index)}
              videoPositions={videoPositions}
              audioPosition={{ positions: audioPositions, index }}
            />
          )}
          onClose={() => setOpened(undefined)}
        />
      ) : null}
    </>
  );
}

function GalleryAcquisition({
  attachment,
  index,
  postId,
  session,
  publish,
}: {
  attachment: SocialAttachment;
  index: number;
  postId: string;
  session: SocialSessionHandle;
  publish: (index: number, media: GalleryMedia) => void;
}) {
  const { lease, withheld, failed, retry } = useSocialMediaLease(
    attachment,
    session,
    postId,
  );
  useLayoutEffect(() => {
    publish(
      index,
      withheld ??
        (lease
          ? { kind: "ready", uri: mediaUri(lease), mime: lease.mime }
          : failed
            ? { kind: "failed", retry }
            : { kind: "loading" }),
    );
  }, [lease, withheld, failed, retry, index, publish]);
  return null;
}

function GalleryLayout({
  attachments,
  children,
}: {
  attachments: SocialAttachment[];
  children: (
    attachment: SocialAttachment,
    compact: boolean,
    index: number,
  ) => ReactNode;
}) {
  const { width } = useWindowDimensions();
  const compact = attachments.length > 1;
  const [first] = attachments;
  if (!first) return null;
  if (!compact)
    return (
      <View style={attachmentFrame(first, false)}>
        {children(first, false, 0)}
      </View>
    );
  return (
    <ScrollView
      horizontal
      nestedScrollEnabled
      showsHorizontalScrollIndicator={false}
      style={mediaStyles.gallery}
      contentContainerStyle={mediaStyles.galleryTrack}
    >
      {attachments.map((attachment, index) => (
        <View
          key={`${attachment.url}:${index}`}
          style={[
            attachmentFrame(attachment, true),
            { width: Math.min(264, width * 0.59) },
          ]}
        >
          {children(attachment, true, index)}
        </View>
      ))}
    </ScrollView>
  );
}

function GalleryTile({
  attachment,
  compact,
  media,
  viewerOpen,
  videoPositions,
  audioPosition,
  onLoad,
  onOpen,
}: {
  attachment: SocialAttachment;
  compact: boolean;
  media: GalleryMedia | undefined;
  viewerOpen: boolean;
  videoPositions: VideoPositions;
  audioPosition: AudioPosition;
  onLoad: () => void;
  onOpen: () => void;
}) {
  const { t } = useTranslation("social");
  if (media?.kind === "withheld")
    return (
      <View style={mediaStyles.tile}>
        <FileNotice {...media} />
      </View>
    );
  if (media?.kind !== "ready") {
    return (
      <MediaLoadTile
        attachment={attachment}
        compact={compact}
        loading={media?.kind === "loading"}
        failed={media?.kind === "failed"}
        onLoad={media?.kind === "failed" ? media.retry : onLoad}
      />
    );
  }
  const isImage = media.mime.startsWith("image/");
  if (!viewerOpen && media.mime.startsWith("video/"))
    return (
      <LoadedVideo
        uri={media.uri}
        alt={attachment.alt}
        onOpen={onOpen}
        positions={videoPositions}
      />
    );
  if (!viewerOpen && media.mime.startsWith("audio/")) {
    return (
      <View style={mediaStyles.loaded}>
        <LoadedAudio
          uri={media.uri}
          alt={attachment.alt}
          compact={compact}
          position={audioPosition}
        />
        <MediaExpandButton onPress={onOpen} label={t("media.openGallery")} />
      </View>
    );
  }
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={t(isImage ? "media.openImage" : "media.openGallery")}
      onPress={onOpen}
      style={mediaStyles.loaded}
    >
      {isImage ? (
        <Image
          source={{ uri: media.uri }}
          recyclingKey={media.uri}
          allowDownscaling
          cachePolicy="none"
          contentFit="contain"
          style={mediaStyles.fill}
        />
      ) : (
        <View style={mediaStyles.tile}>
          <Icon
            name={media.mime.startsWith("audio/") ? "audio" : "play"}
            size={24}
          />
        </View>
      )}
      {attachment.alt ? (
        <Ink kind="caption" numberOfLines={2} style={mediaStyles.caption}>
          {attachment.alt}
        </Ink>
      ) : null}
    </Pressable>
  );
}

function GallerySlide({
  attachment,
  media,
  selected,
  load,
  videoPositions,
  audioPosition,
}: {
  attachment: SocialAttachment;
  media: GalleryMedia | undefined;
  selected: boolean;
  load: () => void;
  videoPositions: VideoPositions;
  audioPosition: AudioPosition;
}) {
  const { t } = useTranslation("social");
  const { colors } = useTheme();
  if (media?.kind === "withheld")
    return (
      <View style={mediaStyles.viewerPlaceholder}>
        <FileNotice {...media} />
      </View>
    );
  if (media?.kind !== "ready") {
    const label = t(
      media?.kind === "loading"
        ? "media.loading"
        : media?.kind === "failed"
          ? "media.failed"
          : "media.load",
    );
    return (
      <View style={mediaStyles.viewerPlaceholder}>
        {media?.kind === "loading" ? (
          <ActivityIndicator
            accessibilityLabel={label}
            color={colors.onMedia}
          />
        ) : (
          <Pressable
            accessibilityRole="button"
            onPress={media?.kind === "failed" ? media.retry : load}
            style={mediaStyles.viewerLoad}
          >
            <Icon name="download" color={colors.onMedia} size={24} />
            <Ink kind="label" style={{ color: colors.onMedia }}>
              {label}
            </Ink>
          </Pressable>
        )}
      </View>
    );
  }
  if (media.mime.startsWith("image/")) {
    return (
      <Image
        source={{ uri: media.uri }}
        recyclingKey={media.uri}
        allowDownscaling
        cachePolicy="none"
        contentFit="contain"
        accessibilityLabel={attachment.alt ?? t("media.image")}
        style={mediaStyles.fill}
      />
    );
  }
  if (selected && media.mime.startsWith("video/"))
    return <GalleryVideo uri={media.uri} positions={videoPositions} />;
  if (selected && media.mime.startsWith("audio/")) {
    return (
      <View style={mediaStyles.viewerPlaceholder}>
        <View style={mediaStyles.viewerAudio}>
          <LoadedAudio
            uri={media.uri}
            alt={attachment.alt}
            compact={false}
            position={audioPosition}
          />
        </View>
      </View>
    );
  }
  return (
    <View style={mediaStyles.viewerPlaceholder}>
      <Icon
        name={media.mime.startsWith("video/") ? "play" : "file"}
        color={colors.onMedia}
        size={30}
      />
    </View>
  );
}

function GalleryVideo({
  uri,
  positions,
}: {
  uri: string;
  positions: VideoPositions;
}) {
  const player = usePositionedVideo(uri, positions);
  return (
    <VideoView
      player={player}
      style={mediaStyles.fill}
      contentFit="contain"
      nativeControls
      surfaceType="textureView"
      fullscreenOptions={{ enable: false }}
    />
  );
}

function attachmentFrame(attachment: SocialAttachment, compact: boolean) {
  const { width, height, mime_type } = attachment;
  const aspectRatio =
    !compact &&
    width &&
    height &&
    width > 0 &&
    height > 0 &&
    !mime_type?.startsWith("audio/")
      ? Math.max(0.8, Math.min(2.4, width / height))
      : undefined;
  return [
    mediaStyles.frame,
    compact && mediaStyles.compactFrame,
    aspectRatio ? { aspectRatio } : { height: compact ? 156 : 220 },
  ];
}
const mediaStyles = StyleSheet.create(({ colors, space }) => ({
  frame: {
    width: "100%",
    borderRadius: 18,
    overflow: "hidden",
    backgroundColor: colors.selected,
  },
  compactFrame: { borderRadius: 16 },
  loaded: { flex: 1, backgroundColor: colors.raised },
  fill: { width: "100%", height: "100%" },
  gallery: {
    width: "100%",
    flexGrow: 0,
  },
  galleryTrack: {
    gap: space.xs,
  },
  caption: {
    position: "absolute",
    bottom: 0,
    start: 0,
    end: 0,
    paddingHorizontal: space.md,
    paddingVertical: space.xs,
    backgroundColor: "rgba(0,0,0,0.55)",
    color: "white",
  },
  close: {
    position: "absolute",
    top: space.sm,
    end: space.sm,
    width: 34,
    height: 34,
    borderRadius: 17,
    alignItems: "center",
    justifyContent: "center",
  },
  tile: {
    flex: 1,
    padding: space.md,
    justifyContent: "center",
    alignItems: "center",
    gap: space.xs,
  },
  compactTile: { padding: space.sm },
  tileText: { textAlign: "center" },
  fullScreen: {
    flex: 1,
    backgroundColor: "rgba(0,0,0,0.96)",
    justifyContent: "center",
    alignItems: "center",
  },
  fullImage: { width: "100%", height: "100%" },
  fullCaption: {
    position: "absolute",
    bottom: 40,
    color: "white",
    paddingHorizontal: space.lg,
  },
  fullClose: {
    position: "absolute",
    width: 44,
    height: 44,
    borderRadius: 22,
    alignItems: "center",
    justifyContent: "center",
  },
  fullOpen: { position: "absolute", top: space.sm, start: space.sm },
  viewerPlaceholder: {
    flex: 1,
    alignItems: "center",
    justifyContent: "center",
  },
  viewerLoad: {
    padding: space.lg,
    gap: space.sm,
    alignItems: "center",
    backgroundColor: "rgba(45, 49, 63, 0.88)",
    borderRadius: 24,
  },
  viewerAudio: {
    width: "80%",
    height: 128,
    borderRadius: 20,
    overflow: "hidden",
  },
  audio: {
    flex: 1,
    padding: space.md,
    justifyContent: "center",
    gap: space.sm,
  },
  compactAudio: { padding: space.sm, gap: space.xs },
  audioButton: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "center",
    gap: space.sm,
  },
}));

function MediaFullscreen({
  alt,
  children,
  onClose,
}: {
  alt?: string | null;
  children: ReactNode;
  onClose: () => void;
}) {
  const insets = useSafeAreaInsets();
  const { colors, reduceMotion } = useTheme();
  const { t } = useTranslation("social");
  return (
    <Modal
      transparent
      animationType={reduceMotion ? "none" : "fade"}
      statusBarTranslucent
      onRequestClose={onClose}
    >
      <View style={mediaStyles.fullScreen}>
        {children}
        {alt ? (
          <Ink
            style={[mediaStyles.fullCaption, { bottom: insets.bottom + 12 }]}
          >
            {alt}
          </Ink>
        ) : null}
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={t("media.close")}
          onPress={onClose}
          style={[
            mediaStyles.fullClose,
            {
              top: insets.top + 8,
              end: Math.max(insets.left, insets.right) + 12,
              backgroundColor: colors.raised,
            },
          ]}
        >
          <Icon name="close" size={20} />
        </Pressable>
      </View>
    </Modal>
  );
}

function LoadedVideo({
  uri,
  alt,
  onOpen,
  positions,
}: {
  uri: string;
  alt?: string | null;
  onOpen?: () => void;
  positions?: VideoPositions;
}) {
  const { t } = useTranslation("social");
  const player = usePositionedVideo(uri, positions);
  const [fullscreen, setFullscreen] = useState(false);
  const video = () => (
    <VideoView
      player={player}
      style={mediaStyles.fill}
      contentFit="contain"
      nativeControls
      allowsPictureInPicture={false}
      fullscreenOptions={{ enable: false }}
    />
  );
  return (
    <View style={mediaStyles.loaded}>
      {fullscreen ? (
        <MediaFullscreen alt={alt} onClose={() => setFullscreen(false)}>
          {video()}
        </MediaFullscreen>
      ) : (
        video()
      )}
      <MediaExpandButton
        label={t("media.openVideo")}
        onPress={onOpen ?? (() => setFullscreen(true))}
      />
      {alt ? (
        <Ink muted style={mediaStyles.caption}>
          {alt}
        </Ink>
      ) : null}
    </View>
  );
}

function usePositionedVideo(uri: string, positions?: VideoPositions) {
  const player = useVideoPlayer(uri);
  useLayoutEffect(() => {
    if (!positions) return;
    const times = positions.current;
    const time = times.get(uri);
    if (time) player.seekBy(time - player.currentTime);
    return () => {
      times.set(uri, player.currentTime);
    };
  }, [player, positions, uri]);
  return player;
}

function MediaExpandButton({
  label,
  onPress,
}: {
  label: string;
  onPress: () => void;
}) {
  const { colors } = useTheme();
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={label}
      onPress={onPress}
      style={[
        mediaStyles.close,
        mediaStyles.fullOpen,
        { backgroundColor: colors.raised },
      ]}
      hitSlop={6}
    >
      <Icon name="fullscreen" size={18} />
    </Pressable>
  );
}

type AudioPosition = {
  positions: RefObject<Map<number, number>>;
  index: number;
};

function LoadedAudio({
  uri,
  alt,
  compact,
  position,
}: {
  uri: string;
  alt?: string | null;
  compact: boolean;
  position?: AudioPosition;
}) {
  const { t } = useTranslation("social");
  const { colors } = useTheme();
  const player = useAudioPlayer(uri);
  const status = useAudioPlayerStatus(player);
  const positions = position?.positions;
  const index = position?.index;
  const [restoredPlayer, setRestoredPlayer] = useState<typeof player>();
  const restoration = useRef<{ started: boolean; ready: boolean }>(undefined);
  useLayoutEffect(() => {
    if (!positions || index === undefined) return;
    const savedPositions = positions.current;
    const state = { started: false, ready: false };
    restoration.current = state;
    return () => {
      restoration.current = undefined;
      player.pause();
      if (state.ready) savedPositions.set(index, player.currentTime);
    };
  }, [index, player, positions]);
  useLayoutEffect(() => {
    const state = restoration.current;
    if (
      !positions ||
      index === undefined ||
      !status.isLoaded ||
      !state ||
      state.started
    )
      return;
    state.started = true;
    const restore = async () => {
      const seconds = positions.current.get(index) ?? 0;
      try {
        if (seconds > 0) await player.seekTo(seconds);
      } finally {
        if (restoration.current === state) {
          state.ready = true;
          setRestoredPlayer(player);
        }
      }
    };
    void restore().catch(() => {});
  }, [index, player, positions, status.isLoaded]);
  return (
    <View
      style={[
        mediaStyles.audio,
        compact && mediaStyles.compactAudio,
        { backgroundColor: colors.selected },
      ]}
    >
      <Pressable
        accessibilityRole="button"
        disabled={position !== undefined && restoredPlayer !== player}
        accessibilityLabel={status.playing ? t("media.pause") : t("media.play")}
        onPress={() => (status.playing ? player.pause() : player.play())}
        style={mediaStyles.audioButton}
      >
        <Icon name={status.playing ? "pause" : "play"} size={24} />
        <Ink kind="label">
          {status.playing ? t("media.pause") : t("media.play")}
        </Ink>
      </Pressable>
      {alt ? <Ink muted>{alt}</Ink> : null}
    </View>
  );
}
