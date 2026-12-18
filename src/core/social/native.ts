import { randomUUID } from "expo-crypto";
import { requireNativeModule } from "expo-modules-core";
import { z } from "zod";
import { SocialBridgeError, socialCall } from "./errors";
import {
  browseResults,
  commandSchema,
  decimal,
  encodeTarget,
  feedSourceSchema,
  hexId,
  snapshotSchema,
  updateSchema,
  type BrowseKind,
  type BrowseRequest,
  type BrowseResult,
  type SocialAttachment,
  type SocialFeedSource,
  type SocialRevision,
  type SocialSnapshot,
  type SocialTarget,
} from "./wire";

export {
  SocialBridgeError,
  socialBridgeError,
  type SocialErrorCode,
} from "./errors";
export type {
  SocialAttachment,
  SocialConnectionDirection,
  SocialConnections,
  SocialContentReference,
  SocialDiscoveryResult,
  SocialDocument,
  SocialFeedSource,
  SocialListInventory,
  SocialNotificationPage,
  SocialPost,
  SocialProfile,
  SocialProfileView,
  SocialRevision,
  SocialSearchResult,
  SocialSnapshot,
  SocialTarget,
  SocialUpdate,
} from "./wire";

export type SocialSessionHandle = Readonly<{
  account: string;
  generation: string;
}>;
export type SocialRelayConfig = Readonly<{
  url: string;
  read: boolean;
  write: boolean;
  discovery: boolean;
}>;

export type SocialCommand =
  | { kind: "order_replies"; target: import("./wire").ReplyOrder }
  | { kind: "next" | "previous" | "refresh" | "jump" }
  | {
      kind: "anchor" | "reveal" | "private_older" | "private_newer";
      target: string;
    };

type Bridge = {
  socialRequestNotificationPermission(generation: string): Promise<boolean>;
  socialActivate(account: string): Promise<string>;
  socialSetAuthorization(
    generation: string,
    enabled: boolean,
    unlocked: boolean,
  ): Promise<void>;
  socialConfigureRelays(
    generation: string,
    relays: SocialRelayConfig[],
  ): Promise<void>;
  socialRelayConnectionStatuses(generation: string): Promise<unknown>;
  socialReconnectRelay(generation: string, url: string): Promise<void>;
  relayCheckHealth(
    account: string,
    url: string,
    cancellationId: string,
  ): Promise<unknown>;
  socialRetire(generation: string): Promise<void>;
  socialOpenFeed(
    generation: string,
    source: string,
    size: number,
    cancellationId: string,
  ): Promise<unknown>;
  socialOpenThread(
    generation: string,
    target: string,
    size: number,
    cancellationId: string,
  ): Promise<unknown>;
  socialWindowSnapshot(generation: string, id: string): Promise<string>;
  socialWindowObserve(
    generation: string,
    id: string,
    revisionGeneration: string,
    sequence: string,
    cancellationId: string,
  ): Promise<string>;
  socialWindowCommand(
    generation: string,
    id: string,
    command: string,
    revisionGeneration: string,
    sequence: string,
    target: string | null,
  ): Promise<unknown>;
  socialWindowActivity(
    generation: string,
    id: string,
    activity: string,
    visibleIds: string[],
  ): Promise<void>;
  socialCloseWindow(generation: string, id: string): Promise<void>;
  socialBrowse(
    generation: string,
    request: string,
    cancellationId: string,
  ): Promise<string>;
  socialOpenMedia(
    generation: string,
    attachment: string,
    cancellationId: string,
  ): Promise<unknown>;
  socialCloseMedia(generation: string, id: string): Promise<void>;
  socialAction(
    generation: string,
    request: string,
    cancellationId: string,
  ): Promise<string>;
  socialUploadAttachment(
    generation: string,
    uri: string,
    mime: string,
    server: string,
    cancellationId: string,
  ): Promise<string>;
  socialCancel(cancellationId: string): Promise<void>;
};

const native = () => requireNativeModule<Bridge>("BoopMarmot");

export function requestSocialNotificationPermission(
  handle: SocialSessionHandle,
) {
  return socialCall(() =>
    native().socialRequestNotificationPermission(handle.generation),
  );
}
const openSchema = z.object({ id: z.uuid(), snapshot: z.string() });
const mediaSchema = z.object({
  id: z.uuid(),
  path: z.string().min(1),
  mime: z.string(),
});
const handleSchema = z.object({ id: z.uuid() });

async function cancellable<T>(
  signal: AbortSignal | undefined,
  work: (id: string) => Promise<T>,
) {
  return socialCall(async () => {
    checkCancellation(signal);
    const id = randomUUID();
    const cancel = () => {
      void native()
        .socialCancel(id)
        .catch(() => {});
    };
    signal?.addEventListener("abort", cancel, { once: true });
    try {
      return await work(id);
    } finally {
      signal?.removeEventListener("abort", cancel);
    }
  });
}

function checkCancellation(signal?: AbortSignal) {
  if (signal?.aborted) throw new SocialBridgeError("SocialCancelled");
}

export function socialActionJson(
  handle: SocialSessionHandle,
  request: unknown,
  signal?: AbortSignal,
) {
  return cancellable(signal, async (id) => {
    const result = await native().socialAction(
      handle.generation,
      JSON.stringify(request),
      id,
    );
    checkCancellation(signal);
    return result;
  });
}

export function socialUploadAttachmentJson(
  handle: SocialSessionHandle,
  { uri, mime, server }: { uri: string; mime: string; server: string },
  signal?: AbortSignal,
) {
  return cancellable(signal, async (id) => {
    const result = await native().socialUploadAttachment(
      handle.generation,
      uri,
      mime,
      server,
      id,
    );
    checkCancellation(signal);
    return result;
  });
}

export async function activateSocial(
  account: string,
): Promise<SocialSessionHandle> {
  if (!hexId.safeParse(account).success)
    throw new SocialBridgeError("SocialInvalidArgument");
  const generation = await socialCall(async () =>
    decimal.parse(await native().socialActivate(account)),
  );
  return { account, generation };
}

export function setSocialAuthorization(
  handle: SocialSessionHandle,
  enabled: boolean,
  unlocked: boolean,
) {
  return socialCall(() =>
    native().socialSetAuthorization(handle.generation, enabled, unlocked),
  );
}

export function configureSocialRelays(
  handle: SocialSessionHandle,
  relays: SocialRelayConfig[],
) {
  return socialCall(() =>
    native().socialConfigureRelays(handle.generation, relays),
  );
}

const relayConnectionStatuses = z.array(
  z.object({ url: z.string(), connected: z.boolean() }),
);

export function getSocialRelayConnectionStatuses(handle: SocialSessionHandle) {
  return socialCall(async () =>
    relayConnectionStatuses.parse(
      await native().socialRelayConnectionStatuses(handle.generation),
    ),
  );
}

export function reconnectSocialRelay(handle: SocialSessionHandle, url: string) {
  return socialCall(() =>
    native().socialReconnectRelay(handle.generation, url),
  );
}

export function probeRelayHealth(
  account: string,
  url: string,
  signal?: AbortSignal,
) {
  return cancellable(signal, async (id) => {
    const result = await native().relayCheckHealth(account, url, id);
    checkCancellation(signal);
    return result;
  });
}

export function retireSocial(handle: SocialSessionHandle) {
  return socialCall(() => native().socialRetire(handle.generation));
}

export function openSocialFeed(
  handle: SocialSessionHandle,
  source: SocialFeedSource,
  signal?: AbortSignal,
) {
  return openWindow(
    handle,
    (id) =>
      native().socialOpenFeed(
        handle.generation,
        JSON.stringify(feedSourceSchema.parse(source)),
        30,
        id,
      ),
    signal,
  );
}

export function openSocialThread(
  handle: SocialSessionHandle,
  target: SocialTarget,
  signal?: AbortSignal,
  size = 40,
) {
  return openWindow(
    handle,
    (id) =>
      native().socialOpenThread(
        handle.generation,
        JSON.stringify(encodeTarget(target)),
        size,
        id,
      ),
    signal,
  );
}

export function cachedSocialReference(
  handle: SocialSessionHandle,
  target: SocialTarget,
  signal?: AbortSignal,
) {
  return browseSocial(
    handle,
    { kind: "reference", target: encodeTarget(target) },
    signal,
  );
}

function openWindow(
  handle: SocialSessionHandle,
  call: (id: string) => Promise<unknown>,
  signal?: AbortSignal,
) {
  return cancellable(signal, async (cancellationId) => {
    const result = await call(cancellationId);
    const { id } = handleSchema.parse(result);
    try {
      checkCancellation(signal);
      const { snapshot } = openSchema.parse(result);
      return new SocialWindow(
        handle,
        id,
        snapshotSchema.parse(JSON.parse(snapshot)),
      );
    } catch (error) {
      await native()
        .socialCloseWindow(handle.generation, id)
        .catch(() => {});
      throw error;
    }
  });
}

export function browseSocial<Kind extends BrowseKind>(
  handle: SocialSessionHandle,
  request: BrowseRequest & { kind: Kind },
  signal?: AbortSignal,
): Promise<BrowseResult<Kind>>;
export function browseSocial(
  handle: SocialSessionHandle,
  request: BrowseRequest,
  signal?: AbortSignal,
) {
  const schema = browseResults[request.kind];
  return cancellable(signal, async (id) => {
    const result = await native().socialBrowse(
      handle.generation,
      JSON.stringify(request),
      id,
    );
    checkCancellation(signal);
    return schema.parse(JSON.parse(result));
  });
}

export function openSocialMedia(
  handle: SocialSessionHandle,
  postId: string,
  attachment: SocialAttachment,
  signal?: AbortSignal,
) {
  return cancellable(signal, async (cancellationId) => {
    const result = await native().socialOpenMedia(
      handle.generation,
      JSON.stringify({ post_id: postId, attachment }),
      cancellationId,
    );
    const { id } = handleSchema.parse(result);
    const close = () =>
      socialCall(() => native().socialCloseMedia(handle.generation, id));
    try {
      checkCancellation(signal);
      const { path, mime } = mediaSchema.parse(result);
      return { path, mime, close };
    } catch (error) {
      await close().catch(() => {});
      throw error;
    }
  });
}

export class SocialWindow {
  constructor(
    private readonly session: SocialSessionHandle,
    private readonly id: string,
    readonly initial: SocialSnapshot,
  ) {}

  snapshot() {
    return socialCall(async () =>
      snapshotSchema.parse(
        JSON.parse(
          await native().socialWindowSnapshot(this.session.generation, this.id),
        ),
      ),
    );
  }

  observe(revision: SocialRevision, signal?: AbortSignal) {
    return cancellable(signal, async (id) => {
      const result = await native().socialWindowObserve(
        this.session.generation,
        this.id,
        revision.generation,
        revision.sequence,
        id,
      );
      checkCancellation(signal);
      return updateSchema.parse(JSON.parse(result));
    });
  }

  command(command: SocialCommand, revision: SocialRevision) {
    return socialCall(async () =>
      commandSchema.parse(
        await native().socialWindowCommand(
          this.session.generation,
          this.id,
          command.kind,
          revision.generation,
          revision.sequence,
          "target" in command ? command.target : null,
        ),
      ),
    );
  }

  activity(
    activity: "suspended" | "preparing" | "visible" | "focused",
    visibleIds: string[] = [],
  ) {
    return socialCall(() =>
      native().socialWindowActivity(
        this.session.generation,
        this.id,
        activity,
        visibleIds,
      ),
    );
  }

  close() {
    return socialCall(() =>
      native().socialCloseWindow(this.session.generation, this.id),
    );
  }
}
