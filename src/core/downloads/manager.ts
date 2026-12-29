import { contentKey, selectDownloads } from "./scheduler";
import type {
  DownloadControl,
  DownloadFile,
  DownloadTransport,
} from "./transport";
import {
  canReorder,
  isPending,
  sourceId,
  downloadId,
  type DownloadItem,
  type DownloadJob,
  type DownloadSource,
  type MarmotDownload,
} from "./types";

type Store = {
  load(): DownloadJob[];
  save(jobs: DownloadJob[]): void;
  remove(id: string): void;
  clear(): void;
};
const inFlight = new Set([
  "queued",
  "downloading",
  "verifying_ciphertext",
  "decrypting",
  "verifying_plaintext",
  "retry_scheduled",
]);

export function createDownloadManager({
  store,
  transport,
  eligible,
  authorized,
  available = () => true,
  transferAvailable = () => true,
  continueInBackground = () => false,
  completed,
  concurrency = 2,
  now = Date.now,
  random = Math.random,
}: {
  store: Store;
  transport: DownloadTransport;
  eligible: () => boolean;
  available?: (source: DownloadSource) => boolean;
  transferAvailable?: (source: DownloadSource) => boolean;
  continueInBackground?: (source: DownloadSource) => boolean;
  authorized: (source: DownloadSource) => boolean;
  completed?: (source: DownloadSource) => void;
  concurrency?: number;
  now?: () => number;
  random?: () => number;
}) {
  const jobs = new Map<string, DownloadItem>();
  // A job's ID authenticates its encrypted record. Keep the ID and its
  // native control handle intact when a restored predecessor becomes known.
  const aliases = new Map<string, string>();
  let stable = (group: string) => group;
  const storedId = (id: string) => {
    const existing = aliases.get(id);
    return existing && !jobs.has(id) && jobs.has(existing) ? existing : id;
  };
  const displayId = (job: DownloadItem) => {
    if (job.kind !== "marmot") return job.id;
    const [group, ...target] = job.target;
    return downloadId([stable(group), ...target]);
  };
  const recovered = new Set<string>();
  let order = 0;
  for (const row of store.load()) {
    const job: DownloadItem = { ...row, speed: 0, verifying: false };
    if (job.kind === "provider") {
      if (job.state === "active") recovered.add(job.id);
      if (!transport.available?.(job)) {
        job.state = "failed";
        job.issue = "unavailable";
      }
    }
    jobs.set(job.id, job);
    order = Math.max(order, job.order);
  }
  const listeners = new Set<() => void>();
  const playback = new Map<string, Set<() => Promise<void>>>();
  const playbackPriority = new Set<string>();
  const running = new Map<
    string,
    { abort: AbortController; started: Promise<void>; done: Promise<void> }
  >();
  const commands = new Map<string, Promise<void>>();
  const byOrder = (a: DownloadItem, b: DownloadItem) =>
    a.order - b.order || a.createdAt - b.createdAt;
  const read = () => [...jobs.values()].sort(byOrder);
  let snapshot = read();
  let layout = snapshot;
  let indicator = summarize();
  let phase: "stopped" | "recovering" | "ready" = "stopped";
  let wasEligible = false;
  let lifecycle = 0;
  let cleaned = false;
  let marmotClosing = false;
  let discovery: Promise<void> | undefined;
  let recovery: Promise<void> | undefined;
  let verifyingFiles = false;
  let clearing: Promise<void> | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let progressTimer: ReturnType<typeof setTimeout> | undefined;
  let online = true;
  let metered = false;
  let reordering = false;
  const allowed = (job: DownloadSource) =>
    (job.expiresAt === null || job.expiresAt > now()) && authorized(job);

  const usable = (job: DownloadSource) =>
    !(job.kind === "marmot" && marmotClosing) &&
    available(job) &&
    (job.kind !== "provider" || (transport.available?.(job) ?? false));
  const runningSession = () => phase !== "stopped";

  async function retirePlayback(id?: string) {
    const consumers =
      id === undefined
        ? [...playback.values()].flatMap((set) => [...set])
        : [...(playback.get(id) ?? [])];
    await Promise.allSettled(consumers.map((retire) => retire()));
  }

  function summarize(): { selected: DownloadItem | undefined; count: number } {
    let count = 0;
    let selected: DownloadItem | undefined;
    let priority = 0;
    for (const job of snapshot) {
      if (!isPending(job)) continue;
      count++;
      if (job.state === "paused") continue;
      const rank =
        job.state !== "active"
          ? 1
          : job.nativeState === "downloading" || job.verifying
            ? 3
            : 2;
      if (rank > priority) {
        priority = rank;
        selected = job;
      }
    }
    return { selected, count: selected ? count : 0 };
  }

  function publish() {
    clearTimeout(progressTimer);
    progressTimer = undefined;
    snapshot = read();
    if (
      layout.length !== snapshot.length ||
      snapshot.some((job, index) => {
        const before = layout[index];
        return (
          before.id !== job.id ||
          before.state !== job.state ||
          before.intent !== job.intent
        );
      })
    )
      layout = snapshot;
    const next = summarize();
    if (indicator.selected !== next.selected || indicator.count !== next.count)
      indicator = next;
    for (const listener of listeners) listener();
  }

  function save(...items: DownloadItem[]) {
    store.save(
      items.map(
        ({
          speed: _speed,
          verifying: _verifying,
          nativeState: _native,
          asset: _asset,
          ...row
        }) => row,
      ),
    );
    for (const item of items) jobs.set(item.id, item);
    publish();
  }
  function patch(
    job: DownloadItem,
    changes: Partial<
      Pick<
        DownloadItem,
        | "state"
        | "received"
        | "total"
        | "issue"
        | "intent"
        | "nativeState"
        | "speed"
        | "verifying"
        | "retryAt"
        | "retries"
      >
    >,
  ) {
    save({ ...job, ...changes, changedAt: now() });
  }
  function forget(id: string) {
    store.remove(id);
    jobs.delete(id);
    publish();
  }
  function finish(job: DownloadItem) {
    patch(job, {
      state: "completed",
      intent: undefined,
      issue: undefined,
      speed: 0,
      verifying: false,
      received: job.total ?? job.received,
    });
    completed?.(job);
  }

  function pump() {
    clearTimeout(timer);
    if (clearing || phase === "stopped" || !eligible()) return;
    if (phase === "recovering") {
      if (!recovery) void reconcile();
      return;
    }
    if (reordering) return;
    const capacity = online
      ? Math.max(0, (metered ? 1 : concurrency) - running.size)
      : 0;
    const instant = now();
    const occupied = new Set([...running.keys(), ...commands.keys()]);
    let deadline = Infinity;
    const candidates = [];
    for (const job of jobs.values()) {
      if (job.expiresAt !== null && job.expiresAt > instant)
        deadline = Math.min(deadline, job.expiresAt);
      if (!canReorder(job) && !occupied.has(job.id)) continue;
      if (allowed(job) && usable(job) && transferAvailable(job))
        candidates.push(job);
    }
    const { ready, wakeAt } = selectDownloads(
      candidates.sort(byOrder),
      occupied,
      capacity,
      instant,
      playbackPriority,
    );
    for (const job of ready) {
      try {
        run(job);
      } catch {
        jobs.set(job.id, { ...job, state: "failed", issue: "storage" });
        publish();
      }
    }
    deadline = Math.min(deadline, wakeAt);
    if (Number.isFinite(deadline))
      timer = setTimeout(
        () => void reconcile(),
        Math.min(2_147_483_647, Math.max(1, deadline - now())),
      );
  }

  function run(job: DownloadItem) {
    const abort = new AbortController();
    const started = Promise.withResolvers<void>();
    if (job.state !== "active")
      patch(job, { state: "active", issue: undefined, nativeState: "queued" });
    let sample = { time: now(), bytes: job.received };
    let checkpointAt = sample.time;
    const done = Promise.resolve()
      .then(async () => {
        if (abort.signal.aborted || !eligible()) return;
        let result: string;
        try {
          const transfer = transport.transfer(
            job,
            ({ state, received, total, asset }) => {
              const current = jobs.get(job.id);
              if (abort.signal.aborted || !current) return;
              let speed = current.speed;
              const time = now();
              if (state !== "downloading" || received < sample.bytes) {
                speed = 0;
                sample = { time, bytes: received };
              } else if (time - sample.time >= 600) {
                const rate =
                  ((received - sample.bytes) * 1000) / (time - sample.time);
                speed = speed ? speed * 0.65 + rate * 0.35 : rate;
                sample = { time, bytes: received };
              }
              const next = {
                ...current,
                received,
                total: total ?? current.total,
                speed,
                nativeState: state,
                asset,
                verifying:
                  state.startsWith("verifying") || state === "decrypting",
              };
              jobs.set(job.id, next);
              if (next.kind === "provider" && time - checkpointAt >= 5_000) {
                checkpointAt = time;
                try {
                  save(next);
                } catch {
                  // The previously saved active row can still revalidate native data.
                }
              }
              progressTimer ??= setTimeout(publish, 200);
            },
            abort.signal,
          );
          started.resolve();
          result = await transfer;
        } catch {
          result = "interrupted";
        }
        const current = jobs.get(job.id);
        if (
          !current ||
          current.intent ||
          abort.signal.aborted ||
          phase === "stopped"
        )
          return;
        if (!allowed(current)) {
          patch(current, { intent: "remove" });
          await applyControl(job.id, "remove");
        } else if (result === "ready") {
          if (current.state !== "completed") finish(current);
        } else if (result === "system_stopped") {
          patch(current, {
            state: "paused",
            speed: 0,
            verifying: false,
            nativeState: undefined,
          });
        } else {
          if (result === "storage_blocked")
            await transport.control(current, "cancel").catch(() => undefined);
          if (jobs.get(job.id) !== current || abort.signal.aborted) return;
          const interrupted =
            result === "interrupted" || result === "cancelled";
          const unavailable = [
            "unavailable",
            "remote",
            "policy_blocked",
            "removed",
            "completed_unretained",
            "previously_acquired_unavailable",
            "cleaned_by_setting",
          ].includes(result);
          const retries = current.retries + 1;
          const retry = interrupted && retries <= 3;
          patch(current, {
            state: retry ? "waiting" : "failed",
            retryAt: retry
              ? now() +
                Math.round(2_000 * 2 ** (retries - 1) * (0.75 + random() * 0.5))
              : 0,
            retries,
            speed: 0,
            verifying: false,
            issue:
              result === "storage_blocked"
                ? "storage"
                : unavailable
                  ? "unavailable"
                  : interrupted
                    ? "interrupted"
                    : "transfer",
          });
        }
      })
      .catch(() => {
        const current = jobs.get(job.id);
        if (current && !current.intent && !abort.signal.aborted) {
          jobs.set(job.id, {
            ...current,
            state: "failed",
            issue: "storage",
            speed: 0,
            verifying: false,
          });
          publish();
        }
      })
      .finally(() => {
        started.resolve();
        running.delete(job.id);
        pump();
      });
    running.set(job.id, { abort, started: started.promise, done });
  }

  function interrupt(ids: Iterable<string>) {
    lifecycle++;
    phase = "recovering";
    const interrupted: DownloadItem[] = [];
    for (const id of ids) {
      running.get(id)?.abort.abort();
      const job = jobs.get(id);
      if (job?.state === "active") interrupted.push(job);
    }
    // Leave active rows recoverable. Only the user can put a row in Paused.
    if (interrupted.length) {
      try {
        save(
          ...interrupted.map((job) => ({
            ...job,
            speed: 0,
            verifying: false,
            nativeState: undefined,
          })),
        );
      } catch {
        // The pre-admission write already persisted each active job.
      }
    }
  }

  function sync() {
    if (!runningSession()) return;
    const foreground = eligible();
    if (!foreground) {
      const suspended = [...running].flatMap(([id, { abort }]) => {
        const job = jobs.get(id);
        return job && !abort.signal.aborted && !continueInBackground(job)
          ? [id]
          : [];
      });
      if (wasEligible || suspended.length) interrupt(suspended);
    } else if (foreground) {
      const suspended = [...running]
        .filter(([id, { abort }]) => {
          const job = jobs.get(id);
          return job && !abort.signal.aborted && !transferAvailable(job);
        })
        .map(([id]) => id);
      if (suspended.length) interrupt(suspended);
    }
    wasEligible = foreground;
    pump();
  }

  async function applyControl(
    id: string,
    action: DownloadControl,
    wait = false,
  ) {
    const job = jobs.get(id);
    if (!job) return;
    if (action === "remove" || (action === "cancel" && canStream(job)))
      await retirePlayback(id);
    const run = running.get(id);
    if (job.kind === "marmot" && run && wait) {
      run.abort.abort();
      await run.done;
      if (action === "remove") await transport.control(job, action);
      else {
        const status = await transport.status(job);
        if (status && inFlight.has(status))
          await transport.control(job, action);
      }
    } else {
      await transport.control(job, action);
      run?.abort.abort();
      if (wait) await run?.done;
    }
    const current = jobs.get(id);
    if (!current) return;
    if (action === "remove") forget(id);
    else if ((await transport.status(current)) === "ready" && allowed(current))
      finish(current);
    else
      patch(current, {
        state: action === "pause" ? "paused" : "cancelled",
        intent: undefined,
        received:
          action === "cancel" && current.kind !== "marmot"
            ? 0
            : current.received,
        speed: 0,
        verifying: false,
      });
  }

  function control(id: string, action: DownloadControl): Promise<void> {
    if (phase === "stopped") return Promise.resolve();
    const previous = commands.get(id);
    if (previous) return previous.then(() => control(id, action));
    const command = Promise.resolve()
      .then(async () => {
        const job = jobs.get(id);
        if (!job || phase === "stopped") return;
        if (job.kind === "provider" && !transport.available?.(job)) {
          if (action === "remove") {
            await retirePlayback(id);
            forget(id);
          }
          return;
        }
        if (!usable(job)) return;
        if (
          action === "pause" &&
          job.kind === "marmot" &&
          !running.has(id) &&
          job.state !== "active"
        ) {
          if (canReorder(job) || job.intent === "pause")
            patch(job, {
              state: "paused",
              intent: undefined,
              speed: 0,
              verifying: false,
            });
          return;
        }
        patch(job, { intent: action });
        await discovery;
        if (!runningSession()) return;
        await applyControl(id, action, true);
      })
      .finally(() => {
        commands.delete(id);
        pump();
      });
    commands.set(id, command);
    return command;
  }

  function reconcile(verifyFiles = false): Promise<void> {
    if (recovery) {
      if (verifyFiles && !verifyingFiles)
        return recovery.then(() => reconcile(true));
      return recovery;
    }
    if (!eligible() || phase === "stopped" || clearing)
      return Promise.resolve();
    verifyingFiles = verifyFiles;
    const generation = lifecycle;
    const currentSession = () =>
      runningSession() && eligible() && generation === lifecycle;
    const recovering = phase === "recovering";
    if (recovering && !cleaned)
      discovery = Promise.resolve()
        .then(async () => {
          await transport.recover?.(read());
          cleaned = true;
        })
        .finally(() => {
          discovery = undefined;
        });
    recovery = (async () => {
      if (recovering)
        await Promise.allSettled(
          [...running.values()]
            .filter(({ abort }) => abort.signal.aborted)
            .map(({ done }) => done),
        );
      await discovery;
      for (const job of read()) {
        if (!currentSession()) return;
        if (!usable(job) || commands.has(job.id)) continue;
        if (!allowed(job)) {
          await control(job.id, "remove").catch(() => undefined);
        } else if (job.intent) {
          await control(job.id, job.intent).catch(() => undefined);
        } else if (
          job.state === "completed" &&
          job.kind === "http" &&
          !verifyFiles
        ) {
          // An open verifies the local bytes before handing them off. Full
          // library verification belongs to a requested refresh, never to a
          // foreground transition or a queue retry deadline.
          continue;
        } else if (
          !running.has(job.id) &&
          (recovering || job.state === "active" || job.state === "completed")
        ) {
          const state = await transport.status(job).catch(() => undefined);
          if (
            !currentSession() ||
            !usable(job) ||
            jobs.get(job.id) !== job ||
            commands.has(job.id)
          )
            continue;
          if (!state) continue;
          if (state === "ready" && isPending(job) && job.state !== "paused") {
            const total = await transport.retainedSize?.(job).catch(() => null);
            if (
              jobs.get(job.id) !== job ||
              !currentSession() ||
              !usable(job) ||
              !allowed(job) ||
              commands.has(job.id)
            )
              continue;
            finish({ ...job, total: total ?? job.total });
          } else if (job.state === "completed" && state !== "ready") {
            if (state === "integrity")
              patch(job, { state: "failed", issue: "transfer" });
            else if (!inFlight.has(state)) forget(job.id);
          } else {
            if (inFlight.has(state)) {
              // A crash can leave an SDK worker registered. Stop it before a
              // foreground attempt acquires a queue slot.
              await transport.control(job, "pause");
              if (
                !currentSession() ||
                jobs.get(job.id) !== job ||
                commands.has(job.id)
              )
                continue;
            }
            if (job.state === "active")
              patch(job, {
                state: recovered.has(job.id) ? "paused" : "queued",
                speed: 0,
                verifying: false,
                nativeState: undefined,
              });
          }
          recovered.delete(job.id);
        }
      }
      if (currentSession() && phase === "recovering") phase = "ready";
    })()
      .catch(() => undefined)
      .finally(() => {
        recovery = undefined;
        if (phase === "recovering" && eligible() && generation === lifecycle) {
          clearTimeout(timer);
          timer = setTimeout(pump, 3_000);
        } else pump();
      });
    return recovery;
  }

  function resume(id: string) {
    if (phase === "stopped" || clearing || !eligible()) return;
    const previous = commands.get(id);
    if (previous) {
      void previous.then(() => resume(id)).catch(() => undefined);
      return;
    }
    const job = jobs.get(id);
    if (
      !job ||
      job.intent ||
      !allowed(job) ||
      !["paused", "failed", "cancelled"].includes(job.state)
    )
      return;
    patch(job, { state: "queued", issue: undefined, retries: 0, retryAt: 0 });
    pump();
  }

  function canStream(source: DownloadSource) {
    return !!transport.openProgressive && !!transport.canStream?.(source);
  }

  async function openProgressive(source: DownloadSource, signal: AbortSignal) {
    const id = storedId(sourceId(source));
    const result = Promise.withResolvers<
      "active" | "completed" | "unavailable"
    >();
    const abort = () => result.resolve("unavailable");
    const check = () => {
      const job = jobs.get(id);
      if (
        signal.aborted ||
        !job ||
        job.intent ||
        !eligible() ||
        clearing ||
        !usable(job) ||
        !allowed(job) ||
        !canStream(job)
      )
        return abort();
      if (job.state === "completed") return result.resolve("completed");
      if (!transferAvailable(job) || !isPending(job) || job.state === "paused")
        return abort();
      if (job.state === "active")
        queueMicrotask(() => {
          if (running.has(id)) result.resolve("active");
        });
    };
    listeners.add(check);
    signal.addEventListener("abort", abort, { once: true });
    try {
      const job = jobs.get(id);
      if (
        job &&
        canStream(job) &&
        canReorder(job) &&
        eligible() &&
        allowed(job)
      ) {
        playbackPriority.add(id);
        if (job.retryAt > now()) patch(job, { retryAt: 0 });
        const key = contentKey(job);
        for (const [otherId, run] of running) {
          const other = jobs.get(otherId);
          if (
            other &&
            otherId !== id &&
            key &&
            contentKey(other) === key &&
            !other.intent &&
            !other.verifying &&
            !playback.has(otherId)
          ) {
            run.abort.abort();
            patch(other, { state: "queued", speed: 0, nativeState: undefined });
          }
        }
        pump();
      }
      check();
      const state = await result.promise;
      if (state !== "active") return { kind: state } as const;
      const run = running.get(id);
      await run?.started;
      const admitted = jobs.get(id);
      if (admitted?.state === "completed")
        return { kind: "completed" } as const;
      if (
        !run ||
        !admitted ||
        run.abort.signal.aborted ||
        signal.aborted ||
        admitted.intent ||
        !eligible() ||
        !allowed(admitted) ||
        !transferAvailable(admitted)
      )
        return { kind: "unavailable" } as const;
      const read = await transport.openProgressive?.(admitted, signal);
      if (read) {
        if (
          !signal.aborted &&
          !run.abort.signal.aborted &&
          eligible() &&
          allowed(admitted) &&
          transferAvailable(admitted)
        )
          return { kind: "progressive", read } as const;
        await read.release();
      }
      if (jobs.get(id)?.state === "completed")
        return { kind: "completed" } as const;
      if ((await transport.status(admitted)) === "ready") {
        const job = jobs.get(id);
        if (
          job &&
          !job.intent &&
          !signal.aborted &&
          eligible() &&
          allowed(job)
        ) {
          if (job.state !== "completed") finish(job);
          return { kind: "completed" } as const;
        }
      }
      return { kind: "unavailable" } as const;
    } finally {
      listeners.delete(check);
      signal.removeEventListener("abort", abort);
      playbackPriority.delete(id);
    }
  }

  return {
    snapshot: () => snapshot,
    layout: () => layout,
    indicator: () => indicator,
    get: (id: string) => jobs.get(storedId(id)),
    displayId,
    reconcileGroups(resolve: (group: string) => string) {
      stable = resolve;
      aliases.clear();
      for (const job of jobs.values()) {
        const id = displayId(job);
        if (id !== job.id) aliases.set(id, job.id);
      }
      layout = [];
      publish();
    },
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    start() {
      phase = "recovering";
      wasEligible = false;
      sync();
      return () => {
        interrupt(running.keys());
        phase = "stopped";
        clearTimeout(timer);
        clearTimeout(progressTimer);
      };
    },
    accountReady() {
      marmotClosing = false;
      void reconcile();
    },
    sync,
    reconcile: () => reconcile(true),
    setReordering(value: boolean) {
      reordering = value;
      if (!value) pump();
    },
    invalidate(group: string, message: string) {
      for (const job of jobs.values())
        if (
          job.kind === "marmot" &&
          stable(job.target[0]) === stable(group) &&
          job.target[1] === message
        )
          void control(job.id, "remove").catch(() => undefined);
    },
    network(connected: boolean, cellular: boolean) {
      const newlyMetered = connected && cellular && (!online || !metered);
      online = connected;
      metered = cellular;
      if (newlyMetered && eligible() && runningSession()) {
        const admitted = read().filter((job) => running.has(job.id));
        const excess = admitted.filter((job) => !job.verifying).slice(1);
        if (excess.length) interrupt(excess.map(({ id }) => id));
      }
      pump();
    },
    enqueue(source: DownloadSource) {
      if (phase === "stopped" || clearing || !eligible() || !allowed(source))
        return;
      const id = storedId(sourceId(source));
      if (commands.has(id)) return;
      const old = jobs.get(id);
      if (old) {
        if (
          old.kind === "http" &&
          old.artifact === "blossom" &&
          source.kind === "http" &&
          source.artifact === "blossom" &&
          old.state !== "completed"
        ) {
          const urls = [...new Set([...source.urls, ...old.urls])].slice(0, 8);
          const authors = [
            ...new Set([...source.authors, ...old.authors]),
          ].slice(0, 3);
          const expectedSize = !isPending(old)
            ? source.expectedSize
            : old.expectedSize;
          if (
            expectedSize !== old.expectedSize ||
            JSON.stringify(urls) !== JSON.stringify(old.urls) ||
            JSON.stringify(authors) !== JSON.stringify(old.authors)
          )
            save({ ...old, urls, authors, expectedSize });
        }
        if (!isPending(old) && old.state !== "completed") resume(id);
        return;
      }
      save({
        ...source,
        id,
        state: "queued",
        received: 0,
        speed: 0,
        verifying: false,
        retries: 0,
        retryAt: 0,
        order: ++order,
        createdAt: now(),
        changedAt: now(),
      });
      pump();
    },
    async open(id: string, consume: (file: DownloadFile) => Promise<void>) {
      id = storedId(id);
      const job = jobs.get(id);
      if (
        !job ||
        job.state !== "completed" ||
        job.intent ||
        !eligible() ||
        !usable(job) ||
        !allowed(job)
      )
        return;
      await transport.open?.(job, async (file) => {
        if (eligible() && jobs.get(id) === job && usable(job) && allowed(job))
          await consume(file);
      });
    },
    canStream,
    openProgressive,
    holdForPlayback(
      source: DownloadSource,
      retire: () => Promise<void>,
      progressive = false,
    ) {
      const id = storedId(sourceId(source));
      const job = jobs.get(id);
      if (
        !eligible() ||
        clearing ||
        !usable(source) ||
        !allowed(source) ||
        (!job && commands.has(id)) ||
        job?.intent === "remove" ||
        (source.kind !== "marmot" &&
          job?.state !== "completed" &&
          !(progressive && job && !job.intent && canStream(job)))
      )
        return;
      const consumers = playback.get(id) ?? new Set();
      consumers.add(retire);
      playback.set(id, consumers);
      return () => {
        consumers.delete(retire);
        if (!consumers.size) playback.delete(id);
      };
    },
    resume: (id: string) => resume(storedId(id)),
    pause: (id: string) => control(storedId(id), "pause"),
    cancel: (id: string) => control(storedId(id), "cancel"),
    remove: (id: string) => control(storedId(id), "remove"),
    async removeRetainedMarmot(source: MarmotDownload) {
      const id = storedId(sourceId(source));
      if (jobs.has(id)) return control(id, "remove");
      const pending = commands.get(id);
      if (pending) return pending;
      if (!eligible() || !usable(source) || !allowed(source)) return;
      const command = Promise.resolve()
        .then(async () => {
          await retirePlayback(id);
          if (eligible() && usable(source) && allowed(source))
            await transport.control(source, "remove");
        })
        .finally(() => commands.delete(id));
      commands.set(id, command);
      await command;
    },
    reorder(id: string, before: string | undefined) {
      const pending = read().filter(canReorder);
      const from = pending.findIndex((item) => item.id === id);
      if (from < 0 || id === before) return;
      const positions = pending.map((item) => item.order);
      const [item] = pending.splice(from, 1);
      const to =
        before === undefined
          ? pending.length
          : pending.findIndex((row) => row.id === before);
      if (to < 0) return;
      pending.splice(to, 0, item);
      save(
        ...pending.flatMap((row, i) =>
          row.order === positions[i] ? [] : [{ ...row, order: positions[i] }],
        ),
      );
      pump();
    },
    async beforeAccountClose() {
      marmotClosing = true;
      const active = [...running].filter(
        ([id]) => jobs.get(id)?.kind === "marmot",
      );
      for (const [, run] of active) run.abort.abort();
      await Promise.allSettled([
        ...active.map(([, run]) => run.done),
        ...[...commands]
          .filter(([id]) => jobs.get(id)?.kind === "marmot")
          .map(([, command]) => command),
        recovery,
        clearing,
      ]);
    },
    async drain() {
      if (phase !== "stopped") {
        interrupt(running.keys());
        phase = "stopped";
      }
      clearTimeout(timer);
      clearTimeout(progressTimer);
      await Promise.allSettled([
        retirePlayback(),
        ...[...running.values()].map(({ done }) => done),
        ...commands.values(),
        recovery,
        clearing,
      ]);
    },
    clear(clearNative: () => Promise<void>) {
      if (clearing) return clearing;
      clearing = Promise.resolve()
        .then(async () => {
          await retirePlayback();
          await Promise.all(
            read().map((job) =>
              control(job.id, job.kind === "marmot" ? "cancel" : "remove"),
            ),
          );
          if (phase === "stopped") return;
          await clearNative();
          store.clear();
          jobs.clear();
          publish();
        })
        .finally(() => {
          clearing = undefined;
          pump();
        });
      return clearing;
    },
  };
}
export type DownloadManager = ReturnType<typeof createDownloadManager>;
