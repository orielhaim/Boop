import { expect, test } from "bun:test";
import {
  galleryUploads,
  toggleGallerySpoilers,
  updateGallerySelection,
  type GalleryPick,
  type LibraryPick,
} from "@/core/marmot/gallery-selection";

const camera: LibraryPick = {
  type: "image",
  uri: "file:///private/camera%20image.jpg",
  fileName: "camera image.jpg",
  mimeType: "image/jpeg",
  width: 640,
  height: 480,
};
const video = {
  name: "clip.mp4",
  uri: "file:///cache/clip.mp4",
  mimeType: "video/mp4",
};
const photo = {
  name: "still.jpg",
  uri: "file:///cache/still.jpg",
  mimeType: "image/jpeg",
};

test("spoilers stay with the selected image across picker changes and copies", () => {
  const items: GalleryPick[] = [
    { type: "grant", uri: "content://video", spoiler: true },
    { ...camera, spoiler: true },
    { type: "grant", uri: "content://still", spoiler: true },
    { type: "grant", uri: "content://visible" },
  ];
  const selected = updateGallerySelection(items, {
    granted: ["content://video", "content://still", "content://visible"],
  });
  expect(
    galleryUploads(selected, [video, photo, photo]).map(
      (file) => file.presentation,
    ),
  ).toEqual([undefined, "spoiler", "spoiler", undefined]);
});

test("bulk and single spoiler changes affect only selected images, and revoked grants forget the choice", () => {
  const picks: GalleryPick[] = [
    { type: "grant", uri: "content://still", mediaType: "image" },
    { type: "grant", uri: "content://movie", mediaType: "video" },
    camera,
  ];
  const hidden = toggleGallerySpoilers(picks);
  expect(hidden.map((item) => !!item.spoiler)).toEqual([true, false, true]);
  expect(toggleGallerySpoilers(hidden).map((item) => !!item.spoiler)).toEqual([
    false,
    false,
    false,
  ]);
  const other = toggleGallerySpoilers(hidden, camera.uri);
  expect(
    galleryUploads(other, [photo, video]).map((file) => file.presentation),
  ).toEqual(["spoiler", undefined, undefined]);
  const revoked = updateGallerySelection(other, { granted: [] });
  const restored = updateGallerySelection(revoked, {
    granted: ["content://still"],
  });
  expect(restored.some((item) => item.spoiler)).toBe(false);
});

test("gallery and camera selections stay in tap order and revoked images are not sent", () => {
  const first = updateGallerySelection([], {
    granted: ["content://one", "content://two"],
  });
  const mixed = updateGallerySelection(first, { picked: [camera, camera] });
  expect(mixed.map((item) => item.uri)).toEqual([
    "content://one",
    "content://two",
    camera.uri,
  ]);
  const final = updateGallerySelection(mixed, {
    granted: ["content://two", "content://three"],
  });
  expect(final.map((item) => item.uri)).toEqual([
    "content://two",
    camera.uri,
    "content://three",
  ]);
  expect(galleryUploads(final, [video, photo])).toEqual([
    { name: "clip.mp4", path: "/cache/clip.mp4", type: "video/mp4" },
    {
      name: "camera image.jpg",
      path: "/private/camera image.jpg",
      type: "image/jpeg",
      dimensions: "640x480",
    },
    { name: "still.jpg", path: "/cache/still.jpg", type: "image/jpeg" },
  ]);
  expect(updateGallerySelection(mixed, { granted: [] })).toEqual([camera]);
});

test("gallery submission refuses incomplete copies and preserves the selected original dimensions", () => {
  const items: GalleryPick[] = [
    camera,
    { type: "grant", uri: "content://grant" },
  ];
  expect(() => galleryUploads(items, [])).toThrow("InvalidMediaPath");
  expect(() => galleryUploads(items, [photo, video])).toThrow(
    "InvalidMediaPath",
  );
  expect(() => galleryUploads([], [])).toThrow("InvalidMediaPath");
  expect(galleryUploads([camera], [])[0]?.dimensions).toBe("640x480");
});
