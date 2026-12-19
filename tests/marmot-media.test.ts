import { expect, test } from "bun:test";
import { submitRecording, voiceClipName } from "@/core/marmot/recording";

const cache = "file:///data/user/0/boop/cache/";
const clip = voiceClipName("24ce8e2b-40c6-461c-b688-212005887566") + ".m4a";

test("voice takes keep their source through encrypted staging and bound their waveform", async () => {
  const copy = Promise.withResolvers<void>();
  const removed: string[] = [];
  const sent = submitRecording(
    {
      audio: cache + "Audio/" + clip,
      duration: 1300,
      waveform: Array.from({ length: 96 }, (_, i) => i / 48),
    },
    cache,
    async (file) => {
      expect(file.type).toBe("audio/mp4");
      expect(file.presentation).toBe("voice");
      expect(file.waveform?.split(",")).toHaveLength(48);
      expect(file.waveform?.split(",").at(-1)).toBe("31");
      await copy.promise;
    },
    (path) => removed.push(path),
  );
  expect(removed).toEqual([]);
  copy.resolve();
  await sent;
  expect(removed).toEqual(["/data/user/0/boop/cache/Audio/" + clip]);
});

test("trimmed WAV, joined AAC and camera takes are retired even when staging is cancelled", async () => {
  const removed: string[] = [];
  for (const take of [
    { audio: cache + "Audio/voice-trimmed-1234-123.wav" },
    { audio: cache + "Audio/voice-1234-123.m4a" },
    { video: cache + "VisionCamera_123456.mp4", videoNote: true },
  ]) {
    await expect(
      submitRecording(
        take,
        cache,
        async (file) => {
          if (take.audio?.endsWith(".wav"))
            expect(file).toMatchObject({
              type: "audio/wav",
              name: "voice.wav",
            });
          throw new Error("cancelled");
        },
        (path) => removed.push(path),
      ),
    ).rejects.toThrow("cancelled");
  }
  expect(removed).toHaveLength(3);
});

test("picker paths, unrelated files, siblings and traversal are never treated as temporary recordings", async () => {
  const removed: string[] = [];
  for (const take of [
    { audio: cache + "Audio/other.m4a" },
    { audio: cache + "Audio/../Audio/" + clip },
    { audio: cache + "Audio/%2e%2e/Audio/" + clip },
    { audio: cache + "../cache-other/Audio/" + clip },
    { audio: "file:///storage/emulated/0/Audio/" + clip },
    { video: cache + "VisionCamera_123456.mp4" },
    { video: cache + "other.mp4", videoNote: true },
  ]) {
    await submitRecording(
      take,
      cache,
      async () => {},
      (path) => removed.push(path),
    );
  }
  expect(removed).toEqual([]);
});
import {
  localAttachmentUpload,
  mediaUploadArguments,
  sendOnAttachmentServers,
  uploadWithStartupDeadline,
} from "../src/core/marmot/media-send";

test("camera metadata is normalized before the encrypted file-send bridge", () => {
  const capture = localAttachmentUpload(
    "file:/data/user/0/app.boop/cache/camera%20shot.jpg",
    "",
    "image/*",
    "image",
  );
  expect(capture).toEqual({
    path: "/data/user/0/app.boop/cache/camera shot.jpg",
    name: "image.jpg",
    type: "image/jpeg",
  });
  expect(
    localAttachmentUpload(
      "file:///cache/video.mp4",
      "clip.mp4",
      "Video/MP4",
      "video",
    ),
  ).toEqual({ path: "/cache/video.mp4", name: "clip.mp4", type: "video/mp4" });
});

test("a staged album keeps the requested slot order, keys and string metadata across the bridge", () => {
  const a = "a".repeat(64);
  const b = "b".repeat(64);
  const files = mediaUploadArguments(
    [
      {
        file: {
          name: "track.mp3",
          type: "audio/mpeg",
          dimensions: undefined,
          duration: "120",
        },
        key: a,
        size: 123,
      },
      {
        file: {
          name: "voice.m4a",
          type: "audio/mp4",
          presentation: "voice",
          waveform: "0,15,31",
        },
        key: b,
        size: 456,
      },
    ],
    (index) => "/staging/" + index + ".stage",
  );
  expect(files).toStrictEqual([
    {
      path: "/staging/0.stage",
      name: "track.mp3",
      type: "audio/mpeg",
      duration: "120",
      keyHex: a,
      size: "123",
    },
    {
      path: "/staging/1.stage",
      name: "voice.m4a",
      type: "audio/mp4",
      presentation: "voice",
      waveform: "0,15,31",
      keyHex: b,
      size: "456",
    },
  ]);
});

test("attachment upload skips incompatibility, falls back for pre-admission failures, and stops on uncertain admission", async () => {
  const checked: string[] = [];
  const attempts: string[] = [];
  const ambiguous = { code: "Runtime" };
  const options = {
    origins: ["unavailable", "too-small", "transient", "next", "later"],
    isEnabled: (origin: string) => origin !== "unavailable",
    signal: new AbortController().signal,
    check: async (origin: string) => {
      checked.push(origin);
      if (origin === "too-small") throw new Error("Size limit");
    },
    send: async (origin: string) => {
      attempts.push(origin);
      if (origin === "transient") throw { code: "UploadEndpointFailed" };
      if (origin === "next") throw ambiguous;
      return "accepted";
    },
  };
  await expect(sendOnAttachmentServers(options)).rejects.toBe(ambiguous);
  expect(checked).toEqual(["too-small", "transient", "next"]);
  expect(attempts).toEqual(["transient", "next"]);
});

test("a stalled video at the digest boundary cancels before failover and repeated ticks do not reset the deadline", async () => {
  const signal = new AbortController().signal;
  const order: string[] = [];
  const result = await sendOnAttachmentServers({
    origins: ["stalled", "second"],
    signal,
    isEnabled: () => true,
    check: async () => {},
    send: (origin) =>
      uploadWithStartupDeadline({
        signal,
        idleMs: 25,
        progress: (fraction) => order.push(String(fraction)),
        unadmitted: async () => {
          order.push("absent");
          return true;
        },
        submit: async (attempt, progress) => {
          order.push(origin);
          if (origin === "second") return "accepted";
          progress(0.67);
          const ticks = setInterval(() => progress(0.67), 4);
          try {
            await new Promise<void>((resolve) =>
              attempt.addEventListener("abort", () => resolve()),
            );
            order.push("settled");
            throw { code: "MediaCancelled" };
          } finally {
            clearInterval(ticks);
          }
        },
      }),
  });
  expect(result).toBe("accepted");
  expect(order).toEqual(["stalled", "0.67", "settled", "absent", "second"]);
});

test("a video request that never reports even its first byte can fail over safely", async () => {
  await expect(
    uploadWithStartupDeadline({
      signal: new AbortController().signal,
      idleMs: 10,
      progress: () => {},
      unadmitted: async () => true,
      submit: (signal) =>
        new Promise<never>((_, reject) => {
          signal.addEventListener("abort", () => reject(signal.reason));
        }),
    }),
  ).rejects.toThrow("UploadEndpointFailed");
});

test("a cancellation racing admission never resubmits or advances the upload origin", async () => {
  const signal = new AbortController().signal;
  const mediaCancelled = { code: "MediaCancelled" };
  await expect(
    uploadWithStartupDeadline({
      signal,
      idleMs: 8,
      progress: () => {},
      unadmitted: async () => false,
      submit: async (attempt, progress) => {
        progress(0.67);
        await new Promise<void>((resolve) =>
          attempt.addEventListener("abort", () => resolve()),
        );
        throw mediaCancelled;
      },
    }),
  ).rejects.toBe(mediaCancelled);
});
