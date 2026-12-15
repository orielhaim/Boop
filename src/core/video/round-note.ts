import type { MediaHandle } from "@/core/media/source";
import type { createVideoEngine } from "./engine";

export type AcquireNote = (options: {
  signal: AbortSignal;
  invalidate(): Promise<void>;
}) => Promise<MediaHandle>;

export function prepareRoundNote(
  engine: Pick<ReturnType<typeof createVideoEngine>, "stop" | "load" | "close">,
  acquire: AcquireNote,
) {
  const abort = new AbortController();
  const { signal } = abort;
  let handle: MediaHandle | undefined;
  let closing: Promise<void> | undefined;

  // Defer acquisition until the caller has subscribed to expiry and cancellation.
  const ready = Promise.resolve().then(async () => {
    if (signal.aborted) return;
    handle = await acquire({ signal, invalidate: close });
    if (signal.aborted) return;
    if (handle.expiresAt !== null && handle.expiresAt <= Date.now())
      throw new Error("MediaUnavailable");
    await engine.load(handle, "");
  });

  function close(): Promise<void> {
    if (closing) return closing;
    // A late acquisition still owns a lease. Detach the decoder before releasing it.
    closing = ready
      .catch(() => undefined)
      .then(async () => {
        try {
          await engine.close();
        } finally {
          await handle?.release();
        }
      });
    abort.abort();
    engine.stop();
    return closing;
  }

  return { ready, signal, close };
}
