import { Image } from "expo-image";
import { useAudioPlayer, useAudioPlayerStatus } from "expo-audio";
import { useIsFocused } from "expo-router";
import { useVideoPlayer, VideoView } from "expo-video";
import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { ActivityIndicator, Modal, Pressable, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { useTranslation } from "react-i18next";
import { StyleSheet } from "react-native-unistyles";
import { Icon, Ink } from "@/components/ui/kit";
import {
  openSocialMedia,
  type SocialAttachment,
  type SocialSessionHandle,
} from "@/core/social/native";
import { useTheme } from "@/theme";
import { useSocialSession } from "./use-window";

type Lease = Awaited<ReturnType<typeof openSocialMedia>>;

export function SocialMedia({
  attachment,
  visible = true,
  compact = false,
}: {
  attachment: SocialAttachment;
  visible?: boolean;
  compact?: boolean;
}) {
  const { colors } = useTheme();
  const routeFocused = useIsFocused();
  const { session } = useSocialSession();
  if (!routeFocused || !visible || !session) {
    return (
      <View
        style={[
          compact ? mediaStyles.gridTile : mediaStyles.tile,
          { backgroundColor: colors.selected },
        ]}
      >
        <Icon
          name={attachment.mime_type?.startsWith("video/") ? "play" : "media"}
          size={24}
        />
        {attachment.alt ? (
          <Ink muted numberOfLines={2} style={mediaStyles.tileText}>
            {attachment.alt}
          </Ink>
        ) : null}
      </View>
    );
  }
  return (
    <ActiveSocialMedia
      key={[session.generation, attachment.url, attachment.sha256].join(":")}
      attachment={attachment}
      session={session}
      compact={compact}
    />
  );
}

function ActiveSocialMedia({
  attachment,
  compact,
  session,
}: {
  attachment: SocialAttachment;
  compact: boolean;
  session: SocialSessionHandle;
}) {
  const { t } = useTranslation("social");
  const { colors } = useTheme();
  const [lease, setLease] = useState<Lease>();
  const [loading, setLoading] = useState(false);
  const [failed, setFailed] = useState(false);
  const [fullscreen, setFullscreen] = useState(false);
  const request = useRef<AbortController | undefined>(undefined);
  const localUri = lease
    ? lease.path.startsWith("file:")
      ? lease.path
      : `file://${lease.path}`
    : null;
  const isVideo = lease
    ? lease.mime.startsWith("video/")
    : (attachment.mime_type?.startsWith("video/") ?? false);
  const isAudio = lease
    ? lease.mime.startsWith("audio/")
    : (attachment.mime_type?.startsWith("audio/") ?? false);

  useEffect(
    () => () => {
      void lease?.close().catch(() => {});
    },
    [lease],
  );

  useEffect(() => () => request.current?.abort(), []);

  const load = useCallback(async () => {
    if (request.current || lease) return;
    const controller = new AbortController();
    request.current = controller;
    setLoading(true);
    setFailed(false);
    try {
      const opened = await openSocialMedia(
        session,
        attachment,
        controller.signal,
      );
      if (controller.signal.aborted) {
        await opened.close().catch(() => {});
        return;
      }
      setLease(opened);
    } catch {
      if (!controller.signal.aborted) setFailed(true);
    } finally {
      if (request.current === controller) request.current = undefined;
      if (!controller.signal.aborted) setLoading(false);
    }
  }, [attachment, lease, session]);

  const styles = mediaStyles;

  if (lease && localUri && isVideo) {
    return (
      <LoadedVideo
        uri={localUri}
        alt={attachment.alt}
        compact={compact}
        onClose={() => setLease(undefined)}
      />
    );
  }

  if (lease && localUri && isAudio) {
    return (
      <LoadedAudio
        uri={localUri}
        alt={attachment.alt}
        compact={compact}
        onClose={() => setLease(undefined)}
      />
    );
  }

  if (lease && localUri && lease.mime.startsWith("image/")) {
    return (
      <View style={compact ? styles.gridFrame : styles.frame}>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={t("media.openImage")}
          onPress={() => setFullscreen(true)}
          style={compact ? styles.gridFrame : styles.frame}
        >
          <Image
            source={{ uri: localUri }}
            cachePolicy="none"
            contentFit="contain"
            accessibilityLabel={attachment.alt ?? t("media.image")}
            style={compact ? styles.gridImage : styles.image}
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
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={t("media.close")}
          onPress={() => setLease(undefined)}
          style={[styles.close, { backgroundColor: colors.raised }]}
        >
          <Icon name="close" size={18} />
        </Pressable>
      </View>
    );
  }

  if (lease) {
    return (
      <View
        style={[
          compact ? styles.gridTile : styles.tile,
          { backgroundColor: colors.selected },
        ]}
      >
        <Icon name="file" size={24} />
        <Ink kind="label">{lease.mime}</Ink>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={t("media.close")}
          onPress={() => setLease(undefined)}
        >
          <Ink style={styles.link}>{t("media.close")}</Ink>
        </Pressable>
      </View>
    );
  }

  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={loading ? t("media.loading") : t("media.load")}
      disabled={loading}
      onPress={() => void load()}
      style={[
        compact ? styles.gridTile : styles.tile,
        { backgroundColor: colors.selected },
      ]}
    >
      {loading ? (
        <ActivityIndicator color={colors.accent} />
      ) : (
        <Icon name={isVideo ? "play" : "media"} size={24} />
      )}
      <Ink kind="label" style={styles.tileText}>
        {loading
          ? t("media.loading")
          : failed
            ? t("media.failed")
            : t("media.load")}
      </Ink>
      {attachment.alt ? (
        <Ink kind="caption" numberOfLines={2} style={styles.caption}>
          {attachment.alt}
        </Ink>
      ) : null}
    </Pressable>
  );
}

export function SocialMediaGallery({
  attachments,
  visible = true,
}: {
  attachments: SocialAttachment[];
  visible?: boolean;
}) {
  if (attachments.length === 0) return null;
  const [first] = attachments;
  if (attachments.length === 1 && first) {
    return <SocialMedia attachment={first} visible={visible} />;
  }
  return (
    <View style={mediaStyles.gallery}>
      {attachments.map((attachment, index) => (
        <View
          key={[attachment.url, attachment.sha256, index].join(":")}
          style={mediaStyles.galleryItem}
        >
          <SocialMedia attachment={attachment} visible={visible} compact />
        </View>
      ))}
    </View>
  );
}

const mediaStyles = StyleSheet.create(({ colors, space }) => ({
  frame: {
    height: 220,
    borderRadius: 18,
    overflow: "hidden",
    backgroundColor: colors.raised,
    justifyContent: "center",
  },
  image: { width: "100%", height: 220 },
  video: { width: "100%", height: 220 },
  gridFrame: {
    width: "100%",
    height: 156,
    borderRadius: 16,
    overflow: "hidden",
    backgroundColor: colors.raised,
    justifyContent: "center",
  },
  gridImage: { width: "100%", height: 156 },
  gallery: {
    width: "100%",
    flexDirection: "row",
    flexWrap: "wrap",
    gap: space.xs,
  },
  galleryItem: { width: "48%", minWidth: 120, flexGrow: 1 },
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
    height: 220,
    padding: space.md,
    borderRadius: 18,
    overflow: "hidden",
    justifyContent: "center",
    alignItems: "center",
    gap: space.xs,
  },
  tileText: { textAlign: "center" },
  gridTile: {
    width: "100%",
    height: 156,
    padding: space.sm,
    borderRadius: 16,
    overflow: "hidden",
    justifyContent: "center",
    alignItems: "center",
    gap: space.xs,
    backgroundColor: colors.selected,
  },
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
  link: { color: colors.accent, textDecorationLine: "underline" },
  audio: {
    height: 220,
    borderRadius: 18,
    padding: space.md,
    justifyContent: "center",
    gap: space.sm,
  },
  gridAudio: {
    width: "100%",
    height: 156,
    padding: space.sm,
    borderRadius: 16,
    justifyContent: "center",
    gap: space.xs,
  },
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
  compact,
  onClose,
}: {
  uri: string;
  alt?: string | null;
  compact: boolean;
  onClose(): void;
}) {
  const { t } = useTranslation("social");
  const { colors } = useTheme();
  const player = useVideoPlayer(uri);
  const [fullscreen, setFullscreen] = useState(false);
  const video = (full: boolean) => (
    <VideoView
      player={player}
      style={
        full
          ? mediaStyles.fullImage
          : compact
            ? mediaStyles.gridImage
            : mediaStyles.video
      }
      contentFit="contain"
      nativeControls
      allowsPictureInPicture={false}
      fullscreenOptions={{ enable: false }}
    />
  );
  return (
    <View style={compact ? mediaStyles.gridFrame : mediaStyles.frame}>
      {fullscreen ? (
        <MediaFullscreen alt={alt} onClose={() => setFullscreen(false)}>
          {video(true)}
        </MediaFullscreen>
      ) : (
        video(false)
      )}
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={t("media.openVideo")}
        onPress={() => setFullscreen(true)}
        style={[
          mediaStyles.close,
          mediaStyles.fullOpen,
          { backgroundColor: colors.raised },
        ]}
        hitSlop={6}
      >
        <Icon name="fullscreen" size={18} />
      </Pressable>
      {alt ? (
        <Ink muted style={mediaStyles.caption}>
          {alt}
        </Ink>
      ) : null}
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={t("media.close")}
        onPress={onClose}
        style={[mediaStyles.close, { backgroundColor: colors.raised }]}
      >
        <Icon name="close" size={18} />
      </Pressable>
    </View>
  );
}

function LoadedAudio({
  uri,
  alt,
  compact,
  onClose,
}: {
  uri: string;
  alt?: string | null;
  compact: boolean;
  onClose(): void;
}) {
  const { t } = useTranslation("social");
  const { colors } = useTheme();
  const player = useAudioPlayer(uri);
  const status = useAudioPlayerStatus(player);
  return (
    <View
      style={[
        compact ? mediaStyles.gridAudio : mediaStyles.audio,
        { backgroundColor: colors.selected },
      ]}
    >
      <Pressable
        accessibilityRole="button"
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
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={t("media.close")}
        onPress={onClose}
        style={mediaStyles.close}
      >
        <Icon name="close" size={18} />
      </Pressable>
    </View>
  );
}
