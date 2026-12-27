import { expect, test } from "bun:test";
import { SocialBridgeError } from "@/core/social/errors";
import {
  automaticSocialMedia,
  pickedMediaType,
  uploadToSocialServers,
} from "@/core/social/media";

test("picker MIME hints recover common images and movies but never recast an unknown document", () => {
  const uri = "file:///cache/ImagePicker/photo.webp";
  expect(pickedMediaType({ uri, type: "image", mimeType: null })).toBe(
    "image/webp",
  );
  expect(
    pickedMediaType({
      uri,
      type: "video",
      fileName: "clip.MOV",
      mimeType: "application/octet-stream",
    }),
  ).toBe("video/quicktime");
  expect(pickedMediaType({ uri, mimeType: "IMAGE/JPEG; name=still" })).toBe(
    "image/jpeg",
  );
  expect(
    pickedMediaType({ uri: "file:///cache/unknown", fileName: "doc.pdf" }),
  ).toBeUndefined();
  expect(pickedMediaType({ uri, type: "video" })).toBeUndefined();
});

test("public galleries start normal media on visibility, withholding spoilers and files", () => {
  for (const type of ["image/jpeg", "video/mp4", "audio/ogg"])
    expect(automaticSocialMedia({ mime_type: type, sha256: null })).toBe(true);
  expect(
    automaticSocialMedia({
      mime_type: "image/jpeg",
      sha256: null,
      spoiler: true,
    }),
  ).toBe(false);
  expect(
    automaticSocialMedia({
      mime_type: "application/pdf",
      sha256: "a".repeat(64),
    }),
  ).toBe(false);
  expect(automaticSocialMedia({ mime_type: null, sha256: null })).toBe(false);
});

test("a public upload can move past definite rejection but never duplicates an uncertain send", async () => {
  const attempts: string[] = [];
  const controller = new AbortController();
  const servers = ["disabled", "first", "first", "last"];
  const enabled = (server: string) => server !== "disabled";
  const result = await uploadToSocialServers(
    servers,
    enabled,
    controller.signal,
    async (server) => {
      attempts.push(server);
      if (server === "first")
        throw new SocialBridgeError("SocialMediaUploadRejected");
      return "accepted";
    },
  );
  expect(result).toBe("accepted");
  expect(attempts).toEqual(["first", "last"]);
  for (const code of [
    "SocialMediaUploadUncertain",
    "SocialDeadline",
    "SocialMediaIntegrity",
    "SocialSessionClosed",
  ] as const) {
    attempts.length = 0;
    await expect(
      uploadToSocialServers(
        servers,
        enabled,
        controller.signal,
        async (server) => {
          attempts.push(server);
          throw new SocialBridgeError(code);
        },
      ),
    ).rejects.toThrow(code);
    expect(attempts).toEqual(["first"]);
  }
  attempts.length = 0;
  await expect(
    uploadToSocialServers(
      servers,
      enabled,
      controller.signal,
      async (server) => {
        attempts.push(server);
        controller.abort();
        throw new SocialBridgeError("SocialMediaTransfer");
      },
    ),
  ).rejects.toThrow();
  expect(attempts).toEqual(["first"]);
});
