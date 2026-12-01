import { z } from "zod";

const codeSchema = z.enum([
  "SocialCancelled",
  "SocialSessionClosed",
  "SocialWindowClosed",
  "SocialMediaClosed",
  "SocialCancellationInUse",
  "SocialInvalidArgument",
  "SocialNativeFailure",
  "SocialInvalidConfiguration",
  "SocialInvalidAccount",
  "SocialClosed",
  "SocialRetired",
  "SocialUnauthorized",
  "SocialBusy",
  "SocialDeadline",
  "SocialIdentityMismatch",
  "SocialHostSigning",
  "SocialInvalidEvent",
  "SocialInvalidSignature",
  "SocialPublicationConflict",
  "SocialPublicationNotFound",
  "SocialIdentityConflict",
  "SocialIdentityUnavailable",
  "SocialIdentityMutationUncertain",
  "SocialUnsafeRelay",
  "SocialRelay",
  "SocialNoWriteRelays",
  "SocialInvalidMedia",
  "SocialUnsafeMedia",
  "SocialMediaTransfer",
  "SocialMediaTooLarge",
  "SocialMediaIntegrity",
  "SocialMediaUploadRejected",
  "SocialMediaUploadUncertain",
  "SocialFilesystem",
  "SocialPublicStorage",
  "SocialCommitUnconfirmed",
  "SocialPrivateStorage",
  "SocialPrivateStorageFull",
  "SocialDraftNotFound",
  "SocialDraftConflict",
  "SocialContentUnavailable",
  "SocialModerationUnavailable",
  "SocialNotificationPermissionUnavailable",
  "SocialNotificationDeliveryFailed",
  "SocialInvalidStorageKey",
  "SocialUnsupportedSchema",
  "SocialRuntime",
]);

export type SocialErrorCode = z.infer<typeof codeSchema>;

export class SocialBridgeError extends Error {
  constructor(
    readonly code: SocialErrorCode,
    cause?: unknown,
  ) {
    super(code, { cause });
    this.name = "SocialBridgeError";
  }
}

export function socialBridgeError(error: unknown): SocialBridgeError {
  if (error instanceof SocialBridgeError) return error;
  const shape = z
    .object({ code: z.string().optional(), message: z.string().optional() })
    .safeParse(error);
  const explicit = codeSchema.safeParse(
    shape.success ? shape.data.code : undefined,
  );
  if (explicit.success) return new SocialBridgeError(explicit.data, error);
  const message = shape.success ? shape.data.message : undefined;
  const found = message?.match(/Social[A-Z][A-Za-z]+/)?.[0];
  const embedded = codeSchema.safeParse(found);
  return new SocialBridgeError(
    embedded.success ? embedded.data : "SocialNativeFailure",
    error,
  );
}

export async function socialCall<T>(work: () => Promise<T>): Promise<T> {
  try {
    return await work();
  } catch (error) {
    throw socialBridgeError(error);
  }
}
