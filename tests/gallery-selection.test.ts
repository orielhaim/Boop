import { expect, test } from "bun:test";
import {
  galleryUploads,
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
