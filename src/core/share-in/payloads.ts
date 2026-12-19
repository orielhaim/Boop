export const maxSharedItems = 64;
export const maxSharedTextLength = 20_000;
export const maxSharedBatchBytes = 900 * 1024 * 1024;

export type RawSharePayload = {
  value: string;
  shareType: string;
  mimeType?: string;
};

export type IncomingShareItem =
  | { id: string; kind: "text"; text: string; mimeType: "text/plain" }
  | { id: string; kind: "file"; name: string; mimeType: string; size?: number };

export function safeExternalContentUri(value: string) {
  if (value.length > 4096) return false;
  const authority = /^content:\/\/([^/?#]+)\/.+/iu
    .exec(value)?.[1]
    ?.toLowerCase();
  return Boolean(authority && !authority.startsWith("com.orielhaim.boop"));
}

export function validShareMime(value: string | undefined): value is string {
  return Boolean(
    value &&
    /^[a-z0-9!#$&^_.+-]+\/[a-z0-9!#$&^_.+*-]+$/iu.test(value) &&
    !value.includes(";"),
  );
}

export function sharedPayloadFingerprint(payloads: readonly RawSharePayload[]) {
  return JSON.stringify(
    payloads.map(({ value, shareType, mimeType }) => [
      value,
      shareType,
      mimeType ?? "",
    ]),
  );
}

export function parseSharedPayloads(
  payloads: readonly RawSharePayload[],
  idFor: (index: number) => string,
): IncomingShareItem[] {
  if (payloads.length > maxSharedItems)
    throw new Error(`Choose at most ${maxSharedItems} shared items`);
  return payloads.map((payload, index): IncomingShareItem => {
    const id = idFor(index);
    if (payload.shareType === "text" || payload.shareType === "url") {
      if (
        payload.mimeType !== "text/plain" ||
        payload.value.length > maxSharedTextLength
      )
        throw new Error("Shared text is unsupported or too long");
      return { id, kind: "text", text: payload.value, mimeType: "text/plain" };
    }
    const mimeType = payload.mimeType;
    if (!safeExternalContentUri(payload.value) || !validShareMime(mimeType))
      throw new Error("Only external content files can be imported");
    return {
      id,
      kind: "file",
      name: `shared-${index + 1}`,
      mimeType,
    };
  });
}
