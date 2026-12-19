import { marmotErrorCode } from "./errors";
import type { MarmotUpload } from "./native";
import type { StagedOutgoingFile } from "./outgoing-types";

// MDK 0.23 starts its HTTP body idle clock only when the first chunk is
// consumed. A stalled connection between the digest pass and that chunk
// can otherwise occupy the conversation's queue for the full request timeout.
// Its counter is a per-file high water mark, not aggregate progress for albums.
export async function uploadWithStartupDeadline<T>({
  signal,
  progress,
  submit,
  unadmitted,
  idleMs = 30_000,
}: {
  signal: AbortSignal;
  progress: (fraction: number) => void;
  submit(signal: AbortSignal, progress: (fraction: number) => void): Promise<T>;
  unadmitted(): Promise<boolean>;
  idleMs?: number;
}) {
  signal.throwIfAborted();
  const attempt = new AbortController();
  const cancel = () => attempt.abort();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let timedOut = false;
  let last = -1;
  const armDeadline = () => {
    clearTimeout(timer);
    timer = setTimeout(() => {
      timedOut = true;
      cancel();
    }, idleMs);
  };
  signal.addEventListener("abort", cancel, { once: true });
  try {
    armDeadline();
    return await submit(attempt.signal, (fraction) => {
      if (
        attempt.signal.aborted ||
        !Number.isFinite(fraction) ||
        fraction <= last
      )
        return;
      last = fraction;
      progress(fraction);
      if (fraction < 0.99) armDeadline();
      else clearTimeout(timer);
    });
  } catch (reason) {
    // Always await the native operation. Cancellation can race admission.
    // Only a verified absence permits another server attempt with this token.
    if (timedOut && !signal.aborted && (await unadmitted()))
      throw Object.assign(new Error("UploadEndpointFailed"), {
        code: "UploadEndpointFailed",
      });
    throw reason;
  } finally {
    clearTimeout(timer);
    signal.removeEventListener("abort", cancel);
  }
}

export function localAttachmentUpload(
  uri: string,
  name: string | undefined,
  mime: string | undefined,
  kind: "image" | "video" | "file",
): MarmotUpload {
  const path = uri.startsWith("/")
    ? uri
    : decodeURIComponent(uri.match(/^file:(?:\/\/)?(\/[^/].*)$/u)?.[1] ?? "");
  if (!path || path.includes("\0")) throw new Error("InvalidMediaPath");
  const suggestedName = name ?? "";
  const fallbackName =
    kind === "image" ? "image.jpg" : kind === "video" ? "video.mp4" : "file";
  const validName =
    suggestedName.trim() &&
    !suggestedName.includes("\0") &&
    new TextEncoder().encode(suggestedName).length <= 255;
  const type = mime?.split(";", 1)[0]?.trim().toLowerCase() ?? "";
  const validMime =
    /^[\w!#$%&'+.^`|~-]+\/[\w!#$%&'+.^`|~-]+$/u.test(type) &&
    (kind === "file" || type.startsWith(`${kind}/`));
  return {
    path,
    name: validName ? suggestedName : fallbackName,
    type: validMime
      ? type
      : kind === "image"
        ? "image/jpeg"
        : kind === "video"
          ? "video/mp4"
          : "application/octet-stream",
  };
}

// Expo's native string maps cannot represent undefined values.
export function mediaUploadArguments(
  files: readonly StagedOutgoingFile[],
  pathFor: (index: number) => string,
) {
  return files.map(({ file, key, size }, index) => {
    const fields: Record<string, string> = {};
    for (const [name, value] of Object.entries(file)) {
      if (value !== undefined) fields[name] = value;
    }
    fields.path = pathFor(index);
    fields.keyHex = key;
    fields.size = String(size);
    return fields;
  });
}

export async function sendOnAttachmentServers<Result>({
  origins,
  isEnabled,
  signal,
  check,
  send,
}: {
  origins: readonly string[];
  isEnabled: (origin: string) => boolean;
  signal: AbortSignal;
  check: (origin: string) => Promise<unknown>;
  send: (origin: string) => Promise<Result>;
}) {
  let last: unknown = new Error("MediaNotConfigured");
  for (const origin of origins) {
    signal.throwIfAborted();
    if (!isEnabled(origin)) continue;
    try {
      await check(origin);
    } catch (reason) {
      last = reason;
      continue;
    }
    signal.throwIfAborted();
    if (!isEnabled(origin)) continue;
    try {
      return await send(origin);
    } catch (reason) {
      if (marmotErrorCode(reason) !== "UploadEndpointFailed") throw reason;
      last = reason;
    }
  }
  throw last;
}
