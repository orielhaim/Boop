import { randomUUID } from "expo-crypto";
import { File, Paths } from "expo-file-system";
import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex, utf8ToBytes } from "@noble/hashes/utils.js";
import { marmot } from "@/core/marmot/native";
import { localMediaUri } from "@/core/media/open-local-attachment";
import type { PreviewGate } from "@/core/media/file-registry";
import { initializeLocal } from "@/services/local";
import type { AppLock } from "@/core/security/app-lock";
import { prepareVideoImportDirectory } from "./import-cache";
import { videoFile } from "./types";
import type { SubtitleInput } from "./subtitles/tracks";
import { relatedSubtitle } from "./subtitles/tracks";
import { readSelectedSubtitles } from "./subtitle-files";

let importing = false;

function isScopedVideoUri(uri: string) {
  if (uri.length > 4096) return false;
  if (uri.startsWith("content://")) {
    return (
      /^content:\/\/[a-z0-9_.-]+\/.+/iu.test(uri) &&
      !/^content:\/\/com\.orielhaim\.boop(?:[./]|$)/iu.test(uri)
    );
  }
  const cache = Paths.cache.uri.replace(/\/$/u, "") + "/";
  if (!uri.startsWith(cache)) return false;
  try {
    return uri
      .slice(cache.length)
      .split("/")
      .every((part) => {
        const segment = decodeURIComponent(part);
        return (
          segment !== "." && segment !== ".." && !/[/\\\x00]/u.test(segment)
        );
      });
  } catch {
    return false;
  }
}

function waitForActive(lock: AppLock) {
  const state = lock.getState();
  if (state.active || state.locked) return Promise.resolve(!state.locked);
  return new Promise<boolean>((resolve) => {
    function finish(allowed: boolean) {
      unsubscribe();
      clearTimeout(timeout);
      resolve(allowed);
    }
    const timeout = setTimeout(() => finish(false), 1_500);
    const unsubscribe = lock.subscribe((state) => {
      if (state.active || state.locked) finish(!state.locked);
    });
  });
}

async function localVideoId(file: File, size: number, name: string) {
  const sampleSize = Math.min(size, 64 * 1024);
  const basename = name.split(/[\\/]/u).at(-1)?.normalize("NFC") ?? "Video";
  const digest = sha256
    .create()
    .update(utf8ToBytes(JSON.stringify(["local-video-v2", size, basename])));
  const handle = file.open();
  try {
    for (const offset of new Set([
      0,
      Math.floor((size - sampleSize) / 2),
      size - sampleSize,
    ])) {
      handle.offset = offset;
      digest.update(await handle.readBytes(sampleSize));
    }
    return "local-video-v2:" + bytesToHex(digest.digest());
  } finally {
    handle.close();
  }
}

export async function openDownloadedVideo(
  id: string,
  { allowProgressive = false, replace = false } = {},
) {
  const local = await initializeLocal();
  if (local.status !== "ready" || !local.isCurrent()) return false;
  const source = local.downloads.get(id);
  if (
    !source ||
    (source.state !== "completed" &&
      !(allowProgressive && local.downloads.canStream(source))) ||
    source.intent ||
    !videoFile(source.name, source.type)
  )
    return false;
  const provider =
    source.kind === "provider"
      ? local.plugins.providerFor(source)?.capabilities.downloads
      : undefined;
  const progressive = source.state !== "completed";
  return local.video.open(
    { kind: "attachment", source, title: source.name },
    source.kind === "provider" && provider
      ? {
          progressive,
          replace,
          download: progressive,
          relatedSubtitles: async (signal) => {
            const related = provider.relatedTo?.(source);
            if (!related) return [];
            const session = new AbortController();
            const abort = () => session.abort();
            if (signal.aborted) abort();
            signal.addEventListener("abort", abort, { once: true });
            const readersDone = Promise.withResolvers<void>();
            const releases: (() => void)[] = [];
            const selected: { name: string; uri: string; size?: number }[] = [];
            try {
              for (const sibling of local.downloads.snapshot()) {
                if (selected.length >= 12 || session.signal.aborted) break;
                if (
                  sibling.state !== "completed" ||
                  sibling.id === id ||
                  !relatedSubtitle(source.name, sibling.name)
                )
                  continue;
                if (
                  sibling.kind !== "provider" ||
                  source.provider !== sibling.provider ||
                  sibling.version !== source.version ||
                  !related(sibling)
                )
                  continue;
                const release = local.downloads.holdForPlayback(sibling, () => {
                  abort();
                  return readersDone.promise;
                });
                if (!release) continue;
                releases.push(release);
                await local.downloads.open(sibling.id, async (file) => {
                  if (
                    !(await local.files.mayPreview(
                      {
                        name: sibling.declaredName ?? file.name,
                        type: sibling.inferredType ? "" : file.type,
                        path: file.path,
                      },
                      session.signal,
                    ))
                  )
                    return;
                  selected.push({
                    name: file.name,
                    uri: localMediaUri(file.path),
                    size: sibling.total ?? undefined,
                  });
                });
              }
              return await readSelectedSubtitles(selected, {
                relatedTo: source.name,
                signal: session.signal,
              });
            } finally {
              signal.removeEventListener("abort", abort);
              for (const release of releases) release();
              readersDone.resolve();
            }
          },
        }
      : undefined,
  );
}

export async function openLocalVideo(
  uri: string,
  name?: string,
  mimeType?: string,
  {
    relatedSubtitles,
    signal,
    openInBoop,
    review,
  }: {
    relatedSubtitles?: (signal: AbortSignal) => Promise<SubtitleInput[]>;
    signal?: AbortSignal;
    openInBoop?: true;
    review?: PreviewGate;
  } = {},
) {
  const local = await initializeLocal();
  if (
    local.status !== "ready" ||
    !local.isCurrent() ||
    importing ||
    !isScopedVideoUri(uri) ||
    !(await waitForActive(local.lock)) ||
    signal?.aborted ||
    importing
  )
    return false;
  const imported = new File(uri);
  const title = imported.name || name || "Video";
  const type = imported.type || mimeType || "application/octet-stream";
  if (!videoFile(title, type) && !videoFile(name ?? title, mimeType ?? type))
    return false;
  const size = imported.size;
  if (!size || size > 1024 ** 3) return false;
  // Keep the import in the private cache for the lifetime of its native decoder.
  const directory = prepareVideoImportDirectory();
  if (size > Paths.availableDiskSpace) return false;
  directory.create({ intermediates: true, idempotent: true });
  const extension =
    /\.[a-z0-9]{1,12}$/iu.exec(name ?? title)?.[0].toLowerCase() ?? "";
  const file = new File(directory, randomUUID() + extension);
  const dispose = () => {
    if (file.exists) file.delete();
  };
  let transferred = false;
  importing = true;
  try {
    await imported.copy(file);
    if (
      signal?.aborted ||
      !local.isCurrent() ||
      local.lock.getState().locked ||
      file.size !== size
    )
      return false;
    const path = decodeURIComponent(file.uri.slice("file://".length));
    const approve = review ?? local.files.mayPreview;
    if (
      !(await approve(
        { path, name: name ?? title, type: mimeType ?? type },
        signal ?? new AbortController().signal,
      ))
    )
      return null;
    if (signal?.aborted || !local.isCurrent() || local.lock.getState().locked)
      return false;
    const info = await marmot
      .inspectMediaFile(path, false, false)
      .catch(() => undefined);
    if (
      signal?.aborted ||
      !info?.dimensions ||
      !local.isCurrent() ||
      local.lock.getState().locked
    )
      return false;
    const id = await localVideoId(file, size, name ?? title);
    if (
      signal?.aborted ||
      !local.isCurrent() ||
      !local.lock.getState().active ||
      local.lock.getState().locked
    )
      return false;
    const opened = await local.video.open(
      {
        kind: "local",
        id,
        file: {
          path,
          name: name ?? title,
          type: type.startsWith("video/") ? type : "video/*",
        },
        title: name ?? title,
        dimensions: info.dimensions,
        duration: info.duration ?? undefined,
      },
      { dispose, relatedSubtitles, openInBoop },
    );
    transferred = opened;
    return opened;
  } finally {
    importing = false;
    if (!transferred) dispose();
  }
}
