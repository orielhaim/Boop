import {
  requireNativeViewManager,
  requireOptionalNativeModule,
} from "expo-modules-core";
import { Image } from "expo-image";
import { File } from "expo-file-system";
import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import {
  ActivityIndicator,
  BackHandler,
  FlatList,
  Keyboard,
  Platform,
  Pressable,
  View,
  useWindowDimensions,
  type ViewProps,
} from "react-native";
import { useKeyboardState } from "react-native-keyboard-controller";
import { StyleSheet } from "react-native-unistyles";
import { GlassDropdown } from "@/components/glassyui/glass-dropdown";
import {
  Action,
  Icon,
  IconButton,
  Ink,
  tapFeedback,
} from "@/components/ui/kit";
import {
  galleryImage,
  galleryUploads,
  toggleGallerySpoilers,
  updateGallerySelection,
  type GalleryPick,
  type LibraryPick,
} from "@/core/marmot/gallery-selection";
import type { MarmotUpload } from "@/core/marmot/native";
import { videoFile } from "@/core/video/types";
import { maxSharedItems } from "@/core/share-in/payloads";
import { directionFor, namespaces, resolveLanguage } from "@/i18n";
import { useTheme } from "@/theme";

type Selection = { nativeEvent: { uris: string[] } };
type Props = ViewProps & {
  preselected: string[];
  onSelectionChange(event: Selection): void;
  onPick(event: Selection): void;
  onUnavailable(event: { nativeEvent: { reason: string } }): void;
};

const available =
  Platform.OS === "android" &&
  requireOptionalNativeModule<{ isAvailable(): boolean }>(
    "BoopPhotoPicker",
  )?.isAvailable();

const Picker = available
  ? requireNativeViewManager<Props>("BoopPhotoPicker")
  : null;

type Options = {
  onSend(files: MarmotUpload[], caption: string): Promise<boolean>;
  onClose(): void;
  draft: string;
};

export function useGallerySelection({ onSend, onClose, draft }: Options) {
  const { t } = useTranslation(namespaces);
  const { height, width } = useWindowDimensions();
  const keyboard = useKeyboardState((state) => state.isVisible);
  const [items, setItems] = useState<GalleryPick[]>([]);
  const [expanded, setExpanded] = useState(false);
  const [review, setReview] = useState(false);
  const [generation, reset] = useState(0);
  const [unavailable, setUnavailable] = useState(!Picker);
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  const active = useRef<AbortController | undefined>(undefined);
  useEffect(() => () => active.current?.abort(), []);
  const count = items.length;
  const preview = count > 0 && (review || keyboard || unavailable);
  const grants = items.flatMap((item) =>
    item.type === "grant" ? [item.uri] : [],
  );
  const limit = count > maxSharedItems;
  useEffect(() => {
    if (!preview || unavailable || busy) return;
    const subscription = BackHandler.addEventListener(
      "hardwareBackPress",
      () => {
        Keyboard.dismiss();
        setReview(false);
        return true;
      },
    );
    return () => subscription.remove();
  }, [busy, preview, unavailable]);

  function change(changes: { picked: LibraryPick[] } | { granted: string[] }) {
    if (active.current) return;
    setFailed(false);
    setItems((current) => updateGallerySelection(current, changes));
    if ("picked" in changes) setReview(true);
  }

  useEffect(() => {
    // Grants are opaque. Resolve only the selected URIs, once, for both the
    // gallery menu and the individual thumbnail controls.
    const pending = items.filter(
      (item) => item.type === "grant" && !item.mediaType,
    );
    if (!pending.length) return;
    const request = requestIdleCallback(() => {
      const types = new Map<string, "image" | "video">();
      for (const item of pending) {
        let mime = "";
        try {
          mime = new File(item.uri).type;
        } catch {
          // A revoked grant is rejected at native staging on Send.
        }
        types.set(item.uri, videoFile(item.uri, mime) ? "video" : "image");
      }
      setItems((current) =>
        current.map((item) =>
          item.type === "grant" && types.has(item.uri)
            ? { ...item, mediaType: types.get(item.uri) }
            : item,
        ),
      );
    });
    return () => cancelIdleCallback(request);
  }, [items]);

  const photos = items.filter(galleryImage);
  const hideAll = photos.some((item) => !item.spoiler);
  function toggleSpoiler(uri?: string) {
    if (active.current) return;
    setItems((current) => toggleGallerySpoilers(current, uri));
    setReview(true);
  }

  function remove(uri?: string) {
    if (active.current) return;
    setItems((current) =>
      uri ? current.filter((item) => item.uri !== uri) : [],
    );
    if (!uri || count === 1) {
      setReview(false);
      Keyboard.dismiss();
    }
    reset((previous) => previous + 1);
    setFailed(false);
  }

  async function send(caption: string) {
    if (active.current || !count || limit) return;
    const operation = new AbortController();
    active.current = operation;
    setBusy(true);
    setReview(true);
    setFailed(false);
    Keyboard.dismiss();
    tapFeedback();
    try {
      let sent = false;
      if (grants.length) {
        const { withPickedMedia } = await import("@/core/share-in/android");
        await withPickedMedia(grants, operation.signal, async (copies) => {
          sent = await onSend(galleryUploads(items, copies), caption);
        });
      } else sent = await onSend(galleryUploads(items, []), caption);
      if (sent && !operation.signal.aborted) onClose();
    } catch {
      if (!operation.signal.aborted) setFailed(true);
    } finally {
      active.current = undefined;
      if (!operation.signal.aborted) setBusy(false);
    }
  }

  const tall = expanded || keyboard;
  const maxHeight = Math.min(height * (tall ? 0.83 : 0.5), tall ? 820 : 486);
  const panelHeight =
    preview && !tall
      ? Math.min(
          maxHeight,
          68 +
            (count === 1
              ? width * 0.8
              : (Math.ceil(count / 3) * width) / Math.min(count, 3)),
        )
      : !unavailable || preview
        ? maxHeight
        : 170;
  return {
    panelHeight,
    selection: {
      count,
      initialCaption: draft,
      onPick: (picked: LibraryPick[]) => change({ picked }),
      onSend: (caption: string) => void send(caption),
    },
    panel(openGallery: () => void) {
      const toggle = () => {
        Keyboard.dismiss();
        setReview(!preview);
      };
      return (
        <View style={styles.content}>
          <GalleryHeader
            count={count}
            preview={preview}
            expanded={tall}
            canBrowse={!unavailable}
            onExpand={() => {
              if (keyboard) {
                Keyboard.dismiss();
                setReview(true);
              }
              setExpanded(!tall);
            }}
            onToggle={toggle}
            hideAll={hideAll}
            onSpoiler={photos.length ? () => toggleSpoiler() : undefined}
            onClear={() => remove()}
            onOpen={openGallery}
            onClose={onClose}
            busy={busy}
          />
          {limit || failed ? (
            <Ink kind="caption" accessibilityRole="alert" style={styles.error}>
              {limit
                ? t("messages:galleryLimit", { limit: maxSharedItems })
                : t("messages:mediaPrepareFailed")}
            </Ink>
          ) : null}
          {preview ? (
            <SelectedMedia
              items={items}
              onRemove={remove}
              onSpoiler={toggleSpoiler}
              busy={busy}
            />
          ) : Picker && !unavailable ? (
            <Picker
              key={generation}
              preselected={grants}
              style={styles.grid}
              onSelectionChange={(event) =>
                change({ granted: event.nativeEvent.uris })
              }
              onPick={(event) => {
                change({ granted: event.nativeEvent.uris });
                setReview(true);
              }}
              onUnavailable={() => setUnavailable(true)}
              pointerEvents={busy ? "none" : "auto"}
            />
          ) : (
            <View style={styles.fallback}>
              <Action onPress={openGallery}>
                {t("chatKit:labels.attachChooseFromGallery")}
              </Action>
            </View>
          )}
        </View>
      );
    },
  };
}

function GalleryHeader({
  count,
  preview,
  expanded,
  canBrowse,
  hideAll,
  onSpoiler,
  onExpand,
  onToggle,
  onClear,
  onOpen,
  onClose,
  busy,
}: {
  count: number;
  preview: boolean;
  expanded: boolean;
  canBrowse: boolean;
  hideAll: boolean;
  onSpoiler?: () => void;
  busy: boolean;
  onExpand(): void;
  onToggle(): void;
  onClear(): void;
  onOpen(): void;
  onClose(): void;
}) {
  const { t, i18n } = useTranslation(namespaces);
  const gallery = t("chatKit:labels.attachGallery");
  const title = count ? t("messages:gallerySelected", { count }) : gallery;
  const [open, setOpen] = useState(false);
  return (
    <View
      style={[
        styles.header,
        { direction: directionFor(resolveLanguage(i18n.resolvedLanguage)) },
      ]}
    >
      <IconButton
        icon={preview && canBrowse ? "back" : "close"}
        tone="plain"
        label={preview && canBrowse ? t("common:back") : t("common:close")}
        onPress={preview && canBrowse ? onToggle : onClose}
      />
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={title}
        accessibilityHint={t("messages:resizeGallery")}
        accessibilityState={{ expanded }}
        style={styles.title}
        onPress={onExpand}
      >
        <Ink kind="rowTitle" numberOfLines={1}>
          {title}
        </Ink>
        <Icon name={expanded ? "expand" : "collapse"} size={16} />
      </Pressable>
      {busy ? (
        <ActivityIndicator
          style={styles.menu}
          accessibilityLabel={t("messages:messageSending")}
        />
      ) : (
        <GlassDropdown open={open} onOpenChange={setOpen}>
          <GlassDropdown.Trigger activation="manual" glass={false}>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={t("messages:galleryOptions")}
              accessibilityState={{ expanded: open }}
              style={styles.menu}
              onPress={() => {
                tapFeedback();
                setOpen((value) => !value);
              }}
            >
              <Icon name="moreVertical" />
            </Pressable>
          </GlassDropdown.Trigger>
          <GlassDropdown.Content placement="above" alignment="end">
            <GlassDropdown.Item icon="media" onSelect={onOpen}>
              {t("messages:freeSelection")}
            </GlassDropdown.Item>
            {count > 0 && (!preview || canBrowse) && (
              <GlassDropdown.Item icon="fullscreen" onSelect={onToggle}>
                {preview ? gallery : t("messages:previewSelection")}
              </GlassDropdown.Item>
            )}
            {onSpoiler && (
              <GlassDropdown.Item icon="eyeOff" onSelect={onSpoiler}>
                {t(hideAll ? "messages:hidePhotos" : "messages:showPhotos")}
              </GlassDropdown.Item>
            )}
            {count > 0 && (
              <GlassDropdown.Item destructive icon="trash" onSelect={onClear}>
                {t("messages:clearSelection")}
              </GlassDropdown.Item>
            )}
          </GlassDropdown.Content>
        </GlassDropdown>
      )}
    </View>
  );
}

function SelectionThumbnail({
  item,
  single,
  busy,
  position,
  onSpoiler,
}: {
  item: GalleryPick;
  single: boolean;
  busy: boolean;
  position: number;
  onSpoiler(): void;
}) {
  const { reduceMotion } = useTheme();
  const { t } = useTranslation("messages");
  const isVideo =
    item.type === "video" ||
    (item.type === "grant" && item.mediaType === "video");
  return (
    <>
      <Image
        source={item.uri}
        blurRadius={item.spoiler && !isVideo ? 24 : 0}
        accessibilityLabel={t(
          isVideo ? "chatPreview.video" : "chatPreview.photo",
        )}
        cachePolicy="none"
        contentFit={single ? "contain" : "cover"}
        transition={reduceMotion ? 0 : 120}
        style={styles.image}
      />
      {galleryImage(item) && (
        <Pressable
          accessibilityRole="checkbox"
          accessibilityState={{ checked: !!item.spoiler, disabled: busy }}
          accessibilityLabel={t(item.spoiler ? "showImage" : "hideImage", {
            position,
          })}
          style={[styles.spoilerButton, item.spoiler && styles.spoilerSelected]}
          disabled={busy}
          onPress={onSpoiler}
        >
          <Icon
            name="eyeOff"
            size={19}
            color="#fff"
            weight={item.spoiler ? "fill" : "regular"}
          />
        </Pressable>
      )}
      {isVideo && (
        <View pointerEvents="none" style={styles.video}>
          <Icon name="play" size={16} color="#fff" />
        </View>
      )}
    </>
  );
}

function SelectedMedia({
  items,
  busy,
  onRemove,
  onSpoiler,
}: {
  items: GalleryPick[];
  busy: boolean;
  onRemove(uri: string): void;
  onSpoiler(uri: string): void;
}) {
  const { t } = useTranslation(namespaces);
  const { colors } = useTheme();
  const columns = items.length === 1 ? 1 : items.length === 2 ? 2 : 3;
  return (
    <FlatList
      key={columns}
      data={items}
      style={styles.grid}
      numColumns={columns}
      initialNumToRender={9}
      windowSize={3}
      keyboardShouldPersistTaps="handled"
      keyExtractor={(item) => item.uri}
      renderItem={({ item, index }) => (
        <View
          style={[
            styles.preview,
            { width: `${100 / columns}%` },
            columns === 1 && styles.single,
          ]}
        >
          <SelectionThumbnail
            key={item.uri}
            item={item}
            single={columns === 1}
            busy={busy}
            position={index + 1}
            onSpoiler={() => onSpoiler(item.uri)}
          />
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={t("messages:removeSelection", {
              position: index + 1,
            })}
            style={styles.remove}
            hitSlop={8}
            disabled={busy}
            onPress={() => onRemove(item.uri)}
          >
            {columns > 1 && (
              <Ink kind="caption" style={{ color: colors.outgoingInk }}>
                {index + 1}
              </Ink>
            )}
            <Icon name="close" color={colors.outgoingInk} size={15} />
          </Pressable>
        </View>
      )}
    />
  );
}

const styles = StyleSheet.create(({ colors, space, radius }) => ({
  content: { flex: 1 },
  grid: { flex: 1, marginHorizontal: -space.md },
  header: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    marginBottom: space.xs,
  },
  title: {
    minHeight: 44,
    flexShrink: 1,
    flexDirection: "row",
    justifyContent: "center",
    alignItems: "center",
    gap: space.xs,
  },
  menu: {
    width: 44,
    height: 44,
    alignItems: "center",
    justifyContent: "center",
  },
  fallback: { flex: 1, alignItems: "center", justifyContent: "center" },
  preview: { aspectRatio: 1, padding: 1 },
  single: { aspectRatio: 1.25 },
  image: { flex: 1, backgroundColor: colors.recessed },
  video: {
    position: "absolute",
    start: space.sm,
    bottom: space.sm,
    borderRadius: radius.round,
    backgroundColor: "#000A",
    padding: space.xs,
  },
  spoilerButton: {
    position: "absolute",
    bottom: space.xs,
    start: space.xs,
    width: 40,
    height: 40,
    borderRadius: radius.round,
    backgroundColor: "#000A",
    alignItems: "center",
    justifyContent: "center",
  },
  spoilerSelected: { backgroundColor: colors.outgoing },
  remove: {
    position: "absolute",
    top: space.sm,
    end: space.sm,
    minWidth: 28,
    minHeight: 28,
    paddingHorizontal: space.sm,
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "center",
    borderRadius: radius.round,
    backgroundColor: "#000A",
    gap: space.xs,
  },
  error: { color: colors.danger, padding: space.xs },
}));
