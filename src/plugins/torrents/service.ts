import type { PluginRuntime } from "@/core/plugins/runtime";
import {
  engineResponse,
  type EngineCommand,
  type EngineResult,
  type TorrentMetadata,
  type TorrentSummary,
} from "./contracts";
import type { Magnet } from "./magnets";

type Resolution = TorrentSummary | "resolving" | "failed" | undefined;

type TorrentCache = {
  get(hash: string): TorrentMetadata | undefined;
  put(metadata: TorrentMetadata, pinned: readonly string[]): void;
  clear(pinned: readonly string[]): void;
  bytes(): number;
};

export function createTorrents(
  runtime: PluginRuntime,
  {
    newId,
    cache,
    pinned,
  }: {
    newId(): string;
    cache: TorrentCache;
    pinned(): readonly string[];
  },
) {
  const { delivery, allowed: canTransfer, background: canContinue } = runtime;
  const entries = new Map<string, Resolution>();
  const listeners = new Map<string, Set<() => void>>();
  const resolving = new Map<
    string,
    {
      abort: AbortController;
      promise: Promise<TorrentSummary>;
      consumers: number;
    }
  >();
  const streams = new Map<string, () => void>();

  async function execute(command: EngineCommand): Promise<EngineResult> {
    if (!delivery) throw new Error("TorrentUnavailable");
    const response = await delivery.execute(JSON.stringify(command));
    if (response.length > 2 * 1024 * 1024)
      throw new Error("TorrentResponseTooLarge");
    return engineResponse.parse(JSON.parse(response));
  }

  const publish = (hash: string, value: Resolution) => {
    if (!listeners.has(hash)) return;
    if (value === undefined) entries.delete(hash);
    else entries.set(hash, value);
    for (const listener of listeners.get(hash) ?? []) listener();
  };

  async function closeStream(uri: string) {
    const release = streams.get(uri);
    if (!release) return;
    streams.delete(uri);
    try {
      await delivery?.closeStream?.(uri);
    } finally {
      release();
    }
  }

  async function openStream(
    requestId: string,
    size: number,
    signal: AbortSignal,
  ) {
    if (signal.aborted || !canTransfer()) return;
    return runtime.run(signal, async (lifetime) => {
      const uri = await delivery?.openStream?.(requestId, size);
      if (!uri) return;
      if (signal.aborted || lifetime.aborted || !canTransfer()) {
        await delivery?.closeStream?.(uri);
        return;
      }
      streams.set(uri, runtime.retain());
      return { uri, size, release: () => closeStream(uri) };
    });
  }

  async function run(
    command: Extract<EngineCommand, { kind: "resolve" | "start" }>,
    signal: AbortSignal,
    progress?: (received: number) => void,
    submitted?: () => void,
  ): Promise<EngineResult> {
    return runtime.run(signal, async (lifetime): Promise<EngineResult> => {
      const done = Promise.withResolvers<void>();
      let cancelled = false;
      const cancel = () => {
        cancelled = true;
        done.resolve();
      };
      signal.addEventListener("abort", cancel, { once: true });
      lifetime.addEventListener("abort", cancel, { once: true });
      try {
        if (signal.aborted || lifetime.aborted) return { kind: "stopped" };
        const background = command.kind === "start" && canContinue();
        const authorized = () => canTransfer() || (background && canContinue());
        let result = await execute(
          command.kind === "start"
            ? { ...command, allowBackground: background }
            : command,
        );
        if (result.kind === "pending" || result.kind === "progress")
          submitted?.();
        while (
          !cancelled &&
          authorized() &&
          (result.kind === "pending" || result.kind === "progress")
        ) {
          if (result.kind === "progress") progress?.(result.received);
          let timer: ReturnType<typeof setTimeout> | undefined;
          try {
            await Promise.race([
              new Promise<void>((resolve) => {
                timer = setTimeout(resolve, 400);
              }),
              done.promise,
            ]);
          } finally {
            clearTimeout(timer);
          }
          if (!cancelled && authorized())
            result = await execute({
              kind: "poll",
              requestId: command.requestId,
            });
        }
        if (cancelled || !authorized()) return { kind: "stopped" };
        return result;
      } finally {
        signal.removeEventListener("abort", cancel);
        lifetime.removeEventListener("abort", cancel);
        await execute({
          kind: command.kind === "start" ? "stop" : "cancel",
          requestId: command.requestId,
        }).catch(() => undefined);
      }
    });
  }

  async function resolve(magnet: Magnet, signal: AbortSignal) {
    signal.throwIfAborted();
    if (!canTransfer()) throw new Error("TorrentUnavailable");
    const hash = magnet.infoHash;
    const cached = cache.get(hash);
    if (cached) {
      const { metadata: _, ...summary } = cached;
      publish(hash, summary);
      return summary;
    }
    let job = resolving.get(hash);
    if (!job) {
      if (resolving.size >= 2) throw new Error("TorrentResolutionBusy");
      const abort = new AbortController();
      const promise = run(
        {
          kind: "resolve",
          requestId: newId(),
          magnet: magnet.uri,
          torrentId: hash,
        },
        abort.signal,
      )
        .then((result) => {
          if (
            abort.signal.aborted ||
            result.kind !== "resolved" ||
            result.torrentId !== hash
          ) {
            throw new Error("TorrentResolutionFailed");
          }
          const { kind: _, metadata, ...summary } = result;
          cache.put({ ...summary, metadata }, pinned());
          publish(hash, summary);
          return summary;
        })
        .catch((error: unknown) => {
          publish(hash, abort.signal.aborted ? undefined : "failed");
          throw error;
        })
        .finally(() => {
          resolving.delete(hash);
        });
      job = { abort, promise, consumers: 0 };
      resolving.set(hash, job);
      publish(hash, "resolving");
    }
    const selected = job;
    const interrupted = Promise.withResolvers<never>();
    const detach = () =>
      interrupted.reject(new Error("TorrentResolutionCancelled"));
    selected.consumers++;
    signal.addEventListener("abort", detach, { once: true });
    try {
      return await Promise.race([selected.promise, interrupted.promise]);
    } finally {
      signal.removeEventListener("abort", detach);
      if (--selected.consumers === 0) selected.abort.abort();
    }
  }

  function cancelResolutions() {
    for (const job of resolving.values()) job.abort.abort();
  }

  return {
    runtime,
    canTransfer,
    canContinue,
    canStream: () => !!delivery?.openStream,
    openStream,
    cached: cache.get,
    readCached(hash: string) {
      if (entries.has(hash)) return;
      const cached = cache.get(hash);
      if (cached) {
        const { metadata: _, ...summary } = cached;
        publish(hash, summary);
      }
    },
    cacheBytes: cache.bytes,
    clearCache() {
      cancelResolutions();
      cache.clear(pinned());
      for (const hash of entries.keys()) publish(hash, undefined);
    },
    subscribe(hash: string, listener: () => void) {
      let set = listeners.get(hash);
      if (!set) listeners.set(hash, (set = new Set()));
      set.add(listener);
      return () => {
        set.delete(listener);
        if (!set.size) {
          listeners.delete(hash);
          entries.delete(hash);
        }
      };
    },
    snapshot(hash: string) {
      return entries.get(hash);
    },
    async forget(torrentId: string) {
      if (!runtime.active()) return true;
      return (
        (await execute({ kind: "forget", torrentId }).catch(() => undefined))
          ?.kind === "stopped"
      );
    },
    resolve,
    run,
    onAccessLost: cancelResolutions,
    async onSuspend() {
      cancelResolutions();
      await Promise.allSettled([...streams.keys()].map(closeStream));
      await Promise.allSettled(
        [...resolving.values()].map(({ promise }) => promise),
      );
    },
    onDispose() {
      entries.clear();
      listeners.clear();
    },
  };
}

export type Torrents = ReturnType<typeof createTorrents>;
