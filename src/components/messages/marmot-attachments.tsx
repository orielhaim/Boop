import { isVerifiedMedia } from "@/core/marmot/attachment-verification";
import { acceptedAttachments } from "@/core/marmot/message-projection";
import {
  AudioAttachment,
  AudioUploadAttachment,
  VoiceMessageAttachment,
} from "@/components/audio/attachment";
import { audioFile, type Track } from "@/core/audio/types";
import type { MarmotDownload } from "@/core/downloads/types";
import {
  localMediaUri as localUri,
  shareLocalAttachment,
} from "@/core/media/open-local-attachment";
import {
  type IMessage,
  type MessageMenuItem,
  ContextMenu,
  MediaViewer,
  MediaViewerPage,
  type MediaViewerPageProps,
  MessageFile,
  MessageVideo,
  RoundVideoNote,
  useIsMessageViewable,
  useTheme as useChatKitTheme,
  VideoTransferOverlay,
} from "@kesha-antonov/react-native-chat";
import { Directory, File } from "expo-file-system";
import { Image, type ImageRef } from "expo-image";
import { BlurTargetView, BlurView } from "expo-blur";
import { saveToLibraryAsync } from "expo-media-library/legacy";
import Transition from "react-native-screen-transitions";
import {
  type ComponentRef,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { useTranslation } from "react-i18next";
import { useDialog } from "@/components/ui/dialog";
import {
  ImageSpoiler,
  useSpoilerFrame,
} from "@/components/media/image-spoiler";
import {
  FileNotice,
  useAttachmentFile,
  useOpenDocument,
  useFileApproval,
} from "@/components/media/file-review";
import {
  ActivityIndicator,
  Pressable,
  Platform,
  View,
  useWindowDimensions,
} from "react-native";
import { StyleSheet } from "react-native-unistyles";
import { Icon, Ink } from "@/components/ui/kit";
import { useGlassTheme } from "@/components/glassyui/glass-provider";
import { useGlassBackdropTarget } from "@/components/glassyui/lib/glass-backdrop";
import {
  attachmentKey,
  hasRetainedAttachment,
  verifiedAsset,
  type AttachmentPresentation,
  type AttachmentTarget,
} from "@/core/marmot/attachment-presentation";
import type {
  MarmotMessage,
  MarmotUpload,
  SharedMediaRow,
} from "@/core/marmot/native";
import { speechSource } from "@/core/speech/service";
import type { SpeechSource } from "@/core/speech/types";
import { formatDuration } from "@/i18n/format";
import { prepareRoundNote, type AcquireNote } from "@/core/video/round-note";
import { createVideoEngine } from "@/core/video/engine";
import { videoFile, videoOrigin } from "@/core/video/types";
import { useLocal } from "@/services/local-context";
import { space, useTheme } from "@/theme";
import { albumFrames, albumGap, type AlbumFrame } from "./album-layout";
import { useVoiceTranscript } from "./voice-transcript";

type Item = ReturnType<typeof acceptedAttachments>[number];
type Asset = { target: AttachmentTarget; item: Item; speech?: SpeechSource };
type AttachmentProps = {
  asset: Asset;
  message: IMessage;
  presentation: AttachmentPresentation;
};
type GalleryItem = { asset: Asset; message: IMessage };
type DocumentActions = {
  onForward?: (index: number) => void;
  messageActions?: () => MessageMenuItem[];
};
function useRoundPlayer(acquire?: AcquireNote) {
  const [loaded, setLoaded] = useState<{
    acquire: AcquireNote;
    player: ReturnType<typeof createVideoEngine>["player"];
    signal: AbortSignal;
  }>();
  useLayoutEffect(() => {
    if (!acquire) return;
    const engine = createVideoEngine();
    engine.player.muted = true;
    const session = prepareRoundNote(engine, acquire);
    const deadline = engine.player.addListener(
      "playbackDeadlineExpired",
      () => {
        void session.close().catch(() => undefined);
      },
    );
    session.signal.addEventListener(
      "abort",
      () => {
        deadline.remove();
        setLoaded((current) =>
          current?.player === engine.player ? undefined : current,
        );
      },
      { once: true },
    );
    void session.ready
      .then(() => {
        if (!session.signal.aborted)
          setLoaded({ acquire, player: engine.player, signal: session.signal });
      })
      .catch(() => session.close())
      .catch(() => undefined);
    return () => {
      void session.close().catch(() => undefined);
    };
  }, [acquire]);
  return loaded && loaded.acquire === acquire && !loaded.signal.aborted
    ? loaded
    : undefined;
}

export function audioTrackForMessage(
  source: MarmotDownload,
  item: Item,
  message: IMessage,
  conversation: string,
  voiceLabel: string,
): Track {
  const sender =
    message.user.name !== String(message.user._id)
      ? message.user.name
      : undefined;
  return {
    kind: "attachment",
    source,
    title: item.voice ? sender || voiceLabel : item.name,
    subtitle: item.voice ? conversation : sender,
    voice: item.voice === true,
    duration: item.duration ?? undefined,
  };
}

export function conversationMedia(
  group: string,
  messages: readonly (IMessage & { row?: MarmotMessage })[],
) {
  const items: GalleryItem[] = [];
  for (const message of [...messages].reverse()) {
    const row = message.row;
    if (
      !row?.sourceId ||
      row.deleted ||
      row.invalidationStatus ||
      message.isViewOnce
    )
      continue;
    for (const item of acceptedAttachments(row)) {
      if (photo(item) || (!item.round && videoFile(item.name, item.type)))
        items.push({
          asset: { item, target: [group, row.id, row.sourceId, item.index] },
          message,
        });
    }
  }
  return items;
}

function useAttachment({
  asset,
  message,
  presentation,
  active,
}: Omit<AttachmentProps, "asset"> & { asset?: Asset; active: boolean }) {
  const [group, id, source, index] = asset?.target ?? [];
  const item = asset?.item;
  const key = asset ? attachmentKey(asset.target) : "";
  const subscribe = useCallback(
    (notify: () => void) =>
      group !== undefined &&
      id !== undefined &&
      source !== undefined &&
      index !== undefined
        ? presentation.subscribe([group, id, source, index], notify)
        : () => undefined,
    [group, id, index, presentation, source],
  );
  const state = useSyncExternalStore(subscribe, () => presentation.state(key));
  const review = useAttachmentFile(
    presentation,
    asset?.target,
    item ?? { name: "", type: "" },
    state,
    active,
  );
  const uri =
    state.kind === "local" &&
    isVerifiedMedia(state.lease, "image") &&
    review.preview
      ? localUri(state.lease.path)
      : undefined;
  const shown: IMessage = {
    _id: key || message._id,
    rowKey: message.rowKey,
    createdAt: message.createdAt,
    user: message.user,
    text: message.text,
    duration: item?.duration ?? undefined,
    videoNote: item?.round || undefined,
    isMediaUnread: message.isMediaUnread,
    waveform: item?.waveform?.map((level) => level / 31),
    isDownloadRequired:
      state.kind === "remote" ||
      state.kind === "failed" ||
      state.kind === "cancelled" ||
      state.kind === "paused",
    transfer:
      state.kind === "downloading"
        ? {
            type: "download",
            progress: state.progress,
            totalBytes: item?.size ?? undefined,
          }
        : undefined,
  };
  return { key, state, uri, shown, review, local: verifiedAsset(state) };
}

function posterSize(item: Pick<Item, "dimensions">, max: number) {
  const match = /^(\d{1,5})x(\d{1,5})$/.exec(item.dimensions ?? "");
  const ratio = match ? Number(match[1]) / Number(match[2]) : 4 / 3;
  return Math.max(100, Math.min(max * 1.2, max / (ratio || 1)));
}

function attachmentNotice(state: ReturnType<typeof useAttachment>["state"]) {
  if (state.kind === "failed") return "voiceDownloadFailed";
  if (state.kind === "cancelled") return "voiceDownloadCancelled";
  if (state.kind === "downloading" && state.verifying) return "mediaVerifying";
}
function Poster({
  item,
  source,
  timestampBackdrop,
}: {
  item: Pick<Item, "name" | "thumbhash">;
  source?: ImageRef;
  timestampBackdrop?: boolean;
}) {
  const target = useGlassBackdropTarget();
  const { preferences } = useGlassTheme();
  const poster = (
    <Image
      accessible={false}
      style={StyleSheet.absoluteFill}
      source={source}
      contentFit="cover"
      placeholder={
        !source && item.thumbhash ? { thumbhash: item.thumbhash } : undefined
      }
      placeholderContentFit="cover"
      cachePolicy="none"
    />
  );
  return timestampBackdrop && target && !preferences.reduceTransparency ? (
    <BlurTargetView ref={target} style={StyleSheet.absoluteFill}>
      {poster}
    </BlurTargetView>
  ) : (
    poster
  );
}

export function MediaTimestampBackground() {
  const target = useGlassBackdropTarget();
  const { preferences } = useGlassTheme();
  return (
    <View pointerEvents="none" style={StyleSheet.absoluteFill}>
      {!preferences.reduceTransparency && (
        <BlurView
          style={StyleSheet.absoluteFill}
          intensity={18}
          tint="dark"
          blurTarget={
            Platform.OS === "android" ? (target ?? undefined) : undefined
          }
          blurMethod={
            Platform.OS === "android" && target
              ? "dimezisBlurViewSdk31Plus"
              : undefined
          }
        />
      )}
      <View
        style={[
          StyleSheet.absoluteFill,
          preferences.reduceTransparency
            ? styles.opaqueTimestamp
            : styles.timestampTint,
        ]}
      />
    </View>
  );
}

function useVideoFrame(dimensions?: string | null) {
  const { width, height } = useWindowDimensions();
  const theme = useChatKitTheme();
  const match = /^(\d{1,5})x(\d{1,5})$/u.exec(dimensions ?? "");
  const ratio = match ? Number(match[1]) / Number(match[2]) : 0;
  const hasRatio = ratio > 0 && Number.isFinite(ratio);
  const visualWidth = hasRatio
    ? Math.min(width * 0.67, 300, Math.min(height * 0.5, 380) * ratio)
    : Math.min(width * 0.67, 220);
  return {
    width: visualWidth,
    height: hasRatio ? visualWidth / ratio : 140,
    borderRadius: theme.radii.bubble,
    margin: 0,
  };
}

export type PendingMediaFile = {
  file: Omit<MarmotUpload, "path">;
  poster?: ImageRef;
  imagePath?: string;
};

export type AttachmentUpload = {
  id: string;
  files: readonly PendingMediaFile[];
  progress?: number;
  retry?: () => void;
};

export function MarmotAttachments({
  group,
  conversation,
  row,
  upload,
  message,
  presentation,
  gallery,
  onForward,
  messageActions,
  foreground,
  visible,
  timestampBackdrop,
}: {
  group: string;
  conversation: string;
  row?: MarmotMessage;
  upload?: AttachmentUpload;
  message: IMessage;
  presentation: AttachmentPresentation;
  gallery: GalleryItem[];
  onForward?: (index: number) => void;
  messageActions?: () => MessageMenuItem[];
  foreground: boolean;
  visible: boolean;
  timestampBackdrop: boolean;
}) {
  const [selected, setSelected] = useState<string>();
  const dialog = useDialog();
  const { identity } = useLocal();
  const { t } = useTranslation("messages");
  const assets = useMemo(() => {
    const source = row?.sourceId;
    const indexed = new Map<number, Asset>();
    if (!row || !source) return indexed;
    for (const item of acceptedAttachments(row)) {
      indexed.set(item.index, {
        item,
        target: [group, row.id, source, item.index],
        speech: message.isViewOnce
          ? undefined
          : speechSource(group, row, item, identity.publicKey),
      });
    }
    return indexed;
  }, [group, identity.publicKey, message.isViewOnce, row]);
  const galleryIndex = !selected
    ? -1
    : gallery.findIndex(
        ({ asset }) => attachmentKey(asset.target) === selected,
      );
  const pending = !row?.sourceId ? upload : undefined;
  const entries = pending
    ? pending.files.map(({ file }, index) => ({ index, metadata: file }))
    : (row?.attachments ?? []).map((item) => ({
        index: item.index,
        metadata: item.outcome === "accepted" ? item : undefined,
      }));
  const { width } = useWindowDimensions();
  const albumWidth = Math.floor(Math.min(width * 0.67, 300));
  const album =
    entries.length > 1 &&
    !message.isViewOnce &&
    entries.every(
      ({ metadata }) =>
        metadata &&
        (metadata.type.startsWith("image/") ||
          (videoFile(metadata.name, metadata.type) &&
            !("round" in metadata
              ? metadata.round
              : metadata.presentation === "round"))),
    );
  const frames = album ? albumFrames(entries.length, albumWidth) : undefined;
  const edgeToEdge =
    entries.length === 1 &&
    (timestampBackdrop ||
      message.videoNote ||
      entries.some(
        ({ metadata }) => metadata && videoFile(metadata.name, metadata.type),
      ));

  return (
    <View
      style={
        frames
          ? [styles.album, { width: albumWidth + 2 * space.xs }]
          : edgeToEdge
            ? undefined
            : styles.stack
      }
    >
      {entries.map((item, position) => {
        const { metadata } = item;
        if (!metadata)
          return (
            <Ink key={item.index}>{t("marmot.mediaReferenceUnavailable")}</Ink>
          );
        const asset = assets.get(item.index);
        const preview = upload?.files[item.index];
        const frame = frames?.[position];
        if (metadata.type.startsWith("image/")) {
          return (
            <PhotoAttachment
              key={
                asset
                  ? attachmentKey(asset.target)
                  : pending?.id + ":" + item.index
              }
              visible={visible}
              asset={asset}
              metadata={metadata}
              frame={frame}
              message={message}
              presentation={presentation}
              foreground={foreground}
              timestampBackdrop={timestampBackdrop}
              imagePath={preview?.imagePath}
              upload={pending}
              openPhoto={() => {
                if (asset && presentation.authorize(asset.target))
                  setSelected(attachmentKey(asset.target));
              }}
            />
          );
        }
        if (videoFile(metadata.name, metadata.type)) {
          if (message.isViewOnce) return null;
          return (
            <VideoAttachment
              key={item.index}
              asset={asset}
              message={message}
              dialog={dialog}
              metadata={metadata}
              presentation={presentation}
              frame={frame}
              poster={preview?.poster}
              upload={pending}
              position={
                message.user._id === identity.publicKey ? "right" : "left"
              }
              foreground={foreground}
              timestampBackdrop={timestampBackdrop}
            />
          );
        }
        if (!asset && preview && pending) {
          if (audioFile(preview.file.name, preview.file.type))
            return (
              <AudioUploadAttachment
                key={item.index}
                title={preview.file.name}
                progress={pending.progress ?? 0}
                retry={pending.retry}
              />
            );
          return (
            <MessageFile
              key={item.index}
              currentMessage={{
                ...message,
                _id: pending.id,
                transfer:
                  pending.progress === undefined
                    ? undefined
                    : { type: "upload", progress: pending.progress },
                file: { name: preview.file.name, mimeType: preview.file.type },
              }}
              position="right"
            />
          );
        }
        return (
          asset && (
            <Attachment
              key={asset.item.index}
              asset={asset}
              message={message}
              conversation={conversation}
              onForward={
                entries.length > 1 && !message.isViewOnce
                  ? onForward
                  : undefined
              }
              messageActions={
                entries.length > 1 && !message.isViewOnce
                  ? messageActions
                  : undefined
              }
              presentation={presentation}
              foreground={foreground}
              visible={visible}
            />
          )
        );
      })}
      {/* MediaViewer owns the full-window OverKeyboardView. An outer native
          Modal covers that window with an empty Android dialog. */}
      {galleryIndex >= 0 && foreground && (
        <MediaViewer
          items={gallery.map(({ asset, message: item }) => ({
            _id: attachmentKey(asset.target),
            user: item.user,
            text: item.text,
            createdAt: item.createdAt,
          }))}
          initialIndex={galleryIndex}
          onClose={() => setSelected(undefined)}
          renderPage={(props) => {
            const asset = gallery[props.index]?.asset;
            return (
              asset && (
                <GalleryPage
                  {...props}
                  key={attachmentKey(asset.target)}
                  asset={asset}
                  initiallyRevealed={selected === attachmentKey(asset.target)}
                  dialog={dialog}
                  presentation={presentation}
                  foreground={foreground}
                  onPlay={() => setSelected(undefined)}
                />
              )
            );
          }}
        />
      )}
    </View>
  );
}

function photo(item: Item) {
  return item.type.startsWith("image/");
}

export async function exportMarmotAttachment(
  presentation: AttachmentPresentation,
  target: AttachmentTarget,
  action: "save" | "share",
  approve: ReturnType<typeof useFileApproval>,
) {
  await presentation.useLocalFile(target, async (file, signal) => {
    if (
      !(await approve(file, signal)) ||
      signal.aborted ||
      !presentation.authorize(target)
    )
      return;
    const source = new File(localUri(file.path));
    if (
      action === "save" &&
      (file.type.startsWith("image/") || file.type.startsWith("video/"))
    ) {
      await saveToLibraryAsync(source.uri);
    } else if (action === "save" && Platform.OS === "android") {
      const location = await Directory.pickDirectoryAsync();
      if (location && !signal.aborted && presentation.authorize(target))
        await source.copy(location);
    } else {
      await shareLocalAttachment(file, signal);
    }
  });
}

// The normal transfer control lives above the same opaque mask throughout
// download, verification and decoding. Finishing a transfer never reveals it.
function usePhotoSpoiler(
  enabled: boolean,
  asset: Asset | undefined,
  presentation: AttachmentPresentation,
  { state, uri, review }: ReturnType<typeof useAttachment>,
  initiallyRevealed = false,
) {
  const [revealed, setRevealed] = useState(enabled && initiallyRevealed);
  const retained = hasRetainedAttachment(state);
  const frame = useSpoilerFrame(enabled ? uri : undefined);
  const withheld = state.kind === "local" && !review.preview;
  const canReveal = !!asset && retained && !withheld && !frame.failed;
  if (revealed && !canReveal && state.kind !== "checking") setRevealed(false);
  const hidden = enabled && (!canReveal || !revealed);
  const cover = enabled && (
    <ImageSpoiler
      hidden={hidden}
      canReveal={canReveal}
      ready={frame.ready}
      onReveal={() => {
        if (
          !asset ||
          !presentation.hasLocalFile(asset.target) ||
          !presentation.authorize(asset.target)
        )
          return false;
        presentation.prepare(attachmentKey(asset.target));
        setRevealed(true);
      }}
    />
  );
  return { hidden, frame, cover };
}

function OpenVerifiedFile({
  asset,
  presentation,
}: {
  asset: Asset;
  presentation: AttachmentPresentation;
}) {
  const { t } = useTranslation(["messages", "settings"]);
  const open = useOpenDocument(presentation);
  const dialog = useDialog();
  return (
    <Pressable
      accessibilityRole="button"
      style={styles.heldPreview}
      onPress={() => {
        void open(asset.target).catch(() => {
          if (presentation.authorize(asset.target))
            void dialog.show({
              title: t("messages:mediaOpenFailed"),
              tone: "error",
            });
        });
      }}
    >
      <Icon name="warning" size={20} color="#fff" />
      <Ink kind="caption" style={styles.overlayText}>
        {t("settings:fileReview")}
      </Ink>
      <Ink kind="caption" style={styles.overlayText}>
        {t("messages:mediaOpen")}
      </Ink>
    </Pressable>
  );
}

function GalleryPage({
  asset,
  dialog,
  presentation,
  foreground,
  initiallyRevealed = false,
  chatTransfer = true,
  onPlay,
  ...page
}: MediaViewerPageProps<IMessage> & {
  asset: Asset;
  dialog: ReturnType<typeof useDialog>;
  presentation: AttachmentPresentation;
  foreground: boolean;
  initiallyRevealed?: boolean;
  chatTransfer?: boolean;
  onPlay?(): void;
}) {
  const { t } = useTranslation(["messages", "common"]);
  const isVideo = videoFile(asset.item.name, asset.item.type);
  const attachment = useAttachment({
    asset: isVideo ? undefined : asset,
    active: foreground,
    presentation,
    message: page.message,
  });
  const { key, state, uri, shown, review } = attachment;
  const {
    hidden: concealed,
    frame,
    cover,
  } = usePhotoSpoiler(
    !!asset.item.spoiler,
    asset,
    presentation,
    attachment,
    initiallyRevealed,
  );
  useEffect(() => {
    if (
      foreground &&
      photo(asset.item) &&
      state.kind === "cached" &&
      isVerifiedMedia(state.asset, "image")
    )
      presentation.prepare(key);
  }, [asset.item, foreground, key, presentation, state]);
  if (isVideo)
    return (
      <VideoAttachment
        asset={asset}
        message={page.message}
        metadata={asset.item}
        dialog={dialog}
        presentation={presentation}
        foreground={foreground}
        frame={{ width: page.width, height: page.height, borderRadius: 0 }}
        onOpen={onPlay}
      />
    );
  return (
    <View
      style={[styles.placeholder, { width: page.width, height: page.height }]}
    >
      {uri && !frame.failed ? (
        <MediaViewerPage
          {...page}
          message={{ ...shown, image: uri }}
          imageProps={
            asset.item.spoiler
              ? {
                  ...page.imageProps,
                  fadeDuration: 0,
                  accessible: !concealed,
                  onLoad: frame.onDisplay,
                  onError: frame.onError,
                }
              : page.imageProps
          }
        />
      ) : (
        !concealed && review.state.preview && <Poster item={asset.item} />
      )}
      {cover}
      {attachment.local && !isVerifiedMedia(attachment.local, "image") ? (
        <OpenVerifiedFile asset={asset} presentation={presentation} />
      ) : frame.failed ? (
        <View style={styles.heldPreview}>
          <Ink kind="caption" style={styles.overlayText}>
            {t("messages:mediaOpenFailed")}
          </Ink>
        </View>
      ) : state.kind === "local" && !review.preview ? (
        <View style={styles.heldPreview}>
          <FileNotice review={review} open={review.reveal} />
        </View>
      ) : null}
      {chatTransfer && (shown.transfer || shown.isDownloadRequired) && (
        <VideoTransferOverlay
          message={shown}
          accessibilityLabel={t(
            shown.transfer ? "common:cancel" : "messages:mediaDownload",
          )}
        />
      )}
    </View>
  );
}

export function SharedMediaPhotoPage({
  row,
  senderName,
  presentation,
  ...page
}: MediaViewerPageProps<IMessage> & {
  row: SharedMediaRow;
  senderName: string;
  presentation: AttachmentPresentation;
}) {
  const dialog = useDialog();
  const message: IMessage = {
    _id: JSON.stringify([row.group, row.message, row.source, row.item.index]),
    text: row.caption,
    createdAt: row.at * 1000,
    user: { _id: row.sender, name: senderName },
  };
  const asset: Asset = {
    target: [row.group, row.message, row.source, row.item.index],
    item: row.item,
  };

  return (
    <GalleryPage
      key={attachmentKey(asset.target)}
      {...page}
      message={message}
      asset={asset}
      dialog={dialog}
      presentation={presentation}
      chatTransfer={false}
      foreground
    />
  );
}

function PhotoAttachment({
  asset,
  visible,
  metadata,
  message,
  presentation,
  foreground,
  timestampBackdrop,
  imagePath,
  frame: tile,
  upload,
  openPhoto,
}: Omit<AttachmentProps, "asset"> & {
  asset?: Asset;
  visible: boolean;
  metadata: Item | PendingMediaFile["file"];
  foreground: boolean;
  timestampBackdrop: boolean;
  imagePath?: string;
  frame?: AlbumFrame;
  upload?: AttachmentUpload;
  openPhoto: () => void;
}) {
  const { t } = useTranslation(["messages", "common"]);
  const { width } = useWindowDimensions();
  const backdrop = useGlassBackdropTarget();
  const { preferences } = useGlassTheme();
  const attachment = useAttachment({
    asset,
    active: foreground && visible,
    message,
    presentation,
  });
  const { state, key, uri, shown, review } = attachment;
  const spoiler =
    "round" in metadata
      ? metadata.spoiler
      : metadata.presentation === "spoiler";
  const {
    hidden: concealed,
    frame: decoded,
    cover,
  } = usePhotoSpoiler(!!spoiler, asset, presentation, attachment);
  const visualWidth = Math.min(width * 0.67, 300);
  const frame = tile ?? {
    width: visualWidth,
    height: posterSize(metadata, visualWidth),
    borderRadius: 16,
  };
  // Chat Kit preserves rowKey across the MDK echo. Keep the selected local
  // image mounted until the verified lease is ready, without a second bubble.
  const [preview, setPreview] = useState(
    () => imagePath && localUri(imagePath),
  );
  const local =
    uri ??
    (upload ||
    state.kind === "checking" ||
    state.kind === "cached" ||
    state.kind === "preparing"
      ? preview
      : undefined);
  useEffect(() => {
    // Prepare only verified, retained bytes. The cover can then dissolve
    // immediately on touch. Remote images still require Download first.
    if (
      foreground &&
      visible &&
      state.kind === "cached" &&
      isVerifiedMedia(state.asset, "image")
    )
      presentation.prepare(key);
  }, [foreground, visible, key, presentation, state]);
  const photo =
    (concealed && (!uri || !!upload)) || decoded.failed
      ? null
      : (review.preview || !!upload) && (
          <Image
            source={local}
            accessible={false}
            recyclingKey={key}
            style={StyleSheet.absoluteFill}
            contentFit="cover"
            placeholder={
              review.state.preview && metadata.thumbhash
                ? { thumbhash: metadata.thumbhash }
                : undefined
            }
            placeholderContentFit="cover"
            onDisplay={() => {
              decoded.onDisplay();
              if (uri && preview) setPreview(undefined);
            }}
            onError={decoded.onError}
            cachePolicy="none"
          />
        );
  const notice = attachmentNotice(state);
  return (
    <View style={[styles.item, tile && { width: tile.width }]}>
      <View style={[styles.placeholder, frame]}>
        {timestampBackdrop && backdrop && !preferences.reduceTransparency ? (
          <BlurTargetView ref={backdrop} style={StyleSheet.absoluteFill}>
            {photo}
            {cover}
          </BlurTargetView>
        ) : (
          <>
            {photo}
            {cover}
          </>
        )}
        {upload ? (
          upload.retry ? (
            <Pressable
              style={styles.photoControl}
              accessibilityRole="button"
              accessibilityLabel={t("common:retry")}
              onPress={upload.retry}
            >
              <Icon name="refresh" color="#fff" size={25} />
            </Pressable>
          ) : (
            <View
              style={StyleSheet.absoluteFill}
              pointerEvents="none"
              accessible
              accessibilityRole="progressbar"
              accessibilityLabel={t("messages:messageSending")}
            >
              <View style={styles.photoControl}>
                <ActivityIndicator size="large" color="#fff" />
              </View>
            </View>
          )
        ) : asset &&
          attachment.local &&
          !isVerifiedMedia(attachment.local, "image") ? (
          <OpenVerifiedFile asset={asset} presentation={presentation} />
        ) : decoded.failed ? (
          <View style={styles.heldPreview}>
            <Ink kind="caption" style={styles.overlayText}>
              {t("messages:mediaOpenFailed")}
            </Ink>
          </View>
        ) : state.kind === "local" && !review.preview && asset ? (
          <View style={styles.heldPreview}>
            <FileNotice review={review} open={review.reveal} />
          </View>
        ) : uri && !concealed ? (
          <Pressable
            style={StyleSheet.absoluteFill}
            accessibilityRole="imagebutton"
            accessibilityLabel={t("messages:sharedMedia.view")}
            onPress={openPhoto}
          />
        ) : shown.transfer || shown.isDownloadRequired ? (
          <VideoTransferOverlay
            message={shown}
            accessibilityLabel={t(
              shown.transfer ? "common:cancel" : "messages:mediaDownload",
            )}
          />
        ) : null}
        {!upload && shown.isDownloadRequired && review.warning && (
          <View style={styles.offerWarning}>
            <FileNotice review={review} compact />
          </View>
        )}
        {metadata.duration != null && (
          <Ink kind="caption" style={styles.duration}>
            {formatDuration(Number(metadata.duration))}
          </Ink>
        )}
      </View>
      {notice && !spoiler && (
        <Ink kind="caption">{t(`messages:${notice}`)}</Ink>
      )}
    </View>
  );
}

function Attachment({
  conversation,
  visible,
  onForward,
  messageActions,
  ...props
}: AttachmentProps &
  DocumentActions & {
    conversation: string;
    foreground: boolean;
    visible: boolean;
  }) {
  const { t } = useTranslation("messages");
  const {
    asset: { item, target, speech: source },
    presentation,
  } = props;
  const { state, uri, shown, review } = useAttachment({
    ...props,
    active: visible && props.foreground,
  });
  const { identity } = useLocal();
  const transcript = useVoiceTranscript(
    source,
    (state.kind === "cached" || state.kind === "local") && review.state.preview,
    visible,
  );
  const position =
    props.message.user._id === identity.publicKey ? "right" : "left";
  const local = verifiedAsset(state);
  const audio = local
    ? isVerifiedMedia(local, "audio")
    : audioFile(item.name, item.type);
  const notice = attachmentNotice(state);

  let body;
  if (audio) {
    const source = presentation.sourceFor(target);
    if (!source || props.message.isViewOnce) return null;
    const player = {
      track: audioTrackForMessage(
        source,
        item,
        props.message,
        conversation,
        t("voiceMessage"),
      ),
      ready: state.kind === "cached" || state.kind === "local",
      checking: state.kind === "checking",
      downloading: state.kind === "downloading",
      progress: shown.transfer?.progress,
      outgoing: position === "right",
      authorize: () => Boolean(presentation.authorize(target)),
      review,
    };
    body = item.voice ? (
      <VoiceMessageAttachment
        {...player}
        message={shown}
        transcript={transcript}
      />
    ) : (
      <AudioAttachment {...player} />
    );
  } else {
    body = (
      <DocumentAttachment
        key={attachmentKey(target)}
        asset={props.asset}
        cached={hasRetainedAttachment(state)}
        presentation={presentation}
        message={{
          ...shown,
          file: {
            uri,
            name: local?.name ?? item.name,
            size: item.size,
            mimeType: local?.type ?? item.type,
          },
        }}
        position={position}
        foreground={props.foreground}
        onForward={onForward}
        messageActions={messageActions}
      />
    );
  }

  return (
    <View style={styles.item}>
      {body}
      {visible && review.warning && <FileNotice review={review} />}
      {notice && <Ink kind="caption">{t(notice)}</Ink>}
    </View>
  );
}

function DocumentAttachment({
  asset: { target, item },
  cached,
  message,
  presentation,
  position,
  foreground,
  onForward,
  messageActions,
}: AttachmentProps &
  DocumentActions & {
    cached: boolean;
    position: "left" | "right";
    foreground: boolean;
  }) {
  const { t } = useTranslation(["messages", "common"]);
  const { colors } = useChatKitTheme();
  const dialog = useDialog();
  const approveHandoff = useFileApproval();
  const openDocument = useOpenDocument(presentation);
  const view = useRef<ComponentRef<typeof View>>(null);
  const [anchor, setAnchor] = useState<{
    pageX: number;
    pageY: number;
    bubbleWidth: number;
    bubbleHeight: number;
  }>();
  const key = attachmentKey(target);
  const active = !!anchor && foreground && !!presentation.authorize(target);
  if (anchor && !active) setAnchor(undefined);
  function failed() {
    if (presentation.authorize(target))
      void dialog.show({ title: t("messages:mediaOpenFailed"), tone: "error" });
  }
  function activate() {
    if (!presentation.authorize(target)) return;
    if (message.transfer) presentation.cancel(key);
    else if (message.isDownloadRequired) presentation.download(key, false);
    else void openDocument(target).catch(failed);
  }
  const label = t(
    message.transfer
      ? "common:cancel"
      : message.isDownloadRequired
        ? "messages:mediaDownload"
        : "messages:mediaOpen",
  );
  const file = (
    <MessageFile
      currentMessage={message}
      position={position}
      onPress={activate}
      accessibilityHint={label}
    />
  );
  if (!onForward && !messageActions) return file;
  function actions() {
    const items: MessageMenuItem[] = [
      {
        key: "open",
        label,
        onPress: activate,
        icon: (props) => (
          <Icon
            name={
              message.transfer
                ? "close"
                : message.isDownloadRequired
                  ? "download"
                  : "openExternal"
            }
            {...props}
          />
        ),
      },
    ];
    if (cached) {
      if (onForward)
        items.push({
          key: "forward",
          label: t("messages:sharedMedia.forwardFile"),
          onPress: () => onForward(item.index),
          icon: (props) => <Icon name="forward" {...props} />,
        });
      for (const action of ["save", "share"] as const)
        items.push({
          key: action,
          label: t(
            action === "save" ? "messages:mediaSave" : "messages:mediaShare",
          ),
          icon: (props) => (
            <Icon name={action === "save" ? "download" : "share"} {...props} />
          ),
          onPress: () =>
            void exportMarmotAttachment(
              presentation,
              target,
              action,
              approveHandoff,
            ).catch(failed),
        });
    }
    for (const action of messageActions?.() ?? []) {
      if (action.key === "reply" || action.key === "pin") items.push(action);
      if (action.key === "delete")
        items.push({ ...action, label: t("messages:deleteWholeMessage") });
    }
    return items;
  }
  return (
    <>
      <Pressable
        ref={view}
        accessible
        collapsable={false}
        accessibilityRole="button"
        accessibilityLabel={item.name}
        accessibilityHint={label}
        onPress={activate}
        delayLongPress={400}
        onLongPress={() => {
          if (!presentation.authorize(target)) return;
          view.current?.measureInWindow(
            (pageX, pageY, bubbleWidth, bubbleHeight) => {
              if (bubbleWidth && bubbleHeight && presentation.authorize(target))
                setAnchor({ pageX, pageY, bubbleWidth, bubbleHeight });
            },
          );
        }}
      >
        <View
          collapsable={false}
          pointerEvents="none"
          importantForAccessibility="no-hide-descendants"
          accessibilityElementsHidden
        >
          {file}
        </View>
      </Pressable>
      {anchor && active && (
        <ContextMenu
          {...anchor}
          visible
          onDismiss={() => setAnchor(undefined)}
          position={position}
          messagePreview={
            <View
              pointerEvents="none"
              style={{
                borderRadius: 14,
                backgroundColor:
                  position === "right"
                    ? colors.outgoingBubble
                    : colors.incomingBubble,
              }}
            >
              {file}
            </View>
          }
          items={actions()}
        />
      )}
    </>
  );
}

function VideoAttachment({
  asset,
  dialog,
  message,
  metadata,
  presentation,
  poster,
  upload,
  position,
  foreground,
  frame,
  onOpen,
  timestampBackdrop,
}: Omit<AttachmentProps, "asset"> & {
  asset?: Asset;
  dialog: ReturnType<typeof useDialog>;
  metadata: Item | PendingMediaFile["file"];
  poster?: ImageRef;
  upload?: AttachmentUpload;
  position?: "left" | "right";
  foreground: boolean;
  frame?: AlbumFrame;
  onOpen?: () => void;
  timestampBackdrop?: boolean;
}) {
  const { video, roundNotes } = useLocal();
  const { t, i18n } = useTranslation(["video", "messages", "common"]);
  const { reduceMotion } = useTheme();
  const visible = useIsMessageViewable(message._id, message.rowKey);
  const { state, shown, review } = useAttachment({
    asset,
    message,
    presentation,
    active: foreground && (visible === true || (!!frame && !!onOpen)),
  });
  const target = asset?.target;
  const [group, id, event, index] = target ?? [];
  const [opening, setOpening] = useState(false);
  const previewKey = message.rowKey ?? message._id;
  const [lastPoster, setLastPoster] = useState<{
    key: IMessage["_id"];
    image: ImageRef;
  }>();
  if (poster && (lastPoster?.key !== previewKey || lastPoster.image !== poster))
    setLastPoster({ key: previewKey, image: poster });
  const preview =
    poster ?? (lastPoster?.key === previewKey ? lastPoster.image : undefined);
  const round =
    "round" in metadata ? metadata.round : metadata.presentation === "round";
  const ready =
    state.kind === "cached" ||
    state.kind === "local" ||
    (!round &&
      target !== undefined &&
      preview !== undefined &&
      state.kind === "checking");
  const busy =
    opening ||
    (target !== undefined &&
      !ready &&
      (state.kind === "checking" || state.kind === "preparing"));
  const videoStyle = useVideoFrame(metadata.dimensions);
  const duration = Number(metadata.duration);
  const fraction = upload?.progress;
  const percent =
    fraction == null
      ? undefined
      : new Intl.NumberFormat(i18n.language, { style: "percent" }).format(
          Math.floor(fraction * 100) / 100,
        );
  const acquire = useCallback<AcquireNote>(
    (options) => {
      if (
        group === undefined ||
        id === undefined ||
        event === undefined ||
        index === undefined
      )
        throw new Error("MediaUnavailable");
      const source = presentation.authorize([group, id, event, index]);
      if (!source) throw new Error("MediaUnavailable");
      return roundNotes.acquire(source, options);
    },
    [event, group, id, index, presentation, roundNotes],
  );

  const local = verifiedAsset(state);
  const asFile = local && !isVerifiedMedia(local, "video");
  const loaded = useRoundPlayer(
    !asFile &&
      round &&
      foreground &&
      ready &&
      visible === true &&
      review.preview
      ? acquire
      : undefined,
  );
  const thumbnail =
    review.preview || !!upload ? (
      <Poster
        item={metadata}
        source={preview}
        timestampBackdrop={timestampBackdrop}
      />
    ) : (
      <View style={StyleSheet.absoluteFill} />
    );
  const videoMessage: IMessage = {
    ...shown,
    video: undefined,
    _id: upload?.id ?? shown._id,
    duration: Number.isFinite(duration) && duration > 0 ? duration : undefined,
    videoNote: round,
    isDownloadRequired: target !== undefined && shown.isDownloadRequired,
    transfer:
      fraction === undefined
        ? shown.transfer
        : { type: "upload", progress: fraction },
  };
  async function play() {
    if (!target || busy || !ready) return;
    const source = presentation.authorize(target);
    if (!source) return;
    setOpening(true);
    onOpen?.();
    try {
      const opened = await video.open({
        kind: "attachment",
        source,
        title: metadata.name,
        duration:
          Number.isFinite(duration) && duration > 0 ? duration : undefined,
        dimensions: metadata.dimensions,
        thumbhash: review.state.preview ? metadata.thumbhash : undefined,
      });
      if (!opened && presentation.authorize(target))
        void dialog.show({
          title: t("video:settings.openFailed"),
          tone: "error",
        });
    } finally {
      setOpening(false);
    }
  }

  const notice = target ? attachmentNotice(state) : undefined;
  return (
    <View style={[styles.item, frame && { width: frame.width }]}>
      <Transition.Boundary
        id={
          target ? videoOrigin(target) : String(message.rowKey ?? message._id)
        }
        enabled={target !== undefined && !round && !reduceMotion && !onOpen}
        style={round || onOpen ? undefined : styles.videoOrigin}
      >
        {asFile && asset ? (
          <View style={[styles.placeholder, frame ?? videoStyle]}>
            <OpenVerifiedFile asset={asset} presentation={presentation} />
          </View>
        ) : loaded ? (
          <RoundVideoNote
            player={loaded.player}
            message={videoMessage}
            position={position}
            poster={thumbnail}
            onRequestPlay={(stop) =>
              !loaded.signal.aborted &&
              Boolean(target && presentation.authorize(target)) &&
              roundNotes.claim(stop)
            }
          />
        ) : (
          <MessageVideo
            currentMessage={videoMessage}
            position={position}
            poster={thumbnail}
            videoStyle={round ? undefined : [videoStyle, frame]}
            onOpen={
              !round && target && ready
                ? () => review.review(() => void play())
                : undefined
            }
            renderPosterControls={({ playControl, transferControl }) => {
              if (upload?.retry)
                return (
                  <Pressable
                    style={styles.videoControl}
                    accessibilityRole="button"
                    accessibilityLabel={t("common:retry")}
                    onPress={upload.retry}
                  >
                    <Icon name="refresh" size={22} color="#fff" />
                  </Pressable>
                );
              if (percent != null)
                return (
                  <VideoTransferOverlay
                    message={videoMessage}
                    accessibilityLabel={t("common:cancel") + ", " + percent}
                    renderProgress={() => (
                      <Ink kind="caption" style={styles.percent}>
                        {percent}
                      </Ink>
                    )}
                  />
                );
              if (busy)
                return (
                  <View style={styles.videoControl}>
                    <ActivityIndicator color="#fff" />
                  </View>
                );
              return (
                <>
                  {playControl}
                  {transferControl}
                </>
              );
            }}
          />
        )}
      </Transition.Boundary>
      {shown.isDownloadRequired && review.warning && (
        <FileNotice review={review} />
      )}
      {target && ready && !review.preview && (
        <FileNotice
          review={review}
          open={round ? review.reveal : () => void play()}
        />
      )}
      {notice && <Ink kind="caption">{t(`messages:${notice}`)}</Ink>}
    </View>
  );
}

const styles = StyleSheet.create({
  stack: { gap: space.xs, padding: space.xs },
  album: {
    flexDirection: "row",
    flexWrap: "wrap",
    padding: space.xs,
    gap: albumGap,
  },
  item: { gap: space.xs },
  offerWarning: { position: "absolute", top: space.xs, start: space.xs },
  heldPreview: { flex: 1, alignItems: "center", justifyContent: "center" },
  placeholder: { backgroundColor: "#333438", overflow: "hidden" },
  overlayText: {
    color: "#fff",
    textAlign: "center",
    backgroundColor: "#0009",
    padding: space.sm,
    borderRadius: 12,
  },
  photoControl: {
    position: "absolute",
    top: "50%",
    left: "50%",
    marginTop: -24,
    marginLeft: -24,
    width: 48,
    height: 48,
    borderRadius: 24,
    backgroundColor: "#0006",
    justifyContent: "center",
    alignItems: "center",
  },
  videoControl: {
    ...StyleSheet.absoluteFillObject,
    alignItems: "center",
    justifyContent: "center",
    backgroundColor: "#0004",
  },
  percent: { color: "#fff" },
  videoOrigin: { alignSelf: "flex-start" },
  timestampTint: { backgroundColor: "rgba(0,0,0,0.36)" },
  opaqueTimestamp: { backgroundColor: "#303035" },
  duration: {
    position: "absolute",
    bottom: 8,
    end: 8,
    color: "#fff",
    backgroundColor: "#0009",
    borderRadius: 8,
    paddingHorizontal: 5,
  },
});
