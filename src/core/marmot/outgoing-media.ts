import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex } from "@noble/hashes/utils.js";
import { getRandomBytesAsync } from "expo-crypto";
import { Directory, File, Paths } from "expo-file-system";
import { Image } from "expo-image";
import type { MediaSdk } from "../media";
import { localMediaUri } from "../media/open-local-attachment";
import {
  mediaUploadArguments,
  sendOnAttachmentServers,
  uploadWithStartupDeadline,
} from "./media-send";
import { marmot, type MarmotUpload, type MarmotOutbox } from "./native";
import { videoFile } from "../video/types";
import type { StagedOutgoingFile } from "./outgoing-types";
import { messagingMetric } from "../messaging/diagnostics";

const uuidPattern =
  /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/iu;

function checkOperation(signal: AbortSignal, allowed: () => boolean) {
  signal.throwIfAborted();
  if (!allowed()) throw new Error("MediaUnavailable");
}

function accountScope(account: string) {
  if (!account.trim() || account.includes("\0"))
    throw new Error("InvalidAccount");
  return bytesToHex(sha256(new TextEncoder().encode(account)));
}

/** The account-scoped durable directory, also used when deleting account data. */
export function outgoingMediaDirectory(account: string) {
  return new Directory(
    new Directory(Paths.document, "outgoing-media"),
    accountScope(account),
  );
}

function operationDirectory(account: string, token: string) {
  if (!uuidPattern.test(token)) throw new Error("InvalidUploadToken");
  return new Directory(outgoingMediaDirectory(account), token.toLowerCase());
}

function stagedPath(account: string, token: string, index: number) {
  if (!Number.isSafeInteger(index) || index < 0)
    throw new Error("InvalidMediaIndex");
  // The UUID token gives each send an isolated directory. Indexed file names
  // preserve the caller's order, which is significant for multi-file sends.
  const target = new File(operationDirectory(account, token), `${index}.stage`);
  return decodeURIComponent(target.uri.slice("file://".length));
}

function sourcePath(path: string) {
  const source = new File(localMediaUri(path));
  const size = source.size;
  if (!Number.isSafeInteger(size) || size <= 0)
    throw new Error("InvalidMediaPath");
  return {
    path: decodeURIComponent(source.uri.slice("file://".length)),
    size,
  };
}

async function prepareOutgoingFile(
  file: MarmotUpload,
  signal: AbortSignal,
  allowed: () => boolean,
) {
  checkOperation(signal, allowed);
  const video = videoFile(file.name, file.type);
  const audio = file.type.startsWith("audio/");
  const imageFile = file.type.startsWith("image/");
  if (!video && !audio && !imageFile) return file;

  let poster: File | undefined;
  let prepared = file;
  try {
    if (video || (audio && !file.duration) || (imageFile && !file.dimensions)) {
      const info = await marmot.inspectMediaFile(
        file.path,
        imageFile,
        video && !file.thumbhash,
      );
      checkOperation(signal, allowed);
      if (info.path) poster = new File(localMediaUri(info.path));
      prepared = {
        ...file,
        dimensions: file.dimensions ?? info.dimensions ?? undefined,
        duration:
          file.duration ??
          (info.duration == null ? undefined : String(info.duration)),
      };
    }
    if (file.thumbhash || (!imageFile && !poster)) return prepared;
    const image = await Image.loadAsync(
      poster?.uri ?? localMediaUri(file.path),
      { maxWidth: 144, maxHeight: 144 },
    );
    try {
      checkOperation(signal, allowed);
      return {
        ...prepared,
        thumbhash: await Image.generateThumbhashAsync(image),
      };
    } finally {
      image.release();
    }
  } catch {
    checkOperation(signal, allowed);
    return prepared;
  } finally {
    try {
      poster?.delete();
    } catch {
      // Cache posters are temporary and the OS can reclaim them.
    }
  }
}

export async function stageOutgoingMedia({
  outbox,
  files,
  token,
  signal,
  allowed,
  prepared,
}: {
  outbox: MarmotOutbox;
  files: readonly MarmotUpload[];
  token: string;
  signal: AbortSignal;
  allowed: () => boolean;
  prepared: (index: number, file: MarmotUpload) => void;
}): Promise<StagedOutgoingFile[]> {
  checkOperation(signal, allowed);
  if (!files.length || files.length > 64) throw new Error("InvalidMediaPath");
  const sources = files.map((file) => ({
    file,
    source: sourcePath(file.path),
  }));
  const batchBytes = sources.reduce(
    (sum, { source }) => sum + source.size + 16,
    0,
  );
  if (batchBytes > 900 * 1024 * 1024) throw new Error("InvalidMediaPath");
  const directory = operationDirectory(outbox.account, token);
  if (directory.exists) directory.delete();
  directory.create({ idempotent: true, intermediates: true });

  try {
    const staged: StagedOutgoingFile[] = [];
    for (const [index, { file: input, source }] of sources.entries()) {
      checkOperation(signal, allowed);
      const file = await prepareOutgoingFile(input, signal, allowed);
      checkOperation(signal, allowed);
      prepared(index, file);
      const keyBytes = await getRandomBytesAsync(32);
      const key = bytesToHex(keyBytes);
      keyBytes.fill(0);
      checkOperation(signal, allowed);
      const size = await outbox.stageOutgoingFile(
        source.path,
        stagedPath(outbox.account, token, index),
        key,
        signal,
      );
      checkOperation(signal, allowed);
      if (!Number.isSafeInteger(size) || size <= 0 || size !== source.size)
        throw new Error("OutgoingMediaSizeMismatch");
      staged.push({
        file: {
          name: file.name,
          type: file.type,
          ...(file.dimensions !== undefined && { dimensions: file.dimensions }),
          ...(file.thumbhash !== undefined && { thumbhash: file.thumbhash }),
          ...(file.duration !== undefined && { duration: file.duration }),
          ...(file.waveform !== undefined && { waveform: file.waveform }),
          ...(file.presentation !== undefined && {
            presentation: file.presentation,
          }),
        },
        size,
        key,
      });
    }
    return staged;
  } catch (error) {
    if (directory.exists) directory.delete();
    throw error;
  }
}

export async function processOutgoingMedia({
  sdk,
  outbox,
  group,
  files,
  id,
  caption,
  reply,
  token,
  signal,
  allowed,
  progress,
}: {
  sdk: MediaSdk;
  outbox: MarmotOutbox;
  group: string;
  files: readonly StagedOutgoingFile[];
  id: string;
  caption: string | null;
  reply: string | null;
  token: string;
  signal: AbortSignal;
  allowed: () => boolean;
  progress: (fraction: number) => void;
}) {
  checkOperation(signal, allowed);
  if (!files.length) throw new Error("InvalidMediaPath");
  const origins = () =>
    sdk.configured("attachment").map(({ origin }) => origin);
  const maxCiphertext = Math.max(...files.map(({ size }) => size + 16));
  const uploads = mediaUploadArguments(files, (index) =>
    stagedPath(outbox.account, id, index),
  );
  const accepted = await sendOnAttachmentServers({
    origins: origins(),
    isEnabled: (origin) => allowed() && origins().includes(origin),
    signal,
    check: (origin) => sdk.check(origin, "attachment", signal, maxCiphertext),
    send: (origin) => {
      const submit = (attempt: AbortSignal, report: typeof progress) =>
        outbox.sendQueuedMedia(
          group,
          uploads,
          caption,
          token,
          origin,
          reply,
          report,
          attempt,
        );
      return files.length === 1
        ? uploadWithStartupDeadline({
            signal,
            progress,
            submit,
            unadmitted: async () =>
              (await outbox.status({ group, token })).state === "absent",
          })
        : submit(signal, progress);
    },
  });
  if (accepted.blobs.length && !signal.aborted && allowed())
    void sdk
      .mirrorAttachments(accepted.blobs, signal, allowed)
      .catch(() => false)
      .then((ok) => {
        if (!ok && !signal.aborted && allowed())
          messagingMetric("attachment-mirror-failed", {
            count: accepted.blobs.length,
          });
      });
  return accepted.id;
}

export function removeOutgoingMedia(account: string, token: string) {
  const directory = operationDirectory(account, token);
  if (directory.exists) directory.delete();
}

export function sweepOutgoingMedia(
  account: string,
  retainedTokens: Set<string>,
) {
  const directory = outgoingMediaDirectory(account);
  if (!directory.exists) return;
  const retained = new Set(
    [...retainedTokens]
      .filter((token) => uuidPattern.test(token))
      .map((token) => token.toLowerCase()),
  );
  for (const entry of directory.list())
    if (entry instanceof Directory && !retained.has(entry.name)) entry.delete();
}
