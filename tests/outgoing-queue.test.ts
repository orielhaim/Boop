import { createConversationIds } from "@/core/marmot/conversation-ids";
import { Database } from "bun:sqlite";
import { afterEach, expect, test } from "bun:test";
import { randomBytes, randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { drizzle } from "drizzle-orm/bun-sqlite";
import { migrate } from "drizzle-orm/bun-sqlite/migrator";
import { createOutgoingQueue } from "@/core/marmot/outgoing-queue";
import {
  recipientAccounts,
  submissionTags,
  type NativeSendStatus,
  type OutgoingRecord,
} from "@/core/marmot/outgoing-types";
import {
  outgoingMessageStore,
  purgeOutgoingMessages,
} from "@/db/outgoing-messages";
import * as schema from "@/db/schema";

const alpha = "a".repeat(64);
const beta = "b".repeat(64);
const gamma = "c".repeat(64);
const databases: Database[] = [];
const queues: ReturnType<typeof createOutgoingQueue>[] = [];

afterEach(async () => {
  await Promise.all(queues.splice(0).map((queue) => queue.retire()));
  for (const sqlite of databases.splice(0)) sqlite.close();
});

const text = (body: string) => ({
  kind: "text" as const,
  text: body,
  reply: null,
});
const image = {
  path: "/tmp/original.jpg",
  name: "Original.jpg",
  type: "image/jpeg",
};
const staged = {
  file: { name: image.name, type: image.type },
  size: 120_000_000,
  key: "e".repeat(64),
};

function fixture(
  overrides: Partial<Parameters<typeof createOutgoingQueue>[0]> = {},
) {
  const sqlite = new Database(":memory:");
  databases.push(sqlite);
  const db = drizzle(sqlite, { schema });
  migrate(db, { migrationsFolder: "src/db/migrations" });
  const key = randomBytes(32);
  const store = outgoingMessageStore(db, "active-account", key, randomBytes);
  const admitted = new Map<string, NativeSendStatus>();
  const calls: OutgoingRecord[] = [];
  const removed: string[] = [];
  const permission = { online: true, unlocked: true };

  function open(
    extra: Partial<Parameters<typeof createOutgoingQueue>[0]> = {},
  ) {
    const queue = createOutgoingQueue({
      ids: createConversationIds(),
      groupAccess: async (id) => ({ id }),
      store,
      access: () =>
        permission.online && permission.unlocked ? "ready" : "wait",
      canEnqueue: () => permission.unlocked,
      status: async ({ token }) => admitted.get(token) ?? { state: "absent" },
      send: async (row) => {
        calls.push(row);
        admitted.set(
          row.token,
          row.request.kind === "later" || row.request.kind === "location"
            ? { state: "completed" }
            : { state: "owned", id: row.id },
        );
        return row.id;
      },
      stage: async () => [staged],
      cleanup: (id) => {
        removed.push(id);
      },
      encodeLater: async () => "sealed-time-lock-body",
      id: randomUUID,
      random: () => 0,
      ...overrides,
      ...extra,
    });
    queues.push(queue);
    return queue;
  }
  return { sqlite, db, store, key, calls, removed, admitted, permission, open };
}

async function until(check: () => boolean) {
  for (let attempt = 0; attempt < 100 && !check(); attempt++)
    await Bun.sleep(2);
  expect(check()).toBe(true);
}

test("offline sends are sealed in the migrated account SQLite database and resume in order after restart", async () => {
  const f = fixture();
  f.permission.online = false;
  let queue = f.open();
  const first = await queue.enqueue(alpha, text("private identical message"));
  const second = await queue.enqueue(alpha, text("private identical message"));
  const third = await queue.enqueue(alpha, { ...text("reply"), reply: gamma });
  expect(queue.get(alpha).map(({ id, status }) => [id, status])).toEqual([
    [third, "queued"],
    [second, "queued"],
    [first, "queued"],
  ]);
  expect(f.calls).toHaveLength(0);
  expect(
    JSON.stringify(f.sqlite.query("SELECT * FROM outgoing_messages").all()),
  ).not.toContain("private identical message");
  expect(f.sqlite.query("PRAGMA user_version").values()).toEqual([[7]]);
  expect(() =>
    outgoingMessageStore(f.db, "other-account", f.key, randomBytes).load(),
  ).toThrow();
  await queue.retire();
  queue = f.open();
  const unsubscribe = queue.subscribe(alpha, () => undefined);
  expect(queue.get(alpha).map((row) => row.id)).toEqual([third, second, first]);
  f.permission.online = true;
  queue.sync(true);
  await until(() => f.store.load().length === 0);
  expect(f.calls.map(({ id }) => id)).toEqual([first, second, third]);
  expect(f.calls[2]?.request).toEqual({
    kind: "text",
    text: "reply",
    reply: gamma,
  });
  expect(queue.get(alpha).map(({ status }) => status)).toEqual([
    "accepted",
    "accepted",
    "accepted",
  ]);
  queue.reconcile(alpha, new Map([first, second, third].map((id) => [id, id])));
  expect(queue.get(alpha)).toEqual([]);
  unsubscribe();
});

test("contact shares resume offline using only the public identity and the same token", async () => {
  const f = fixture();
  f.permission.online = false;
  let queue = f.open();
  const publicKey =
    "79be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798";
  const input = {
    kind: "contact" as const,
    publicKey,
    reply: gamma,
    name: "My private nickname",
    localAvatarFile: "private.jpg",
    favorite: true,
  };
  const id = await queue.enqueue(alpha, input);
  expect(queue.get(alpha)[0].request).toEqual({
    kind: "contact",
    publicKey,
    reply: gamma,
  });
  expect(() =>
    queue.enqueue(alpha, { ...input, publicKey: "0".repeat(64) }),
  ).toThrow();
  expect(
    JSON.stringify(f.sqlite.query("SELECT * FROM outgoing_messages").all()),
  ).not.toContain(publicKey);
  await queue.retire();
  queue = f.open();
  expect(queue.get(alpha)[0]).toMatchObject({
    id,
    token: id,
    status: "queued",
  });
  f.permission.online = true;
  queue.sync(true);
  await until(() => !f.store.load().length);
  expect(f.calls).toHaveLength(1);
  expect(f.calls[0]).toMatchObject({
    id,
    token: id,
    request: { publicKey, reply: gamma },
  });
  expect(JSON.stringify(f.calls)).not.toContain("private");
});

test("a pending photo retains its in-memory source through the pending echo and discards it on handoff", async () => {
  const f = fixture();
  f.permission.online = false;
  const queue = f.open();
  const stop = queue.subscribe(alpha, () => {});
  const creating = queue.enqueue(alpha, {
    kind: "media",
    files: [{ ...image, dimensions: "1200x1200" }],
    reply: null,
    caption: null,
  });
  const pending = queue.get(alpha)[0];
  expect(queue.imagePreview(pending.id, 0)).toBe(image.path);
  expect(JSON.stringify(pending)).not.toContain(image.path);
  const token = await creating;
  expect(JSON.stringify(f.store.load())).not.toContain(image.path);
  f.permission.online = true;
  queue.sync(true);
  await until(() => queue.get(alpha)[0]?.status === "accepted");
  queue.reconcile(alpha, new Map([[token, null]]));
  expect(queue.imagePreview(token, 0)).toBe(image.path);
  queue.reconcile(alpha, new Map([[token, "delivered"]]));
  expect(queue.imagePreview(token, 0)).toBeUndefined();
  stop();
});

test("the first shared-photo bubble has its measured size even when Android supplies only a URI", async () => {
  const hold = Promise.withResolvers<void>();
  const f = fixture({
    stage: async (files, _, signal, allowed, prepared) => {
      const sized = { ...files[0], dimensions: "1080x1920" };
      if (allowed() && !signal.aborted) prepared(0, sized);
      await hold.promise;
      return [
        { ...staged, file: { ...staged.file, dimensions: sized.dimensions } },
      ];
    },
  });
  f.permission.online = false;
  const q = f.open();
  const sizes: (string | undefined)[] = [];
  const stop = q.subscribe(alpha, () => {
    const row = q.get(alpha)[0]?.request;
    if (row?.kind === "media") sizes.push(row.files[0].file.dimensions);
  });
  const enqueued = q.enqueue(alpha, {
    kind: "media",
    files: [image],
    caption: null,
    reply: null,
  });
  expect(sizes).toEqual([]);
  await until(() => sizes.length > 0);
  hold.resolve();
  await enqueued;
  expect(sizes).toEqual(["1080x1920", "1080x1920"]);
  stop();
});

test("an explicitly started media upload can finish across an app switch but cannot survive a lock", async () => {
  let active = true;
  let locked = false;
  let running: AbortSignal | undefined;
  const f = fixture({
    access: (_, continuing) =>
      !locked && (active || continuing) ? "ready" : "wait",
    send: async (row, signal) => {
      running = signal;
      await new Promise<void>((resolve) =>
        signal.addEventListener("abort", () => resolve()),
      );
      signal.throwIfAborted();
      return row.id;
    },
  });
  const q = f.open();
  await q.enqueue(alpha, {
    kind: "media",
    files: [image],
    reply: null,
    caption: null,
  });
  await until(() => !!running);
  active = false;
  q.sync();
  expect(running?.aborted).toBeFalse();
  locked = true;
  q.sync();
  expect(running?.aborted).toBeTrue();
  await until(() => q.get(alpha)[0]?.status === "queued");
});

test("an unfinished media stage holds its conversation while another chat makes progress", async () => {
  const prepared = Promise.withResolvers<(typeof staged)[]>();
  const f = fixture({ stage: () => prepared.promise });
  const queue = f.open();
  const attachment = queue.enqueue(alpha, {
    kind: "media",
    files: [image],
    caption: "large",
    reply: null,
  });
  const followup = await queue.enqueue(alpha, text("after the attachment"));
  const other = await queue.enqueue(beta, text("independent"));
  await until(() => f.calls.length === 1);
  expect(f.calls.map(({ id }) => id)).toEqual([other]);
  prepared.resolve([staged]);
  const file = await attachment;
  await until(() => f.store.load().length === 0);
  expect(f.calls.map(({ id }) => id)).toEqual([other, file, followup]);
  expect(f.calls[1]?.request).toEqual({
    kind: "media",
    files: [staged],
    caption: "large",
    reply: null,
  });
  expect(f.removed).toEqual([file]);
});

test("interrupted uploads restart from staged data, and an uncertain acknowledgment never resubmits an owned token", async () => {
  let receiptsAvailable = false;
  let uploaded = false;
  let invocations = 0;
  const f = fixture();
  const sent = Promise.withResolvers<void>();
  let queue = f.open({
    status: async ({ token }) => {
      if (!receiptsAvailable) throw new Error("native bridge disconnected");
      return f.admitted.get(token) ?? { state: "absent" };
    },
    send: async (row, signal) => {
      invocations++;
      return new Promise<never>((_resolve, reject) =>
        signal.addEventListener("abort", () => reject(signal.reason), {
          once: true,
        }),
      );
    },
  });
  const id = await queue.enqueue(alpha, {
    kind: "media",
    files: [image],
    caption: null,
    reply: null,
  });
  await until(() => invocations === 1);
  await queue.retire();
  expect(f.store.load()[0]?.request).toEqual({
    kind: "media",
    files: [staged],
    caption: null,
    reply: null,
  });
  receiptsAvailable = true;
  queue = f.open({
    status: async ({ token }) => {
      if (!receiptsAvailable) throw new Error("native bridge disconnected");
      return f.admitted.get(token) ?? { state: "absent" };
    },
    send: async ({ token, request }) => {
      invocations++;
      uploaded =
        request.kind === "media" && request.files[0]?.key === staged.key;
      f.admitted.set(token, { state: "owned", id: token });
      receiptsAvailable = false;
      sent.resolve();
      throw new Error("acknowledgment dropped");
    },
  });
  queue.sync();
  await sent.promise;
  await until(() => f.store.load()[0]?.attempts === 1);
  expect(f.store.load()[0]).toMatchObject({ id, token: id, attempted: true });
  await queue.retire();
  receiptsAvailable = true;
  queue = f.open();
  queue.sync(true);
  await until(() => f.store.load().length === 0);
  expect(uploaded).toBe(true);
  expect(invocations).toBe(2);
  expect(f.calls).toHaveLength(0);
  expect(f.removed).toEqual([id]);
});

test("durable admission frees the next send, only confirmed rejection replaces the first token", async () => {
  const f = fixture();
  const queue = f.open({
    send: async (row) => {
      f.calls.push(row);
      f.admitted.set(row.token, {
        state: f.calls.length === 1 ? "admitted" : "owned",
        id: row.id,
      });
      return row.id;
    },
  });
  const id = await queue.enqueue(alpha, text("first"));
  const second = await queue.enqueue(alpha, text("next"));
  await until(() => f.calls.length === 2 && f.store.load().length === 1);
  expect(await queue.cancel(alpha, id)).toBe(false);
  f.admitted.set(id, { state: "rejected" });
  queue.sync(true);
  await until(() =>
    queue.get(alpha).some((row) => row.id === id && row.status === "failed"),
  );
  expect(f.calls.map((row) => row.id)).toEqual([id, second]);
  queue.retry(alpha, id);
  await until(() => f.store.load().length === 0);
  expect(f.calls.map((row) => row.id)).toEqual([id, second, id]);
  expect(f.calls[2]?.token).not.toBe(id);
  const retried = f.calls[2]?.token ?? "";
  expect(queue.echoId(id)).toBe("");
  expect(queue.echoId(retried)).toBe(id);
  expect(
    outgoingMessageStore(f.db, "active-account", f.key, randomBytes).echoId(
      retried,
    ),
  ).toBe(id);
});

test("offline cancellations are durable and locked accounts do not dispatch on a reconnect", async () => {
  const f = fixture();
  f.permission.online = false;
  const queue = f.open();
  const id = await queue.enqueue(alpha, text("cancel me"));
  const kept = await queue.enqueue(alpha, text("keep me"));
  expect(await queue.cancel(alpha, id)).toBe(true);
  expect(f.store.load().map((row) => row.id)).toEqual([kept]);
  f.permission.unlocked = false;
  f.permission.online = true;
  queue.sync(true);
  expect(() => queue.enqueue(alpha, text("locked"))).toThrow();
  expect(f.calls).toHaveLength(0);
  f.permission.unlocked = true;
  queue.sync();
  await until(() => f.store.load().length === 0);
  expect(f.calls.map((row) => row.id)).toEqual([kept]);
});

test("a cancellation racing an upload only clears the message when native admission is absent", async () => {
  let uploads = 0;
  const f = fixture();
  const queue = f.open({
    send: async (row, signal) => {
      uploads++;
      await new Promise<void>((resolve) =>
        signal.addEventListener("abort", () => resolve(), { once: true }),
      );
      if (row.group === beta)
        f.admitted.set(row.token, { state: "owned", id: row.id });
      throw new Error("upload interrupted");
    },
  });
  const media = {
    kind: "media" as const,
    files: [image],
    caption: null,
    reply: null,
  };
  const first = await queue.enqueue(alpha, media);
  const second = await queue.enqueue(beta, media);
  await until(() => uploads === 2);
  expect(await queue.cancel(alpha, first)).toBe(true);
  expect(await queue.cancel(beta, second)).toBe(false);
  expect(f.store.load()).toEqual([]);
  expect(f.admitted.has(first)).toBe(false);
  expect(f.admitted.get(second)?.state).toBe("owned");
});

test("switching accounts preserves each queue and unlink cleanup purges only its owner", async () => {
  const a = fixture();
  const b = fixture();
  a.permission.online = false;
  b.permission.online = false;
  const original = a.open();
  const id = await original.enqueue(alpha, text("first account"));
  await original.retire();
  const replacement = b.open();
  expect(replacement.get(alpha)).toEqual([]);
  const other = await replacement.enqueue(alpha, text("second account"));
  expect(a.store.load().map((row) => row.id)).toEqual([id]);
  await replacement.retire();
  purgeOutgoingMessages(b.db);
  expect(b.store.load()).toEqual([]);
  expect(a.store.load().map((row) => row.id)).toEqual([id]);
  expect(other).not.toBe(id);
});

test("retryable delivery errors persist a backoff and permission changes prevent another attempt", async () => {
  let now = 1000;
  let blocked = false;
  let attempts = 0;
  const f = fixture({
    now: () => now,
    access: ({ sourcePeer }) =>
      blocked && sourcePeer === beta ? "blocked" : "ready",
    send: async (row) => {
      if (!row.sourcePeer) {
        f.admitted.set(row.token, { state: "owned", id: row.id });
        return row.id;
      }
      attempts++;
      throw { code: "AccountWorkerBusy" };
    },
  });
  const q = f.open();
  const id = await q.enqueue(alpha, { ...text("forwarded"), sourcePeer: beta });
  await until(() => f.store.load()[0]?.retryAt === 1500);
  q.sync();
  expect(attempts).toBe(1);
  now = 1500;
  q.sync();
  await until(() => f.store.load()[0]?.retryAt === 2500);
  blocked = true;
  q.sync(true);
  await until(() => q.get(alpha)[0]?.status === "failed");
  expect(f.store.load()[0]).toMatchObject({ id, failure: "blocked" });
  expect(attempts).toBe(2);
  const followup = await q.enqueue(alpha, text("still allowed"));
  expect(await q.cancel(alpha, id)).toBe(true);
  await until(() => f.admitted.get(followup)?.state === "owned");
});

test("exhausting MDK upload retries requires manual retry with the same encrypted file", async () => {
  let attempts = 0;
  const f = fixture({
    send: async (row) => {
      if (++attempts === 1) throw { code: "UploadEndpointFailed" };
      f.admitted.set(row.token, { state: "owned", id: row.id });
      return row.id;
    },
  });
  const q = f.open();
  const id = await q.enqueue(alpha, {
    kind: "media",
    files: [image],
    caption: null,
    reply: null,
  });
  await until(() => q.get(alpha)[0]?.status === "failed");
  q.sync(true);
  expect(attempts).toBe(1);
  expect(f.removed).toHaveLength(0);
  q.retry(alpha, id);
  await until(() => f.store.load().length === 0);
  expect(attempts).toBe(2);
  expect(f.admitted.get(id)?.state).toBe("owned");
  expect(f.removed).toEqual([id]);
});

test("an attachment without a configured server waits for manual retry", async () => {
  let configured = false;
  let attempts = 0;
  const f = fixture({
    send: async (row) => {
      attempts++;
      if (!configured) throw new Error("MediaNotConfigured");
      f.admitted.set(row.token, { state: "owned", id: row.id });
      return row.id;
    },
  });
  const queue = f.open();
  const id = await queue.enqueue(alpha, {
    kind: "media",
    files: [image],
    caption: "attachment",
    reply: null,
  });
  await until(() => queue.get(alpha)[0]?.status === "failed");
  expect(f.store.load()[0]).toMatchObject({ id, failure: "unavailable" });
  queue.sync(true);
  expect(attempts).toBe(1);
  configured = true;
  queue.retry(alpha, id);
  await until(() => f.store.load().length === 0);
  expect(attempts).toBe(2);
  expect(f.admitted.get(id)?.state).toBe("owned");
});

test("a queued Open Later send owns its draft through restart without exposing its contents", async () => {
  const f = fixture();
  f.permission.online = false;
  let queue = f.open();
  const secret = "unpublished time-locked draft";
  const token = await queue.enqueue(alpha, {
    kind: "later",
    recipients: [alpha, beta],
    text: secret,
    requestedAt: 2_000_000_000_000,
    reply: { id: gamma, text: "quoted", author: beta },
  });
  await queue.retire();
  queue = f.open();
  expect(queue.hasSubmittedDraft(alpha, "  " + secret + "  ", gamma)).toBe(
    true,
  );
  expect(queue.hasSubmittedDraft(alpha, secret, null)).toBe(false);
  expect(queue.hasSubmittedDraft(alpha, "different", gamma)).toBe(false);
  expect(queue.hasSubmittedDraft(beta, secret, gamma)).toBe(false);
  expect(JSON.stringify(queue.get(alpha))).not.toContain(secret);
  expect(
    JSON.stringify(f.sqlite.query("SELECT * FROM outgoing_messages").all()),
  ).not.toContain(secret);
  await queue.cancel(alpha, token);
  expect(queue.hasSubmittedDraft(alpha, secret, gamma)).toBe(false);
});

test("an uncertain Open Later send reuses its ciphertext and token across a restart", async () => {
  let encodes = 0;
  const f = fixture({
    encodeLater: async () => "ciphertext-" + ++encodes,
  });
  const queue = f.open({
    send: async (row) => {
      f.calls.push(row);
      throw new Error("connection lost");
    },
    status: async () => {
      throw new Error("receipt lost");
    },
  });
  const id = await queue.enqueue(alpha, {
    kind: "later",
    recipients: [alpha, beta],
    text: "once only",
    requestedAt: 2_000_000_000_000,
    reply: null,
  });
  await until(() => Boolean(f.store.load()[0]?.retryAt));
  expect(JSON.stringify(queue.get(alpha))).not.toContain("ciphertext");
  await queue.retire();
  const reopened = f.open();
  reopened.sync(true);
  await until(() => f.store.load().length === 0);
  expect(encodes).toBe(1);
  expect(
    f.calls.map((row) => [
      row.token,
      row.request.kind === "later" && row.request.body,
    ]),
  ).toEqual([
    [id, "ciphertext-1"],
    [id, "ciphertext-1"],
  ]);
});

test("retiring the queue while a receipt is pending leaves the durable operation to its next owner", async () => {
  const receipt = Promise.withResolvers<NativeSendStatus>();
  const f = fixture();
  let requested = false;
  const queue = f.open({
    status: () => {
      requested = true;
      return receipt.promise;
    },
  });
  const id = await queue.enqueue(alpha, text("needs reconciliation"));
  await until(() => requested);
  const stopped = queue.retire();
  receipt.resolve({ state: "owned", id: alpha });
  await stopped;
  expect(f.store.load().map((row) => row.id)).toEqual([id]);
  const reopened = f.open();
  reopened.sync();
  await until(() => f.store.load().length === 0);
  expect(f.calls).toHaveLength(1);
});

test("a reused operation ID cannot silently replace an earlier send", async () => {
  const token = randomUUID();
  const f = fixture({ id: () => token });
  f.permission.online = false;
  const queue = f.open();
  await queue.enqueue(alpha, text("original"));
  expect(() => queue.enqueue(alpha, text("unexpected"))).toThrow(
    "already been used",
  );
  expect(f.store.load().map(({ request }) => request)).toEqual([
    text("original"),
  ]);
});

test("a killed process leaves its accepted offline message in SQLite", async () => {
  const directory = mkdtempSync(join(tmpdir(), "boop-outgoing-"));
  const path = join(directory, "account.db");
  const id = randomUUID();
  const child = Bun.spawn(
    [
      process.execPath,
      "-e",
      `
      import { Database } from "bun:sqlite";
      import { drizzle } from "drizzle-orm/bun-sqlite";
      import { migrate } from "drizzle-orm/bun-sqlite/migrator";
      import { randomBytes } from "node:crypto";
      import { createOutgoingQueue } from "./src/core/marmot/outgoing-queue";
      import { outgoingMessageStore } from "./src/db/outgoing-messages";
      import * as schema from "./src/db/schema";
      const sqlite = new Database(process.env.BOOP_TEST_QUEUE_DB);
      sqlite.run("PRAGMA journal_mode = WAL");
      const db = drizzle(sqlite, { schema });
      migrate(db, { migrationsFolder: "src/db/migrations" });
      const queue = createOutgoingQueue({
        ids:{stable:id=>id,current:id=>id},groupAccess:async id=>({id}),
        store: outgoingMessageStore(db, "owner", new Uint8Array(32).fill(41), randomBytes),
        access: () => "wait", canEnqueue: () => true,
        send: async () => { throw new Error("offline"); },
        status: async () => ({state:"absent"}), stage: async () => [],
        cleanup: () => undefined, encodeLater: async () => "",
        id: () => ${JSON.stringify(id)},
      });
      await queue.enqueue(${JSON.stringify(alpha)}, { kind: "text", text: "survives kill", reply: null });
      console.log("durable");
      setInterval(() => {}, 1000);
    `,
    ],
    {
      env: { ...process.env, BOOP_TEST_QUEUE_DB: path },
      stdout: "pipe",
      stderr: "inherit",
    },
  );
  try {
    const output = await child.stdout.getReader().read();
    expect(new TextDecoder().decode(output.value)).toContain("durable");
    child.kill(9);
    expect(await child.exited).not.toBe(0);
    const db = new Database(path);
    try {
      const persisted = outgoingMessageStore(
        drizzle(db, { schema }),
        "owner",
        new Uint8Array(32).fill(41),
        randomBytes,
      ).load();
      expect(persisted).toMatchObject([
        { id, token: id, request: text("survives kill") },
      ]);
    } finally {
      db.close(true);
    }
  } finally {
    if (child.exitCode === null) child.kill(9);
    await child.exited;
    rmSync(directory, {
      recursive: true,
      force: true,
      maxRetries: 8,
      retryDelay: 50,
    });
  }
});

test("stable wire nonces distinguish deliberate sends while the token stays local", () => {
  const token = randomUUID();
  expect(submissionTags(token)).toEqual(submissionTags(token));
  expect(submissionTags(token)).not.toEqual(submissionTags(randomUUID()));
  expect(JSON.stringify(submissionTags(token))).not.toContain(token);
  expect(submissionTags(token, gamma)[1]).toEqual(["e", gamma, "", "reply"]);
});

test("a known admission is never resubmitted when retention removes its receipt", async () => {
  const f = fixture();
  let queue = f.open({
    send: async (row) => {
      f.calls.push(row);
      f.admitted.set(row.token, { state: "admitted", id: beta });
      return beta;
    },
  });
  const token = await queue.enqueue(alpha, text("ephemeral"));
  await until(() => f.store.load()[0]?.admittedId === beta);
  await queue.retire();
  f.admitted.delete(token);
  queue = f.open();
  queue.sync(true);
  await until(() => !f.store.load().length);
  expect(f.calls).toHaveLength(1);
  expect(queue.get(alpha)).toEqual([]);
});

test("a receiver-set refusal cannot be retried to a wider membership", async () => {
  const f = fixture();
  const queue = f.open({
    send: async (row) => {
      f.calls.push(row);
      f.admitted.set(row.token, { state: "refused" });
      return beta;
    },
  });
  const id = await queue.enqueue(alpha, {
    kind: "location",
    body: "pin",
    reply: null,
    recipients: recipientAccounts(alpha, [beta, alpha]),
  });
  await until(() => queue.get(alpha)[0]?.failure === "refused");
  queue.retry(alpha, id);
  expect(f.calls).toHaveLength(1);
  expect(await queue.cancel(alpha, id)).toBe(true);
  expect(queue.echoId(id)).toBe("");
});

test("a delivered echo settles a slow receipt without a late bridge failure restoring the job", async () => {
  const f = fixture();
  const pending = Promise.withResolvers<NativeSendStatus>();
  let reading = false;
  const queue = f.open({
    status: () => {
      reading = true;
      return pending.promise;
    },
  });
  const token = await queue.enqueue(alpha, text("exactly once"));
  await until(() => reading);
  expect(f.store.load()[0]?.admittedId).toBe(token);
  queue.reconcile(alpha, new Map([[token, null]]));
  queue.reconcile(alpha, new Map([[token, "someone-else"]]));
  expect(f.store.load()).toHaveLength(1);
  queue.reconcile(alpha, new Map([[token, token]]));
  expect(f.store.load()).toHaveLength(0);
  pending.reject(new Error("retired"));
  await Bun.sleep(1);
  expect(f.store.load()).toHaveLength(0);
  expect(queue.get(alpha)).toEqual([]);
  expect(f.calls).toHaveLength(1);
});

test("an admitted send stays terminal if status fails before expiry and the process restarts", async () => {
  const f = fixture();
  let lost = false;
  const queue = f.open({
    status: async () => {
      lost = true;
      throw new Error("disconnected");
    },
  });
  const token = await queue.enqueue(alpha, text("do not repeat"));
  await until(() => lost);
  await queue.retire();
  expect(f.store.load()[0]?.admittedId).toBe(token);
  f.admitted.clear();
  const reopened = f.open();
  reopened.sync(true);
  await until(() => !f.store.load().length);
  expect(f.calls).toHaveLength(1);
});

test("a queued location is bound to the original member accounts through engine handoff", async () => {
  const f = fixture();
  let owned = false;
  expect(() => recipientAccounts(alpha, [beta])).toThrow("NotGroupMember");
  const audience = recipientAccounts(alpha, [beta, alpha, beta]);
  expect(audience).toEqual([alpha, beta]);
  const queue = f.open({
    status: async () => {
      owned = true;
      return { state: "owned", id: gamma };
    },
    send: async (row) => {
      f.calls.push(row);
      return gamma;
    },
  });
  const token = await queue.enqueue(alpha, {
    kind: "location",
    body: "pin",
    recipients: audience,
    reply: null,
  });
  await until(() => owned);
  expect(f.store.load()[0]?.request).toEqual({
    kind: "location",
    body: "pin",
    reply: null,
    recipients: [alpha, beta],
  });
  expect(JSON.stringify(queue.get(alpha))).not.toContain(beta);
  await queue.retire();
  const next = f.open({ status: async () => ({ state: "refused" }) });
  next.sync(true);
  await until(() => next.get(alpha)[0]?.failure === "refused");
  next.retry(alpha, token);
  expect(f.calls).toHaveLength(1);
  await next.enqueue(alpha, text("new message"));
  await until(() => f.calls.length === 2);
  expect(f.calls[1]?.request.kind).toBe("text");
});

test("an offline multi-hop upgrade preserves queue order, Open Later recipients, tokens and media slots", async () => {
  const f = fixture();
  f.permission.online = false;
  const queued = f.open();
  const send = await queued.enqueue(alpha, {
    kind: "later",
    text: "held",
    recipients: [alpha, beta],
    requestedAt: Date.now() + 3600000,
    reply: null,
  });
  const upload = await queued.enqueue(beta, {
    kind: "media",
    files: [image],
    caption: null,
    reply: null,
  });
  await queued.retire();
  const ids = createConversationIds();
  ids.replace({ [alpha]: beta, [beta]: gamma });
  const reopened = f.open({ ids });
  reopened.reconcileGroups();
  expect(
    reopened
      .get(alpha)
      .map((row) => row.id)
      .sort(),
  ).toEqual([send, upload].sort());
  expect(reopened.get(beta)).toBe(reopened.get(alpha));
  expect(reopened.storedMedia()).toEqual(new Set([upload]));
  f.permission.online = true;
  reopened.sync(true);
  await until(() => f.store.load().length === 0);
  expect(f.calls.map((row) => [row.group, row.id, row.token])).toEqual([
    [gamma, send, send],
    [gamma, upload, upload],
  ]);
  expect(f.calls[0].request).toMatchObject({
    kind: "later",
    recipients: [alpha, beta],
    body: "sealed-time-lock-body",
  });
  expect(f.calls[1].request).toMatchObject({ kind: "media", files: [staged] });
  expect(f.removed).toEqual([upload]);
});

test("a pending ReInit defers the same admitted request until the authenticated successor arrives", async () => {
  const ids = createConversationIds();
  const f = fixture();
  const attempts: OutgoingRecord[] = [];
  const queue = f.open({
    ids,
    groupAccess: async (id) => ({ id, successorStatus: "awaiting" }),
    async send(row) {
      attempts.push(row);
      if (row.group === alpha)
        throw Object.assign(new Error("retired"), { code: "GroupDisbanding" });
      f.admitted.set(row.token, { state: "completed" });
      return row.id;
    },
  });
  const token = await queue.enqueue(alpha, {
    kind: "later",
    text: "keep audience",
    recipients: [alpha, beta],
    requestedAt: Date.now() + 600000,
    reply: null,
  });
  await until(() => !!f.store.load()[0]?.retryAt);
  expect(queue.get(alpha)[0]?.status).toBe("queued");
  ids.replace({ [alpha]: gamma });
  queue.reconcileGroups();
  await until(() => f.store.load().length === 0);
  expect(attempts.map((r) => [r.group, r.token])).toEqual([
    [alpha, token],
    [gamma, token],
  ]);
  expect(attempts[0].request).toEqual(attempts[1].request);
});

test("loss of membership without a verified successor stays terminal", async () => {
  const f = fixture();
  const queue = f.open({
    send: async () => {
      throw Object.assign(new Error("removed"), { code: "GroupRemoved" });
    },
  });
  await queue.enqueue(alpha, text("do not reroute"));
  await until(() => queue.get(alpha)[0]?.failure === "unavailable");
  expect(f.store.load()[0]).toMatchObject({
    failure: "unavailable",
    attempted: false,
    retryAt: 0,
  });
});

test("a group changes after durable admission but before the receipt arrives", async () => {
  const f = fixture();
  const ids = createConversationIds();
  const targets: string[] = [];
  const checks: string[] = [];
  const queue = f.open({
    ids,
    async send(row) {
      targets.push(row.group);
      ids.replace({ [alpha]: beta });
      queue.reconcileGroups();
      throw Object.assign(new Error("old handle"), { code: "GroupRemoved" });
    },
    async status(row) {
      checks.push(row.group);
      return { state: "completed" };
    },
  });
  await queue.enqueue(alpha, text("once only"));
  await until(() => f.store.load().length === 0 && targets.length > 0);
  expect(targets).toEqual([alpha]);
  expect(checks).toEqual([beta]);
  expect(queue.get(alpha)).toEqual([]);
});
