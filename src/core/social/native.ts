import { randomUUID } from "expo-crypto";
import { requireNativeModule } from "expo-modules-core";
import { z } from "zod";
import { SocialBridgeError, socialCall } from "./errors";
export {
  SocialBridgeError,
  socialBridgeError,
  type SocialErrorCode,
} from "./errors";

const revisionSchema = z.object({
  generation: z.string().regex(/^\d+$/),
  sequence: z.string().regex(/^\d+$/),
});
const postSchema = z.object({
  id: z.string().regex(/^[0-9a-f]{64}$/),
  kind: z.enum([
    "note",
    "picture",
    "video",
    "article",
    "comment",
    "repost",
    "poll",
  ]),
  createdAt: z.string().regex(/^\d+$/),
  title: z.string().nullable(),
  text: z.string().nullable(),
  contentWarning: z.string().nullable(),
  author: z.object({
    publicKey: z.string().regex(/^[0-9a-f]{64}$/),
    name: z.string().nullable(),
    displayName: z.string().nullable(),
  }),
  visibility: z.enum([
    "visible",
    "sensitive",
    "expired",
    "withdrawn",
    "muted",
    "superseded",
    "blocked",
    "hidden",
    "filtered",
    "distance_unavailable",
    "moderation_unavailable",
  ]),
});
const infoSchema = z.object({
  anchor: z.string().nullable(),
  previousCached: z.boolean(),
  nextCached: z.boolean(),
  sync: z.enum([
    "local",
    "syncing",
    "current",
    "partial",
    "offline",
    "suspended",
  ]),
  pending: z.object({
    count: z.number().int().nonnegative(),
    more: z.boolean(),
    eligibilityChanged: z.boolean(),
  }),
});
const snapshotSchema = z.object({
  revision: revisionSchema,
  info: infoSchema,
  posts: z.array(postSchema),
});
const deltaSchema = z.object({
  revision: revisionSchema,
  previousSequence: z.string().regex(/^\d+$/),
  info: infoSchema.nullable(),
  upserted: z.array(postSchema),
  removed: z.array(z.string()),
  order: z.array(z.string()).nullable(),
});
const updateSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("snapshot"), snapshot: snapshotSchema }),
  z.object({ kind: z.literal("delta"), delta: deltaSchema }),
]);
const openSchema = z.object({ id: z.uuid(), snapshot: snapshotSchema });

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
export type SocialSnapshot = z.infer<typeof snapshotSchema>;
export type SocialUpdate = z.infer<typeof updateSchema>;
export type SocialPost = z.infer<typeof postSchema>;
export type SocialRevision = z.infer<typeof revisionSchema>;

type Bridge = {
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
  socialRetire(generation: string): Promise<void>;
  socialOpenFeed(
    generation: string,
    size: number,
    cancellationId: string,
  ): Promise<unknown>;
  socialOpenThread(
    generation: string,
    eventId: string,
    size: number,
    cancellationId: string,
  ): Promise<unknown>;
  socialWindowSnapshot(generation: string, id: string): Promise<unknown>;
  socialWindowObserve(
    generation: string,
    id: string,
    revisionGeneration: string,
    sequence: string,
    cancellationId: string,
  ): Promise<unknown>;
  socialWindowCommand(
    generation: string,
    id: string,
    command: string,
    revisionGeneration: string,
    sequence: string,
  ): Promise<unknown>;
  socialWindowActivity(
    generation: string,
    id: string,
    activity: string,
    visibleIds: string[],
  ): Promise<void>;
  socialCloseWindow(generation: string, id: string): Promise<void>;
  socialCancel(cancellationId: string): Promise<void>;
};

const native = () => requireNativeModule<Bridge>("BoopMarmot");

export async function activateSocial(
  account: string,
): Promise<SocialSessionHandle> {
  if (!/^[0-9a-f]{64}$/.test(account))
    throw new SocialBridgeError("SocialInvalidArgument");
  const generation = await socialCall(async () =>
    z
      .string()
      .regex(/^\d+$/)
      .parse(await native().socialActivate(account)),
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

export function retireSocial(handle: SocialSessionHandle) {
  return socialCall(() => native().socialRetire(handle.generation));
}

export async function openSocialFeed(
  handle: SocialSessionHandle,
  signal?: AbortSignal,
) {
  return socialCall(() =>
    openWindow(
      handle,
      (id) => native().socialOpenFeed(handle.generation, 30, id),
      signal,
    ),
  );
}

export async function openSocialThread(
  handle: SocialSessionHandle,
  eventId: string,
  signal?: AbortSignal,
) {
  if (!/^[0-9a-f]{64}$/.test(eventId))
    throw new SocialBridgeError("SocialInvalidArgument");
  return socialCall(() =>
    openWindow(
      handle,
      (id) => native().socialOpenThread(handle.generation, eventId, 40, id),
      signal,
    ),
  );
}

async function openWindow(
  handle: SocialSessionHandle,
  call: (id: string) => Promise<unknown>,
  signal?: AbortSignal,
) {
  if (signal?.aborted) throw new SocialBridgeError("SocialCancelled");
  const id = randomUUID();
  const cancel = () => {
    void native()
      .socialCancel(id)
      .catch(() => {});
  };
  signal?.addEventListener("abort", cancel, { once: true });
  try {
    const opened = openSchema.parse(await call(id));
    if (signal?.aborted) {
      await native()
        .socialCloseWindow(handle.generation, opened.id)
        .catch(() => {});
      throw new SocialBridgeError("SocialCancelled");
    }
    return new SocialWindow(handle, opened.id, opened.snapshot);
  } finally {
    signal?.removeEventListener("abort", cancel);
  }
}

export class SocialWindow {
  constructor(
    private readonly session: SocialSessionHandle,
    private readonly id: string,
    readonly initial: SocialSnapshot,
  ) {}

  async snapshot() {
    return socialCall(async () =>
      snapshotSchema.parse(
        await native().socialWindowSnapshot(this.session.generation, this.id),
      ),
    );
  }

  async observe(
    revision: SocialRevision,
    signal?: AbortSignal,
  ): Promise<SocialUpdate> {
    if (signal?.aborted) throw new SocialBridgeError("SocialCancelled");
    const id = randomUUID();
    const cancel = () => {
      void native()
        .socialCancel(id)
        .catch(() => {});
    };
    signal?.addEventListener("abort", cancel, { once: true });
    try {
      const result = await socialCall(async () =>
        updateSchema.parse(
          await native().socialWindowObserve(
            this.session.generation,
            this.id,
            revision.generation,
            revision.sequence,
            id,
          ),
        ),
      );
      if (signal?.aborted) throw new SocialBridgeError("SocialCancelled");
      return result;
    } finally {
      signal?.removeEventListener("abort", cancel);
    }
  }

  async command(
    command: "next" | "previous" | "refresh" | "jump",
    revision: SocialRevision,
  ) {
    return socialCall(async () =>
      revisionSchema.parse(
        await native().socialWindowCommand(
          this.session.generation,
          this.id,
          command,
          revision.generation,
          revision.sequence,
        ),
      ),
    );
  }

  activity(
    activity: "suspended" | "visible" | "focused",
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

export { applySocialUpdate } from "./projection";
