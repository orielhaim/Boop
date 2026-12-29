import type { RetainedAttachment } from "./attachment-verification";
import {
  downloadId,
  type DownloadItem,
  type MarmotDownload,
  type DownloadTarget,
} from "../downloads/types";
import type { DownloadManager } from "../downloads/manager";
import type { MarmotMedia } from "./native";

type NativeMedia = Pick<
  MarmotMedia,
  "retainedAttachment" | "openAttachment" | "releaseAttachment"
>;
type Lease = NonNullable<Awaited<ReturnType<NativeMedia["openAttachment"]>>>;
export type AttachmentTarget = DownloadTarget;
export const attachmentKey = downloadId;

type State =
  | {
      kind:
        "checking" | "remote" | "preparing" | "failed" | "cancelled" | "paused";
    }
  | { kind: "downloading"; progress?: number; verifying: boolean }
  | { kind: "cached"; asset: RetainedAttachment }
  | { kind: "local"; lease: Lease };

type Entry = {
  target: AttachmentTarget;
  state: State;
  listeners: Set<() => void>;
  unsubscribe?: () => void;
  job?: DownloadItem;
  openAfterDownload: boolean;
  access?: {
    retire(): Promise<void>;
    opening?: ReturnType<NativeMedia["openAttachment"]>;
  };
};
const checking: State = { kind: "checking" };
export const verifiedAsset = (state: State) =>
  state.kind === "local"
    ? state.lease
    : state.kind === "cached"
      ? state.asset
      : undefined;
export const hasRetainedAttachment = (state: State) =>
  state.kind === "cached" ||
  state.kind === "local" ||
  state.kind === "preparing";

export function createAttachmentPresentation(
  native: NativeMedia,
  downloads: Pick<
    DownloadManager,
    | "get"
    | "subscribe"
    | "enqueue"
    | "resume"
    | "cancel"
    | "reconcile"
    | "holdForPlayback"
  >,
  sourceFor: (target: AttachmentTarget) => MarmotDownload | undefined,
  interactive: () => boolean,
  retainedAtDiscovery?: (
    target: AttachmentTarget,
  ) => RetainedAttachment | null | undefined,
) {
  const entries = new Map<string, Entry>();
  const inUse = new Map<AbortController, AttachmentTarget>();
  const availabilityListeners = new Set<() => void>();
  let availabilityRevision = 0;
  const allowed = (entry: Entry) =>
    entries.get(attachmentKey(entry.target)) === entry &&
    Boolean(sourceFor(entry.target));
  const authorize = (target: AttachmentTarget) =>
    interactive() ? sourceFor(target) : undefined;

  function set(entry: Entry, state: State) {
    const availabilityChanged =
      hasRetainedAttachment(entry.state) !== hasRetainedAttachment(state);
    if (!hasRetainedAttachment(state) && entry.access) {
      const access = entry.access;
      entry.access = undefined;
      void access.retire().catch(() => undefined);
    }
    entry.state = state;
    for (const notify of entry.listeners) notify();
    if (availabilityChanged) {
      availabilityRevision++;
      for (const notify of availabilityListeners) notify();
    }
  }

  function dispose(entry: Entry) {
    entry.unsubscribe?.();
    set(entry, checking);
  }

  // All presentations share the manager's removal barrier, including a chat
  // underneath Shared Media. Retire synchronously so a late native open can
  // only release its file, never publish it after removal.
  function hold(entry: Entry) {
    if (entry.access) return entry.access;
    const source = sourceFor(entry.target);
    if (!source) return;
    let retiring: Promise<void> | undefined;
    const access: NonNullable<Entry["access"]> = {
      retire() {
        if (retiring) return retiring;
        const opening = access.opening;
        const current = entry.access === access;
        const lease =
          entry.state.kind === "local" ? entry.state.lease : undefined;
        if (current) {
          entry.access = undefined;
          entry.openAfterDownload = false;
          set(entry, { kind: "remote" });
        }
        const release = (file: Lease | null | undefined) =>
          file ? native.releaseAttachment(file.lease) : Promise.resolve();
        retiring = (
          lease
            ? release(lease)
            : (opening?.then(release, () => undefined) ?? Promise.resolve())
        ).finally(unpin);
        return retiring;
      },
    };
    const unpin = downloads.holdForPlayback(source, access.retire);
    if (!unpin) return;
    entry.access = access;
    return access;
  }

  function prepare(entry: Entry) {
    if (!interactive() || !allowed(entry) || entry.state.kind !== "cached")
      return;
    const access = hold(entry);
    if (!access) return;
    const opening = native.openAttachment(...entry.target);
    access.opening = opening;
    set(entry, { kind: "preparing" });
    void opening.then(
      (lease) => {
        if (entry.access !== access) return;
        if (!allowed(entry)) {
          set(entry, checking);
          return;
        }
        if (!lease && entry.job?.state === "completed")
          void downloads.reconcile();
        set(entry, lease ? { kind: "local", lease } : { kind: "remote" });
      },
      () => {
        if (entry.access === access) set(entry, { kind: "failed" });
      },
    );
  }

  function confirmLocal(entry: Entry, asset: RetainedAttachment) {
    if (interactive() && !hold(entry)) {
      entry.openAfterDownload = false;
      set(entry, { kind: "remote" });
      return;
    }
    set(entry, { kind: "cached", asset });
    if (entry.openAfterDownload) prepare(entry);
    entry.openAfterDownload = false;
  }

  function checkLocal(entry: Entry) {
    if (!allowed(entry)) return;
    const pending: State = { kind: "checking" };
    set(entry, pending);
    const current = () => allowed(entry) && entry.state === pending;
    void native.retainedAttachment(...entry.target).then(
      (asset) => {
        if (!current()) return;
        if (asset !== null) {
          confirmLocal(entry, asset);
        } else {
          entry.openAfterDownload = false;
          set(entry, { kind: "remote" });
          if (entry.job?.state === "completed") void downloads.reconcile();
        }
      },
      () => {
        if (current()) set(entry, { kind: "failed" });
      },
    );
  }

  function update(entry: Entry, key: string) {
    if (!allowed(entry)) return;
    const job = downloads.get(key);
    if (job === entry.job) return;
    const before = entry.job;
    entry.job = job;
    if (!job) {
      set(entry, { kind: "remote" });
      return;
    }
    if (job.state === "completed") {
      if (before?.state === "completed" || entry.state.kind === "local") return;
      if (before && job.asset) confirmLocal(entry, job.asset);
      else checkLocal(entry);
    } else if (
      job.state === "failed" ||
      job.state === "cancelled" ||
      job.state === "paused"
    ) {
      set(entry, { kind: job.state });
    } else {
      set(entry, {
        kind: "downloading",
        progress: job.total ? Math.min(1, job.received / job.total) : undefined,
        verifying: job.verifying,
      });
    }
  }

  return {
    availabilityRevision: () => availabilityRevision,
    subscribeAvailability(notify: () => void) {
      availabilityListeners.add(notify);
      return () => availabilityListeners.delete(notify);
    },
    hasLocalFile(target: AttachmentTarget) {
      return hasRetainedAttachment(
        entries.get(attachmentKey(target))?.state ?? checking,
      );
    },
    authorize,
    sourceFor,
    subscribe(target: AttachmentTarget, notify: () => void) {
      const key = attachmentKey(target);
      let entry = entries.get(key);
      if (!entry) {
        const created: Entry = {
          target,
          state: checking,
          listeners: new Set(),
          openAfterDownload: false,
        };
        entries.set(key, created);
        entry = created;
        created.unsubscribe = downloads.subscribe(() => update(created, key));
        update(created, key);
        if (created.state === checking) {
          const retained = retainedAtDiscovery?.(target);
          if (retained === undefined) checkLocal(created);
          else if (retained) confirmLocal(created, retained);
          else set(created, { kind: "remote" });
        }
      }
      entry.listeners.add(notify);
      return () => {
        entry.listeners.delete(notify);
        if (!entry.listeners.size && entries.get(key) === entry) {
          entries.delete(key);
          dispose(entry);
        }
      };
    },
    state: (key: string) => entries.get(key)?.state ?? checking,
    prepare(key: string) {
      const entry = entries.get(key);
      if (entry) prepare(entry);
    },
    download(key: string, openAfterDownload = true) {
      const entry = entries.get(key);
      if (
        !entry ||
        hasRetainedAttachment(entry.state) ||
        entry.state.kind === "downloading"
      )
        return;
      const source = authorize(entry.target);
      if (!source) return;
      entry.openAfterDownload = openAfterDownload;
      try {
        if (entry.job?.state === "paused") downloads.resume(key);
        else downloads.enqueue(source);
      } catch {
        set(entry, { kind: "failed" });
      }
    },
    cancel(key: string) {
      const entry = entries.get(key);
      if (!entry || !authorize(entry.target)) return;
      void downloads.cancel(key).catch(() => undefined);
    },
    async useLocalFile(
      target: AttachmentTarget,
      consume: (lease: Lease, signal: AbortSignal) => Promise<void>,
    ) {
      const source = authorize(target);
      if (!source) return;
      const access = new AbortController();
      const done = Promise.withResolvers<void>();
      const unpin = downloads.holdForPlayback(source, () => {
        access.abort();
        return done.promise;
      });
      if (!unpin) throw new Error("MediaUnavailable");
      inUse.set(access, target);
      try {
        const lease = await native.openAttachment(...target);
        if (!lease) throw new Error("MediaUnavailable");
        try {
          if (!access.signal.aborted && authorize(target))
            await consume(lease, access.signal);
        } finally {
          await native.releaseAttachment(lease.lease);
        }
      } finally {
        inUse.delete(access);
        unpin();
        done.resolve();
      }
    },
    reconcile() {
      for (const [access, target] of inUse) {
        if (!sourceFor(target)) access.abort();
      }
      for (const [key, entry] of entries) {
        if (!allowed(entry)) {
          entry.job = undefined;
          entry.openAfterDownload = false;
          if (entry.state !== checking) set(entry, checking);
        } else if (entry.state === checking) {
          update(entry, key);
          if (entry.state === checking) checkLocal(entry);
        }
      }
    },
    stop() {
      for (const access of inUse.keys()) access.abort();
      for (const entry of entries.values()) dispose(entry);
      entries.clear();
    },
  };
}

export type AttachmentPresentation = ReturnType<
  typeof createAttachmentPresentation
>;
