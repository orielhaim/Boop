import type { MarmotUpload } from "./native";
import { marmotErrorCode } from "./errors";
import {
  outgoingRecord,
  outgoingReplyId,
  type OutgoingInput,
  type OutgoingRecord,
  type StagedOutgoingFile,
} from "./outgoing-types";

export type NativeSendStatus = "absent" | "admitted" | "owned" | "rejected";
type RecordedRequest = OutgoingRecord["request"];
type DisplayRequest =
  | Exclude<RecordedRequest, { kind: "media" | "later" }>
  | (Omit<Extract<RecordedRequest, { kind: "media" }>, "files"> & {
      files: { file: Omit<MarmotUpload, "path"> }[];
    })
  | Omit<Extract<RecordedRequest, { kind: "later" }>, "text" | "body">;
export type OutgoingMessage = Pick<
  OutgoingRecord,
  "id" | "token" | "createdAt" | "peer" | "sourcePeer" | "attempted"
> & {
  request: DisplayRequest;
  status:
    "preparing" | "queued" | "uploading" | "sending" | "accepted" | "failed";
  progress?: number;
  failure?: OutgoingRecord["failure"];
};

const empty: readonly OutgoingMessage[] = [];
const maxActive = 3;
const maxActiveMedia = 2;

function failureOf(reason: unknown): OutgoingRecord["failure"] {
  const nativeCode = marmotErrorCode(reason);
  const code =
    nativeCode === "NativeFailure" && reason instanceof Error
      ? reason.message
      : nativeCode;
  if (code === "UserBlocked") return "blocked";
  if (
    [
      "UnknownGroup",
      "NotGroupMember",
      "GroupNotActive",
      "GroupDisbanded",
      "GroupDeleted",
      "GroupRemoved",
      "PendingInvitation",
      "MediaNotConfigured",
      "MediaDraftPending",
      "configuration",
      "authorization",
      "forbidden",
      "payment",
    ].includes(code)
  )
    return "unavailable";
  if (
    [
      "InvalidMediaPath",
      "InvalidOutgoingFile",
      "InvalidApplicationEvent",
      "InvalidAppMessagePayload",
      "InvalidMessageDraft",
      "InvalidEncryptedMedia",
      "InvalidMediaReference",
      "invalid-message",
      "unlock-time",
      "size",
      "format",
      "descriptor",
    ].includes(code)
  )
    return "invalid";
}

export function createOutgoingQueue({
  store,
  access,
  canEnqueue,
  status,
  send,
  stage,
  cleanup,
  encodeLater,
  id,
  now = Date.now,
  random = Math.random,
}: {
  store: {
    load(): OutgoingRecord[];
    save(row: OutgoingRecord, previousToken?: string): void;
    remove(id: string, rejectedToken?: string): void;
    echoId(token: string): string;
  };
  access(
    row: Pick<OutgoingRecord, "peer" | "sourcePeer" | "request">,
  ): "ready" | "wait" | "blocked";
  canEnqueue(peer?: string, sourcePeer?: string): boolean;
  status(row: OutgoingRecord): Promise<NativeSendStatus>;
  send(
    row: OutgoingRecord,
    signal: AbortSignal,
    progress: (fraction: number) => void,
  ): Promise<unknown>;
  stage(
    files: MarmotUpload[],
    id: string,
    signal: AbortSignal,
    allowed: () => boolean,
  ): Promise<StagedOutgoingFile[]>;
  cleanup(id: string): void;
  encodeLater(text: string, time: number, createdAt: number): Promise<string>;
  id: () => string;
  now?: () => number;
  random?: () => number;
}) {
  const initial = store.load();
  let sequence = initial.at(-1)?.sequence ?? 0;
  let retired = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const jobs = new Map(initial.map((row) => [row.id, row]));
  const presentations = new Map<string, readonly OutgoingMessage[]>();
  const listeners = new Map<string, Set<() => void>>();
  const running = new Map<
    string,
    {
      id: string;
      control: AbortController;
      done: Promise<void>;
      media: boolean;
    }
  >();
  const staging = new Map<
    string,
    {
      group: string;
      sequence: number;
      control: AbortController;
      done: Promise<string>;
    }
  >();
  const stagingLanes: Promise<unknown>[] = [
    Promise.resolve(),
    Promise.resolve(),
  ];
  let nextStagingLane = 0;
  const cancelling = new Set<string>();
  const deferred = new Map<string, number>();

  function get(group: string) {
    return presentations.get(group) ?? empty;
  }

  function show(group: string, message: OutgoingMessage | null, key: string) {
    if (retired) return;
    const rows = get(group);
    const previous = rows.findIndex((row) => row.id === key);
    const next = [...rows];
    if (previous !== -1)
      next.splice(previous, 1, ...(message ? [message] : []));
    else if (message) next.unshift(message);
    else return;
    if (next.length) presentations.set(group, next);
    else presentations.delete(group);
    for (const notify of listeners.get(group) ?? []) notify();
  }

  function message(
    row: OutgoingRecord,
    state?: OutgoingMessage["status"],
  ): OutgoingMessage {
    const {
      id,
      token,
      createdAt,
      peer,
      sourcePeer,
      attempted,
      failure,
      request,
    } = row;
    const display =
      request.kind === "media"
        ? { ...request, files: request.files.map(({ file }) => ({ file })) }
        : request.kind === "later"
          ? {
              kind: request.kind,
              requestedAt: request.requestedAt,
              reply: request.reply,
            }
          : request;
    return {
      id,
      token,
      createdAt,
      peer,
      sourcePeer,
      attempted,
      failure,
      request: display,
      status:
        state ??
        (row.failure ? "failed" : row.attempted ? "sending" : "queued"),
    };
  }

  for (const row of initial) show(row.group, message(row), row.id);

  function save(row: OutgoingRecord, previousToken?: string) {
    store.save(row, previousToken);
    jobs.set(row.id, row);
    show(row.group, message(row), row.id);
  }

  function remove(
    row: OutgoingRecord,
    handedOff: boolean,
    rejected = row.failure === "rejected",
  ) {
    store.remove(row.id, rejected ? row.token : undefined);
    jobs.delete(row.id);
    deferred.delete(row.id);
    show(
      row.group,
      handedOff && listeners.has(row.group) ? message(row, "accepted") : null,
      row.id,
    );
    if (row.request.kind === "media") cleanFiles(row.id);
  }

  function cleanFiles(id: string) {
    try {
      cleanup(id);
    } catch {
      // The next account activation sweeps encrypted files without live rows.
    }
  }

  function postpone(
    row: OutgoingRecord,
    preserveAttempt: boolean,
    ceiling = 60_000,
  ) {
    const delay = Math.min(ceiling, 1_000 * 2 ** Math.min(row.attempts, 6));
    save({
      ...row,
      attempted: preserveAttempt,
      attempts: row.attempts + 1,
      retryAt: now() + Math.round(delay * (0.5 + 0.5 * random())),
    });
  }

  async function process(original: OutgoingRecord, signal: AbortSignal) {
    let row = original;
    function fail(failure: NonNullable<OutgoingRecord["failure"]>) {
      save({ ...row, failure, attempted: false, retryAt: 0 });
    }
    function reconcile(native: NativeSendStatus) {
      if (retired) return true;
      if (native === "owned") remove(row, true);
      else if (native === "rejected") fail("rejected");
      else if (native === "admitted") postpone(row, true, 4_000);
      return native !== "absent";
    }
    try {
      if (row.attempted && reconcile(await status(row))) return;
      signal.throwIfAborted();
      const permission = access(row);
      if (permission === "blocked") return fail("blocked");
      if (permission === "wait") return;
      if (row.request.kind === "later" && !row.request.body) {
        const body = await encodeLater(
          row.request.text,
          row.request.requestedAt,
          row.createdAt,
        );
        signal.throwIfAborted();
        row = { ...row, request: { ...row.request, body } };
        save(row);
      }
      if (access(row) !== "ready") return;
      row = { ...row, attempted: true };
      save(row);
      const media = row.request.kind === "media";
      if (media) show(row.group, message(row, "uploading"), row.id);
      await send(row, signal, (progress) => {
        if (!signal.aborted && !retired)
          show(row.group, { ...message(row, "uploading"), progress }, row.id);
      });
      if (!retired && !reconcile(await status(row))) postpone(row, true);
    } catch (reason) {
      if (retired) return;
      if (row.attempted) {
        try {
          if (reconcile(await status(row))) return;
          row = { ...row, attempted: false };
        } catch {
          if (retired) return;
          postpone(row, true);
          return;
        }
      }
      if (signal.aborted || access(row) === "wait") {
        save({ ...row, retryAt: 0 });
        return;
      }
      const failure = access(row) === "blocked" ? "blocked" : failureOf(reason);
      if (failure) fail(failure);
      else postpone(row, false);
    }
  }

  function sync(force = false) {
    if (retired) return;
    clearTimeout(timer);
    if (force) {
      for (const row of jobs.values())
        if (row.retryAt) deferred.set(row.id, row.retryAt);
    }
    for (const { id, control } of running.values()) {
      const row = jobs.get(id);
      if (row && access(row) !== "ready") control.abort();
    }
    const heads = new Map<string, OutgoingRecord>();
    for (const row of jobs.values()) {
      const previous = heads.get(row.group);
      if (!previous || row.sequence < previous.sequence)
        heads.set(row.group, row);
    }
    for (const entry of staging.values()) {
      const row = heads.get(entry.group);
      if (row && row.sequence > entry.sequence) heads.delete(entry.group);
    }
    let nextAttempt = Infinity;
    let mediaRunning = [...running.values()].filter(
      ({ media }) => media,
    ).length;
    for (const row of heads.values()) {
      if (running.size >= maxActive) break;
      if (
        running.has(row.group) ||
        cancelling.has(row.id) ||
        row.failure ||
        access(row) === "wait"
      )
        continue;
      const media = row.request.kind === "media";
      if (media && mediaRunning >= maxActiveMedia) continue;
      const retryAt = deferred.get(row.id) === row.retryAt ? 0 : row.retryAt;
      if (retryAt > now()) {
        nextAttempt = Math.min(nextAttempt, retryAt);
        continue;
      }
      deferred.delete(row.id);
      const control = new AbortController();
      const done = Promise.resolve()
        .then(() => process(row, control.signal))
        .catch(() => {
          // A failed database write must not cause a second immediate dispatch.
          if (!retired && jobs.has(row.id)) {
            const saved = jobs.get(row.id);
            if (saved) jobs.set(row.id, { ...saved, retryAt: now() + 60_000 });
          }
        })
        .finally(() => {
          running.delete(row.group);
          sync();
        });
      running.set(row.group, { id: row.id, control, done, media });
      if (media) mediaRunning++;
    }
    if (nextAttempt !== Infinity)
      timer = setTimeout(sync, Math.max(0, nextAttempt - now()));
  }

  const requireAccess = (peer?: string, sourcePeer?: string) => {
    if (retired || !canEnqueue(peer, sourcePeer))
      throw new Error("AccountClosed");
  };

  return {
    get,
    // Saving a native draft and persisting a send are separate operations.
    // After a restart, inspect the private request without exposing a time-
    // locked message's plaintext or ciphertext in the presentation snapshot.
    hasSubmittedDraft(group: string, draft: string, reply: string | null) {
      const text = draft.trim();
      if (!text) return false;
      return get(group).some((message) => {
        if (message.status === "failed") return false;
        const request =
          message.request.kind === "later"
            ? jobs.get(message.id)?.request
            : message.request;
        return (
          (request?.kind === "text" || request?.kind === "later") &&
          request.text === text &&
          outgoingReplyId(request.reply) === reply
        );
      });
    },
    echoId: store.echoId,
    subscribe(group: string, notify: () => void) {
      const groupListeners = listeners.get(group) ?? new Set();
      listeners.set(group, groupListeners);
      groupListeners.add(notify);
      return () => {
        groupListeners.delete(notify);
        if (groupListeners.size) return;
        listeners.delete(group);
        for (const row of get(group))
          if (row.status === "accepted") show(group, null, row.id);
      };
    },
    storedMedia: () =>
      new Set(
        [...jobs.values()]
          .filter((row) => row.request.kind === "media")
          .map((row) => row.id),
      ),
    sync,
    enqueue(group: string, input: OutgoingInput): Promise<string> {
      const { peer, sourcePeer, ...request } = input;
      requireAccess(peer, sourcePeer);
      const token = id();
      if (jobs.has(token) || staging.has(token))
        throw new Error("Outgoing operation has already been used");
      const base = {
        id: token,
        token,
        group,
        sequence: ++sequence,
        createdAt: now(),
        peer,
        sourcePeer,
        attempted: false,
        retryAt: 0,
        attempts: 0,
      };
      if (request.kind !== "media") {
        save(outgoingRecord.parse({ ...base, request }));
        sync();
        return Promise.resolve(token);
      }
      const control = new AbortController();
      const row: OutgoingMessage = {
        ...base,
        status: "preparing",
        request: {
          ...request,
          files: request.files.map(({ path: _path, ...file }) => ({ file })),
        },
      };
      const lane = nextStagingLane++ % stagingLanes.length;
      const done = Promise.resolve(stagingLanes[lane]).then(async () => {
        try {
          control.signal.throwIfAborted();
          requireAccess(peer, sourcePeer);
          const files = await stage(
            request.files,
            token,
            control.signal,
            () => !retired && canEnqueue(peer, sourcePeer),
          );
          control.signal.throwIfAborted();
          requireAccess(peer, sourcePeer);
          save(
            outgoingRecord.parse({ ...base, request: { ...request, files } }),
          );
          return token;
        } catch (reason) {
          cleanFiles(token);
          show(group, null, token);
          throw reason;
        } finally {
          staging.delete(token);
          sync();
        }
      });
      stagingLanes[lane] = done.catch(() => undefined);
      staging.set(token, { group, sequence: base.sequence, control, done });
      show(group, row, token);
      return done;
    },
    retry(group: string, key: string) {
      const row = jobs.get(key);
      if (
        !row ||
        row.group !== group ||
        row.failure === undefined ||
        cancelling.has(key)
      )
        return;
      requireAccess(row.peer, row.sourcePeer);
      const token = row.failure === "rejected" ? id() : row.token;
      save(
        {
          ...row,
          token,
          failure: undefined,
          retryAt: 0,
          attempts: 0,
        },
        token !== row.token ? row.token : undefined,
      );
      sync();
    },
    async cancel(group: string, key: string) {
      const preparing = staging.get(key);
      if (preparing?.group === group) {
        preparing.control.abort();
        show(group, null, key);
        await preparing.done.catch(() => undefined);
        return true;
      }
      let row = jobs.get(key);
      if (!row || row.group !== group || cancelling.has(key)) return false;
      requireAccess();
      cancelling.add(key);
      try {
        const active = running.get(group);
        if (active?.id === key) {
          active.control.abort();
          await active.done;
        }
        row = jobs.get(key);
        if (!row || retired) return false;
        requireAccess();
        const native = row.attempted ? await status(row) : "absent";
        if (row.attempted) {
          if (native === "owned" || native === "admitted") {
            if (!retired && native === "owned") remove(row, true);
            return false;
          }
        }
        if (retired) return false;
        remove(row, false, row.failure === "rejected" || native === "rejected");
        return true;
      } finally {
        cancelling.delete(key);
        sync();
      }
    },
    reconcile(group: string, tokens: ReadonlySet<string>) {
      for (const row of get(group))
        if (row.status === "accepted" && tokens.has(row.token))
          show(group, null, row.id);
    },
    async retire() {
      retired = true;
      clearTimeout(timer);
      for (const entry of staging.values()) entry.control.abort();
      for (const entry of running.values()) entry.control.abort();
      jobs.clear();
      presentations.clear();
      for (const group of listeners.values())
        for (const notify of group) notify();
      listeners.clear();
      await Promise.allSettled(
        [...running.values(), ...staging.values()].map(({ done }) => done),
      );
    },
  };
}
