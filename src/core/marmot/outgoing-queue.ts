import type { ConversationIds } from "./conversation-ids";
import type { MarmotUpload } from "./native";
import { marmotErrorCode } from "./errors";
import {
  outgoingRecord,
  outgoingReplyId,
  type NativeSendStatus,
  type OutgoingInput,
  type OutgoingRecord,
  type StagedOutgoingFile,
} from "./outgoing-types";

type RecordedRequest = OutgoingRecord["request"];
type DisplayRequest =
  | Exclude<RecordedRequest, { kind: "media" | "later" | "location" }>
  | Omit<Extract<RecordedRequest, { kind: "location" }>, "recipients">
  | (Omit<Extract<RecordedRequest, { kind: "media" }>, "files"> & {
      files: { file: Omit<MarmotUpload, "path"> }[];
    })
  | Omit<
      Extract<RecordedRequest, { kind: "later" }>,
      "text" | "body" | "recipients"
    >;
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

function sendErrorCode(reason: unknown) {
  const nativeCode = marmotErrorCode(reason);
  return nativeCode === "NativeFailure" && reason instanceof Error
    ? reason.message
    : nativeCode;
}

// MDK may report a terminal predecessor while the authenticated successor
// is still pending. Membership loss without a ReInit stays terminal.
const groupFailures = new Set([
  "UnknownGroup",
  "NotGroupMember",
  "GroupNotActive",
  "GroupDisbanding",
  "GroupRemoved",
]);
function failureOf(code: string): OutgoingRecord["failure"] {
  if (groupFailures.has(code)) return "unavailable";
  if (code === "UserBlocked") return "blocked";
  if (
    [
      "GroupDisbanded",
      "GroupDeleted",
      "PendingInvitation",
      "MediaNotConfigured",
      "UploadEndpointFailed",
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
      "EventTooLarge",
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
  ids,
  groupAccess,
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
  ids: Pick<ConversationIds, "stable" | "current">;
  groupAccess: (
    group: string,
  ) => Promise<{ id: string; successorStatus?: string | null }>;
  store: {
    load(): OutgoingRecord[];
    save(row: OutgoingRecord, previousToken?: string): void;
    remove(id: string, rejectedToken?: string): void;
    echoId(token: string): string;
  };
  access(
    row: Pick<OutgoingRecord, "peer" | "sourcePeer" | "request">,
    inFlightMedia?: boolean,
  ): "ready" | "wait" | "blocked";
  canEnqueue(
    peer?: string,
    sourcePeer?: string,
    sharedContact?: string,
  ): boolean;
  status(row: OutgoingRecord): Promise<NativeSendStatus>;
  send(
    row: OutgoingRecord,
    signal: AbortSignal,
    progress: (fraction: number) => void,
  ): Promise<string>;
  stage(
    files: MarmotUpload[],
    id: string,
    signal: AbortSignal,
    allowed: () => boolean,
    prepared: (index: number, file: MarmotUpload) => void,
  ): Promise<StagedOutgoingFile[]>;
  cleanup(id: string): void;
  encodeLater(text: string, time: number, createdAt: number): Promise<string>;
  id: () => string;
  now?: () => number;
  random?: () => number;
}) {
  const conversationKey = ids.stable;
  const target = (row: OutgoingRecord) => ({
    ...row,
    group: ids.current(row.group),
  });
  const initial = store
    .load()
    .map((row) => ({ ...row, group: conversationKey(row.group) }));
  let sequence = initial.at(-1)?.sequence ?? 0;
  let retired = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const jobs = new Map(initial.map((row) => [row.id, row]));
  // Local picker paths live only until handoff. Never put them in a sealed
  // request, projected chat text, or the metadata passed to another account.
  const imagePreviews = new Map<string, (string | undefined)[]>();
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
    return presentations.get(conversationKey(group)) ?? empty;
  }

  function observers(group: string) {
    return [...listeners]
      .filter(([key]) => conversationKey(key) === conversationKey(group))
      .flatMap(([, callbacks]) => [...callbacks]);
  }

  function show(group: string, message: OutgoingMessage | null, key: string) {
    if (retired) return;
    group = conversationKey(group);
    if (!message) imagePreviews.delete(key);
    const rows = get(group);
    const previous = rows.findIndex((row) => row.id === key);
    const next = [...rows];
    if (previous !== -1)
      next.splice(previous, 1, ...(message ? [message] : []));
    else if (message) next.unshift(message);
    else return;
    if (next.length) presentations.set(group, next);
    else presentations.delete(group);
    for (const notify of observers(group)) notify();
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
          : request.kind === "location"
            ? { kind: request.kind, body: request.body, reply: request.reply }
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
    const group = conversationKey(row.group);
    if (group !== row.group) row = { ...row, group };
    store.save(row, previousToken);
    jobs.set(row.id, row);
    show(row.group, message(row), row.id);
  }

  function remove(
    row: OutgoingRecord,
    handedOff: boolean,
    rejected = row.failure === "rejected" || row.failure === "refused",
  ) {
    store.remove(row.id, rejected ? row.token : undefined);
    jobs.delete(row.id);
    deferred.delete(row.id);
    show(
      conversationKey(row.group),
      handedOff && observers(row.group).length > 0
        ? message(row, "accepted")
        : null,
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
    const next = {
      ...row,
      group: conversationKey(row.group),
      attempted: preserveAttempt,
      attempts: row.attempts + 1,
      retryAt: now() + Math.round(delay * (0.5 + 0.5 * random())),
    };
    // A status poll changes only the next wake. Avoid resealing and writing
    // large queued media records or rerendering bubbles on every poll.
    if (row.admittedId && jobs.get(row.id)?.admittedId === row.admittedId)
      jobs.set(row.id, next);
    else save(next);
  }

  async function process(original: OutgoingRecord, signal: AbortSignal) {
    let row = original;
    let destination: string | undefined;
    function fail(failure: NonNullable<OutgoingRecord["failure"]>) {
      save({ ...row, failure, attempted: false, retryAt: 0 });
    }
    function reconcile(native: NativeSendStatus) {
      if (retired) return true;
      switch (native.state) {
        case "absent":
          if (!row.admittedId) return false;
          // A retained source may have been deleted or expired since admission.
          // Reusing its token now would submit the message a second time.
          remove(row, false);
          break;
        case "admitted":
          postpone({ ...row, admittedId: native.id }, true, 4_000);
          break;
        case "owned":
          // Only a member-bound send can still be refused during encryption.
          if (row.request.kind === "location" || row.request.kind === "later") {
            postpone({ ...row, admittedId: native.id }, true);
            break;
          }
          remove(row, true);
          break;
        case "completed":
          remove(row, true);
          break;
        case "refused":
        case "rejected":
          fail(native.state);
          break;
      }
      return true;
    }
    async function resolveReceipt() {
      let receipt: NativeSendStatus;
      try {
        receipt = await status(target(row));
      } catch {
        if (!retired && jobs.get(row.id)?.token === row.token)
          postpone(row, true);
        return true;
      }
      return (
        retired || jobs.get(row.id)?.token !== row.token || reconcile(receipt)
      );
    }
    if (row.attempted && (await resolveReceipt())) return;
    try {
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
      const dispatch = target(row);
      destination = dispatch.group;
      const admittedId = await send(dispatch, signal, (progress) => {
        if (!signal.aborted && !retired)
          show(row.group, { ...message(row, "uploading"), progress }, row.id);
      });
      if (retired) return;
      // The token is now durably admitted. Journal its id before any
      // further bridge call, even when MDK no longer has a status on restart.
      row = { ...row, admittedId, retryAt: 0, attempts: 0 };
      save(row);
    } catch (reason) {
      if (retired) return;
      if (row.attempted) {
        if (await resolveReceipt()) return;
        row = { ...row, attempted: false };
      }
      if (signal.aborted || access(row) === "wait") {
        save({ ...row, retryAt: 0 });
        return;
      }
      const code = sendErrorCode(reason);
      if (destination && groupFailures.has(code) && access(row) === "ready") {
        const details = await groupAccess(destination).catch(() => null);
        if (retired || jobs.get(row.id)?.token !== row.token) return;
        if (
          ids.current(row.group) !== destination ||
          (details &&
            (details.id !== destination ||
              details.successorStatus === "awaiting"))
        ) {
          postpone(row, false);
          return;
        }
      }
      const failure = access(row) === "blocked" ? "blocked" : failureOf(code);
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
    for (const { id, control, media } of running.values()) {
      const row = jobs.get(id);
      if (row && access(row, media) !== "ready") control.abort();
    }
    const heads = new Map<string, OutgoingRecord>();
    const receipts = new Map<string, OutgoingRecord>();
    let nextAttempt = Infinity;
    const current = now();
    for (const row of jobs.values()) {
      if (row.failure === "refused") continue;
      // Preserve invocation order up to durable admission. Pending relay
      // publication and receipt checks must not block later submissions.
      if (row.attempted && row.admittedId) {
        if (cancelling.has(row.id) || access(row) === "wait") continue;
        if (deferred.get(row.id) !== row.retryAt && row.retryAt > current)
          nextAttempt = Math.min(nextAttempt, row.retryAt);
        else if (!receipts.has(row.group)) receipts.set(row.group, row);
        continue;
      }
      const previous = heads.get(row.group);
      if (!previous || row.sequence < previous.sequence)
        heads.set(row.group, row);
    }
    for (const entry of staging.values()) {
      const group = conversationKey(entry.group);
      const row = heads.get(group);
      if (row && row.sequence > entry.sequence) heads.delete(group);
    }
    let mediaRunning = [...running.values()].filter(
      ({ media }) => media,
    ).length;
    for (const row of [...heads.values(), ...receipts.values()]) {
      if (running.size >= maxActive) break;
      if (
        [...running.keys()].some((id) => conversationKey(id) === row.group) ||
        cancelling.has(row.id) ||
        row.failure ||
        access(row) === "wait"
      )
        continue;
      const media = !row.admittedId && row.request.kind === "media";
      if (media && mediaRunning >= maxActiveMedia) continue;
      const retryAt = deferred.get(row.id) === row.retryAt ? 0 : row.retryAt;
      if (retryAt > current) {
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

  const requireAccess = (
    peer?: string,
    sourcePeer?: string,
    sharedContact?: string,
  ) => {
    if (retired || !canEnqueue(peer, sourcePeer, sharedContact))
      throw new Error("AccountClosed");
  };

  return {
    get,
    reconcileGroups() {
      if (retired) return;
      const stable = conversationKey;
      for (const row of jobs.values()) {
        const group = stable(row.group);
        if (group === row.group) continue;
        // Preserve queue order, token, audience and any in-flight receipt.
        // A queued request's sealed body and immutable slot IDs do not move.
        jobs.set(row.id, { ...row, group });
      }
      for (const [previous, rows] of presentations) {
        const group = stable(previous);
        if (group === previous) continue;
        presentations.delete(previous);
        const merged = [...rows, ...get(group)].sort(
          (a, b) => b.createdAt - a.createdAt,
        );
        presentations.set(group, merged);
        for (const notify of observers(group)) notify();
      }
      sync(true);
    },
    imagePreview(id: string, index: number) {
      return imagePreviews.get(id)?.[index];
    },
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
        if (observers(group).length) return;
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
      group = conversationKey(group);
      const { peer, sourcePeer, ...request } = input;
      requireAccess(
        peer,
        sourcePeer,
        request.kind === "contact" ? request.publicKey : undefined,
      );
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
      const previews = request.files.map(({ type, path }) =>
        type.startsWith("image/") && path.startsWith("/") ? path : undefined,
      );
      if (previews.some(Boolean)) imagePreviews.set(token, previews);
      const control = new AbortController();
      const previewFiles = request.files.map(({ path: _path, ...file }) => ({
        file,
      }));
      // Android content providers often omit dimensions. Publishing the 4:3
      // placeholder and then correcting it moves the entire bottom-anchored
      // list. Use the local metadata pass before the first paint in that case.
      const unsized = new Set(
        request.files.flatMap((file, index) =>
          !file.dimensions &&
          (file.type.startsWith("image/") || file.type.startsWith("video/"))
            ? [index]
            : [],
        ),
      );
      const row: OutgoingMessage = {
        ...base,
        status: "preparing",
        request: { ...request, files: previewFiles },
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
            (index, { path: _path, ...file }) => {
              if (!unsized.delete(index) || retired || control.signal.aborted)
                return;
              previewFiles[index] = { file };
              if (!unsized.size) show(group, row, token);
            },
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
      if (!unsized.size) show(group, row, token);
      return done;
    },
    retry(group: string, key: string) {
      group = conversationKey(group);
      const row = jobs.get(key);
      if (
        !row ||
        row.group !== group ||
        row.failure === undefined ||
        row.failure === "refused" ||
        cancelling.has(key)
      )
        return;
      requireAccess(
        row.peer,
        row.sourcePeer,
        row.request.kind === "contact" ? row.request.publicKey : undefined,
      );
      const token = row.failure === "rejected" ? id() : row.token;
      save(
        {
          ...row,
          token,
          failure: undefined,
          admittedId: undefined,
          retryAt: 0,
          attempts: 0,
        },
        token !== row.token ? row.token : undefined,
      );
      sync();
    },
    async cancel(group: string, key: string) {
      group = conversationKey(group);
      const preparing = staging.get(key);
      if (preparing && conversationKey(preparing.group) === group) {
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
        const active = [...running.values()].find((entry) => entry.id === key);
        if (active?.id === key) {
          active.control.abort();
          await active.done;
        }
        row = jobs.get(key);
        if (!row || retired) return false;
        requireAccess();
        const state = row.attempted
          ? (await status(target(row))).state
          : "absent";
        if (retired) return false;
        if (
          state === "admitted" ||
          (state === "owned" &&
            (row.request.kind === "location" || row.request.kind === "later"))
        )
          return false;
        if (state === "owned" || state === "completed") {
          remove(row, true);
          return false;
        }
        remove(
          row,
          false,
          row.failure === "rejected" ||
            row.failure === "refused" ||
            state === "rejected" ||
            state === "refused",
        );
        return true;
      } finally {
        cancelling.delete(key);
        sync();
      }
    },
    reconcile(group: string, echoes: ReadonlyMap<string, string | null>) {
      for (const row of get(group)) {
        if (!echoes.has(row.token)) continue;
        if (row.status === "accepted") {
          if (row.request.kind === "media" && !echoes.get(row.token)) continue;
          show(group, null, row.id);
          continue;
        }
        const job = jobs.get(row.id);
        if (
          job?.attempted &&
          job.admittedId &&
          job.token === row.token &&
          echoes.get(job.token) === job.admittedId &&
          !cancelling.has(job.id)
        ) {
          // A confirmed timeline echo can settle a receipt before the next
          // status query. A pending or failed projection proves no delivery.
          remove(job, false);
        }
      }
    },
    async retire() {
      retired = true;
      clearTimeout(timer);
      for (const entry of staging.values()) entry.control.abort();
      for (const entry of running.values()) entry.control.abort();
      jobs.clear();
      imagePreviews.clear();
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
