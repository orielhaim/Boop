import type { MarmotAvatarAsset, MarmotMedia } from "./native";

type Backend = Pick<MarmotMedia, "requestAvatarAssets" | "readAvatarAssets">;
type Job = {
  key: string;
  uri?: string;
  target: string;
  reference?: string;
  revision: string;
  requested: boolean;
  single: boolean;
  listeners: Set<(uri: string) => void>;
};

// MDK accepts up to 16 opaque targets or references per call. Keep one read
// in flight so multiple visible rows share the bridge's decoded-byte budget.
const batchLimit = 16;
export function createGroupAvatarAccess(
  backend: Backend,
  allowed: () => boolean,
) {
  const jobs = new Map<string, Job>();
  const pending = new Set<Job>();
  let scheduled = false;

  async function request(batch: Job[]) {
    const assets = await backend.requestAvatarAssets([
      ...new Set(batch.map((job) => job.target)),
    ]);
    if (!allowed()) return;
    const byTarget = new Map(assets.map((asset) => [asset.target, asset]));
    for (const job of batch) {
      const asset = byTarget.get(job.target);
      if (
        !job.listeners.size ||
        !asset?.reference ||
        (asset.availability !== "ready" && asset.availability !== "stale")
      )
        continue;
      job.requested = true;
      job.reference = asset.reference;
      job.revision = asset.revision;
      pending.add(job);
    }
  }

  async function read(batch: Job[]) {
    const references = new Set<string>();
    for (const job of batch) if (job.reference) references.add(job.reference);
    const rows = await backend.readAvatarAssets([...references]);
    if (!allowed()) return;
    const byReference = new Map(rows.map((row) => [row.reference, row]));
    for (const job of batch) {
      const row = job.reference && byReference.get(job.reference);
      if (!row || !job.listeners.size) continue;
      if (row.deferred) {
        // Only retry when earlier results could have consumed this budget.
        if (references.size > 1) {
          job.single = true;
          pending.add(job);
        }
      } else if (row.availability === "missing" && !job.requested) {
        job.reference = undefined;
        job.single = false;
        pending.add(job);
      } else if (
        row.uri &&
        row.revision === job.revision &&
        (row.availability === "ready" || row.availability === "stale")
      ) {
        job.uri = row.uri;
        for (const listener of job.listeners) listener(row.uri);
      }
    }
  }

  async function drain() {
    try {
      while (pending.size) {
        if (!allowed()) {
          for (const job of pending)
            if (jobs.get(job.key) === job) jobs.delete(job.key);
          pending.clear();
          return;
        }
        const batch: Job[] = [];
        for (const job of pending) {
          const first = batch[0];
          if (
            first &&
            (job.single || Boolean(first.reference) !== Boolean(job.reference))
          )
            continue;
          pending.delete(job);
          batch.push(job);
          if (job.single || batch.length === batchLimit) break;
        }
        try {
          if (batch[0]?.reference) await read(batch);
          else await request(batch);
        } catch {
          // A failed avatar read is optional. Other visible batches still run.
        } finally {
          for (const job of batch)
            if (!job.uri && !pending.has(job) && jobs.get(job.key) === job)
              jobs.delete(job.key);
        }
      }
    } finally {
      scheduled = false;
    }
  }

  return function watch(
    asset: MarmotAvatarAsset,
    receive: (uri: string) => void,
  ) {
    if (asset.availability === "invalidated" || !allowed()) return () => {};
    const key = JSON.stringify([
      asset.target,
      asset.reference,
      asset.revision,
      asset.availability,
    ]);
    let job = jobs.get(key);
    if (!job) {
      job = {
        key,
        target: asset.target,
        revision: asset.revision,
        reference:
          asset.availability === "missing"
            ? undefined
            : (asset.reference ?? undefined),
        single: false,
        requested: false,
        listeners: new Set(),
      };
      jobs.set(key, job);
      pending.add(job);
      if (!scheduled) {
        scheduled = true;
        queueMicrotask(() => void drain());
      }
    }
    job.listeners.add(receive);
    if (job.uri && allowed()) receive(job.uri);
    const current = job;
    return () => {
      current.listeners.delete(receive);
      if (!current.listeners.size && jobs.get(key) === current) {
        jobs.delete(key);
        pending.delete(current);
      }
    };
  };
}
