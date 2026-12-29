import { z } from "zod";

// One presentation mapping for both platforms. MDK has already classified
// the verified bytes and assigned the only name suitable for export.
const mediaTypes = {
  jpeg: "image/jpeg",
  png: "image/png",
  gif: "image/gif",
  webp: "image/webp",
  heic: "image/heic",
  avif: "image/avif",
  mp4: "video/mp4",
  m4a: "audio/mp4",
  mp3: "audio/mpeg",
  ogg: "audio/ogg",
  wave: "audio/wav",
  pdf: "application/pdf",
  plain_text: "text/plain",
  zip: "application/zip",
  apk: "application/vnd.android.package-archive",
  executable: "application/octet-stream",
  unknown: "application/octet-stream",
};
const verification = z.object({
  kind: z.enum(Object.keys(mediaTypes) as (keyof typeof mediaTypes)[]),
  declaredMediaType: z.string(),
  declaredMatch: z.enum(["matches", "differs", "unrecognized"]),
  openClass: z.enum(["media", "document", "archive", "runs_code"]),
  fileName: z.string().min(1),
});
export type AttachmentVerification = z.infer<typeof verification>;
function metadata<T extends { verification: AttachmentVerification }>(
  record: T,
) {
  return {
    ...record,
    name: record.verification.fileName,
    type: mediaTypes[record.verification.kind],
  };
}
export const handoff = z
  .object({ lease: z.string(), path: z.string(), verification })
  .transform(metadata);
export const retainedAttachment = z
  .object({ bytes: z.number().int().nonnegative(), verification })
  .transform(metadata);
export type RetainedAttachment = z.infer<typeof retainedAttachment>;
export function requiresFileWarning(file: {
  verification?: AttachmentVerification;
}) {
  const check = file.verification;
  return (
    check !== undefined &&
    (check.openClass === "runs_code" || check.declaredMatch !== "matches")
  );
}

/** Only pass matching, verified media to an inline decoder. Other kinds
 * are still available through a deliberate, reviewed file open. */
export function isVerifiedMedia(
  file: Pick<RetainedAttachment, "type" | "verification">,
  kind: "image" | "audio" | "video",
) {
  return (
    file.verification.openClass === "media" &&
    !requiresFileWarning(file) &&
    file.type.startsWith(kind + "/")
  );
}
