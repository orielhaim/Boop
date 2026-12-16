import { marmotErrorCode } from "./errors";
import type { MarmotUpload } from "./native";
import type { StagedOutgoingFile } from "./outgoing-types";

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
