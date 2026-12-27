import type { PickedAttachment } from "@kesha-antonov/react-native-chat";
import type { MarmotUpload } from "./native";
import { localAttachmentUpload } from "./media-send";
import { maxSharedItems } from "../share-in/payloads";

export type LibraryPick = Extract<
  PickedAttachment,
  { type: "image" | "video" }
>;
export type GalleryPick = (
  LibraryPick | { type: "grant"; uri: string; mediaType?: "image" | "video" }
) & {
  spoiler?: boolean;
};

export function galleryImage(item: GalleryPick) {
  return (
    item.type === "image" ||
    (item.type === "grant" && item.mediaType === "image")
  );
}

export function toggleGallerySpoilers(
  items: readonly GalleryPick[],
  uri?: string,
) {
  const hide = items.some((item) => galleryImage(item) && !item.spoiler);
  return items.map((item) =>
    !galleryImage(item) || (uri && item.uri !== uri)
      ? item
      : { ...item, spoiler: uri ? !item.spoiler : hide },
  );
}

// The embedded picker reports its entire selection on each change. Keep
// system-picker files, preserve tap order and drop revoked grants immediately.
export function updateGallerySelection(
  current: readonly GalleryPick[],
  changes: { granted: readonly string[] } | { picked: readonly LibraryPick[] },
): GalleryPick[] {
  const next =
    "granted" in changes
      ? changes.granted.map((uri) => ({ type: "grant" as const, uri }))
      : changes.picked;
  const retained = "granted" in changes ? new Set(changes.granted) : undefined;
  const unique = new Map<string, GalleryPick>();
  for (const item of current)
    if (!retained || item.type !== "grant" || retained.has(item.uri))
      unique.set(item.uri, item);
  for (const item of next)
    if (!unique.has(item.uri)) unique.set(item.uri, item);
  return [...unique.values()];
}

export function galleryUploads(
  items: readonly GalleryPick[],
  copies: readonly { name: string; uri: string; mimeType: string }[],
): MarmotUpload[] {
  if (!items.length || items.length > maxSharedItems)
    throw new Error("InvalidMediaPath");
  let index = 0;
  const files = items.map((item) => {
    let file: MarmotUpload;
    if (item.type === "grant") {
      const copy = copies[index++];
      if (!copy) throw new Error("InvalidMediaPath");
      file = localAttachmentUpload(
        copy.uri,
        copy.name,
        copy.mimeType,
        copy.mimeType.startsWith("image/") ? "image" : "video",
      );
    } else {
      file = localAttachmentUpload(
        item.uri,
        item.fileName,
        item.mimeType,
        item.type,
      );
    }
    if (item.spoiler && file.type.startsWith("image/"))
      file.presentation = "spoiler";
    if (item.type === "grant") return file;
    const { width, height } = item;
    if (
      width &&
      height &&
      Number.isSafeInteger(width) &&
      Number.isSafeInteger(height) &&
      width > 0 &&
      height > 0
    )
      file.dimensions = `${width}x${height}`;
    return file;
  });
  if (index !== copies.length) throw new Error("InvalidMediaPath");
  return files;
}
