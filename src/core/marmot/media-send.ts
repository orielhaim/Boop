import type { MediaSdk } from "../media";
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

type AttachmentRouting = Pick<
  MediaSdk,
  "snapshot" | "configured" | "subscribe"
>;

/** One MDK operation owns every retry and mirror. A policy change can revoke
 * it, but must never start a second upload before admission is reconciled. */
export async function sendWithAttachmentPolicy(
  sdk: AttachmentRouting,
  signal: AbortSignal,
  submit: (
    servers: string[],
    mirror: boolean,
    signal: AbortSignal,
  ) => Promise<string>,
) {
  signal.throwIfAborted();
  const selected = () =>
    sdk.configured("attachment").map(({ origin }) => origin);
  const servers = selected();
  if (!servers.length) throw new Error("MediaNotConfigured");
  const mirror = sdk.snapshot().mirror;
  const operation = new AbortController();
  const revoke = () => operation.abort();
  signal.addEventListener("abort", revoke, { once: true });
  const release = sdk.subscribe(() => {
    const current = selected();
    if (
      mirror !== sdk.snapshot().mirror ||
      current.length !== servers.length ||
      current.some((origin, i) => origin !== servers[i])
    )
      revoke();
  });
  try {
    operation.signal.throwIfAborted();
    // An admission may win a cancellation race. Always return its receipt.
    return await submit(servers, mirror, operation.signal);
  } finally {
    release();
    signal.removeEventListener("abort", revoke);
  }
}
