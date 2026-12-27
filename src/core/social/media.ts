import { suggestedMediaType } from "../media/file-type";
import { SocialBridgeError } from "./errors";
import type { SocialAttachment } from "./wire";

export const attachmentLimit = 8;
export const publicUploadLimit = 256 * 1024 * 1024;

// Android providers can give us a generic MIME, or none at all. Hints only
// select the renderer and upload metadata. File checks still see the bytes.
export function pickedMediaType(asset: {
  type?: string | null;
  mimeType?: string | null;
  fileName?: string | null;
  uri: string;
}) {
  const kind =
    asset.type === "image" || asset.type === "video" ? asset.type : undefined;
  for (const candidate of [
    asset.mimeType?.split(";", 1)[0]?.trim().toLowerCase(),
    suggestedMediaType(asset.fileName?.split(".").at(-1) ?? ""),
    suggestedMediaType(asset.uri.split(".").at(-1) ?? ""),
  ]) {
    if (
      candidate &&
      /^(image|video)\/[a-z0-9.+_-]+$/u.test(candidate) &&
      (!kind || candidate.startsWith(kind + "/"))
    )
      return candidate;
  }
}

export function automaticSocialMedia(
  attachment: Pick<SocialAttachment, "mime_type" | "sha256" | "spoiler">,
) {
  return (
    !attachment.spoiler &&
    (attachment.mime_type == null
      ? Boolean(attachment.sha256)
      : /^(image|audio|video)\//u.test(attachment.mime_type))
  );
}

// Never resubmit an uncertain upload to another server. The server list
// shown at confirmation is the upper bound on where the file may go.
export async function uploadToSocialServers<T>(
  origins: readonly string[],
  enabled: (origin: string) => boolean,
  signal: AbortSignal,
  upload: (origin: string) => Promise<T>,
) {
  let failure = new SocialBridgeError("SocialInvalidConfiguration");
  for (const origin of new Set(origins)) {
    signal.throwIfAborted();
    if (!enabled(origin)) continue;
    try {
      return await upload(origin);
    } catch (error) {
      if (
        !(error instanceof SocialBridgeError) ||
        !["SocialMediaUploadRejected", "SocialMediaTransfer"].includes(
          error.code,
        )
      )
        throw error;
      failure = error;
    }
  }
  throw failure;
}
