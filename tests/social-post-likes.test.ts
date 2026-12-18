import { expect, test } from "bun:test";
import { SocialBridgeError } from "../src/core/social/errors";
import type { SocialPublication } from "../src/core/social/mutations";
import { createPostLikeQueue } from "../src/core/social/post-likes";

const session = { account: "a".repeat(64), generation: "1" };
const key = "b".repeat(64);
const target = { kind: "event", id: key } as const;

function receipt(
  token: string,
  state:
    "queued" | "cancelled" | "acknowledged" | "possibly_published" | "rejected",
): SocialPublication {
  return {
    token,
    state,
    event_id:
      state === "queued" || state === "cancelled" ? null : "c".repeat(64),
    cancelled: state === "cancelled" || state === "possibly_published",
    created_at: 100,
    private_post_id: null,
    local_cache_pending: false,
    relays: [
      {
        sender_copy: false,
        url: "wss://test.invalid",
        state: state === "queued" ? "pending" : state,
        uncertain: state === "possibly_published",
        attempts: state === "queued" || state === "cancelled" ? 0 : 1,
        next_attempt_at: null,
      },
    ],
  };
}

test("no eligible write routes clears the optimistic like and disables it until routes change", async () => {
  const unavailable = Promise.withResolvers<void>();
  let submitted = 0;
  const queue = createPostLikeQueue({
    token: () => "like",
    submit: async () => {
      submitted++;
      throw new SocialBridgeError("SocialNoWriteRelays");
    },
    cancel: async (_session, token) => receipt(token, "cancelled"),
    status: async () => null,
  });
  const unsubscribe = queue.subscribe(key, () => {
    if (queue.get(key) === "unavailable") unavailable.resolve();
  });
  try {
    queue.setSession(session, "read-only");
    queue.toggle(key, target, false);
    expect(queue.get(key)).toBe(true);
    await unavailable.promise;
    expect(queue.get(key)).toBe("unavailable");
    queue.toggle(key, target, false);
    expect(queue.get(key)).toBe("unavailable");
    expect(submitted).toBe(1);
    queue.setSession(session, "new-write-relay");
    expect(queue.get(key)).toBeUndefined();
  } finally {
    unsubscribe();
    queue.stop();
  }
});

for (const remaining of ["acknowledged", "pending", "rejected"] as const) {
  test(`a relay refusal with another relay ${remaining}`, async () => {
    const checked = Promise.withResolvers<void>();
    const queue = createPostLikeQueue({
      token: () => "like",
      submit: async (_session, request) => receipt(request.token, "queued"),
      cancel: async (_session, token) => receipt(token, "cancelled"),
      status: async (_session, token) => {
        const rejected = receipt(token, "rejected");
        const first = rejected.relays[0]!;
        checked.resolve();
        return {
          ...rejected,
          state:
            remaining === "acknowledged"
              ? "partially_replicated"
              : remaining === "pending"
                ? "signed"
                : "rejected",
          relays: [
            first,
            { ...first, url: "wss://other.invalid", state: remaining },
          ],
        };
      },
    });
    try {
      queue.setSession(session);
      queue.toggle(key, target, false);
      await checked.promise;
      await Bun.sleep(0);
      expect(queue.get(key)).toBe(
        remaining === "rejected" ? "unavailable" : true,
      );
    } finally {
      queue.stop();
    }
  });
}

for (const code of ["SocialBusy", "SocialRelay"] as const)
  test(`${code} keeps the heart filled and retries the same like`, async () => {
    const lookup = Promise.withResolvers<void>();
    const retried = Promise.withResolvers<void>();
    const requests: string[] = [];
    const queue = createPostLikeQueue({
      token: () => String(requests.length + 1),
      submit: async (_session, request) => {
        requests.push(request.token);
        if (requests.length === 1) throw new SocialBridgeError(code);
        retried.resolve();
        return receipt(request.token, "queued");
      },
      cancel: async (_session, token) => receipt(token, "cancelled"),
      status: async () => {
        lookup.resolve();
        return null;
      },
    });
    try {
      queue.setSession(session);
      queue.toggle(key, target, false);
      await lookup.promise;
      await Bun.sleep(10);
      expect(queue.get(key)).toBe(true);
      await retried.promise;
      expect(requests).toEqual(["1", "1"]);
      expect(queue.get(key)).toBe(true);
    } finally {
      queue.stop();
    }
  });

test("a stale feed snapshot cannot clear an acknowledged like", async () => {
  const acknowledged = Promise.withResolvers<void>();
  const queue = createPostLikeQueue({
    token: () => "like",
    submit: async (_session, request) => receipt(request.token, "queued"),
    cancel: async (_session, token) => receipt(token, "cancelled"),
    status: async (_session, token) => {
      acknowledged.resolve();
      return receipt(token, "acknowledged");
    },
  });
  const unsubscribe = queue.subscribe(key, () => {});
  try {
    queue.setSession(session);
    queue.toggle(key, target, false);
    await acknowledged.promise;
    await Bun.sleep(0);
    queue.observe(key, true);
    queue.observe(key, false);
    await Bun.sleep(500);
    expect(queue.get(key)).toBe(true);
  } finally {
    unsubscribe();
    queue.stop();
  }
});

test("coalesces like–unlike–like while the first request is unresolved", async () => {
  const firstRequest = Promise.withResolvers<void>();
  const firstReceipt = Promise.withResolvers<SocialPublication>();
  const operations: string[] = [];
  let counter = 0;
  const queue = createPostLikeQueue({
    token: () => String(++counter),
    submit: async (_session, request) => {
      operations.push(`submit:${request.liked}`);
      firstRequest.resolve();
      return firstReceipt.promise;
    },
    cancel: async (_session, token) => {
      operations.push("cancel");
      return receipt(token, "cancelled");
    },
    status: async (_session, token) => receipt(token, "acknowledged"),
  });
  try {
    queue.setSession(session);
    queue.toggle(key, target, false);
    expect(queue.get(key)).toBe(true);
    await firstRequest.promise;
    queue.toggle(key, target, false);
    expect(queue.get(key)).toBe(false);
    queue.toggle(key, target, false);
    expect(queue.get(key)).toBe(true);
    firstReceipt.resolve(receipt("1", "queued"));
    await Bun.sleep(250);
    expect(operations).toEqual(["submit:true"]);
  } finally {
    queue.stop();
  }
});

for (const state of ["cancelled", "possibly_published"] as const) {
  test(`withdrawal after a ${state} like`, async () => {
    const firstRequest = Promise.withResolvers<void>();
    const firstReceipt = Promise.withResolvers<SocialPublication>();
    const cancellation = Promise.withResolvers<void>();
    const deletion = Promise.withResolvers<string | null>();
    let counter = 0;
    const operations: string[] = [];
    const queue = createPostLikeQueue({
      token: () => String(++counter),
      submit: async (_session, request) => {
        operations.push(`submit:${request.liked}`);
        if (request.liked) {
          firstRequest.resolve();
          return firstReceipt.promise;
        }
        deletion.resolve(request.previous);
        return receipt(request.token, "queued");
      },
      cancel: async (_session, token) => {
        operations.push(`cancel:${token}`);
        cancellation.resolve();
        return receipt(token, state);
      },
      status: async (_session, token) => receipt(token, "acknowledged"),
    });
    try {
      queue.setSession(session);
      queue.toggle(key, target, false);
      await firstRequest.promise;
      queue.toggle(key, target, false);
      expect(queue.get(key)).toBe(false);
      firstReceipt.resolve(receipt("1", "queued"));
      await cancellation.promise;
      if (state === "possibly_published") {
        expect(await deletion.promise).toBe("1");
        expect(operations).toEqual(["submit:true", "cancel:1", "submit:false"]);
      } else {
        await Bun.sleep(250);
        expect(operations).toEqual(["submit:true", "cancel:1"]);
      }
    } finally {
      queue.stop();
    }
  });
}

test("a pending unlike can be cancelled without publishing a second like", async () => {
  const removal = Promise.withResolvers<void>();
  const cancellation = Promise.withResolvers<void>();
  const operations: string[] = [];
  const queue = createPostLikeQueue({
    token: () => "remove",
    submit: async (_session, request) => {
      operations.push(`submit:${request.liked}`);
      removal.resolve();
      return receipt(request.token, "queued");
    },
    cancel: async (_session, token) => {
      operations.push(`cancel:${token}`);
      cancellation.resolve();
      return receipt(token, "cancelled");
    },
    status: async (_session, token) => receipt(token, "acknowledged"),
  });
  try {
    queue.setSession(session);
    queue.toggle(key, target, true);
    await removal.promise;
    queue.toggle(key, target, true);
    expect(queue.get(key)).toBe(true);
    await cancellation.promise;
    await Bun.sleep(250);
    expect(operations).toEqual(["submit:false", "cancel:remove"]);
  } finally {
    queue.stop();
  }
});

test("a possibly published withdrawal is followed by a fresh like", async () => {
  const removal = Promise.withResolvers<void>();
  const replacement = Promise.withResolvers<string | null>();
  const operations: string[] = [];
  let counter = 0;
  const queue = createPostLikeQueue({
    token: () => String(++counter),
    submit: async (_session, request) => {
      operations.push(`submit:${request.liked}`);
      if (request.liked) replacement.resolve(request.previous);
      else removal.resolve();
      return receipt(request.token, "queued");
    },
    cancel: async (_session, token) => {
      operations.push(`cancel:${token}`);
      return receipt(token, "possibly_published");
    },
    status: async (_session, token) => receipt(token, "acknowledged"),
  });
  try {
    queue.setSession(session);
    queue.toggle(key, target, true);
    await removal.promise;
    queue.toggle(key, target, true);
    expect(await replacement.promise).toBe("1");
    expect(operations).toEqual(["submit:false", "cancel:1", "submit:true"]);
  } finally {
    queue.stop();
  }
});

test("an intent waits during App Lock and is discarded when the Social generation changes", async () => {
  const operations: string[] = [];
  const queue = createPostLikeQueue({
    token: () => "like",
    submit: async (_session, request) => {
      operations.push(request.token);
      return receipt(request.token, "queued");
    },
    cancel: async (_session, token) => receipt(token, "cancelled"),
    status: async (_session, token) => receipt(token, "acknowledged"),
  });
  try {
    queue.setSession(session);
    queue.toggle(key, target, false);
    queue.setSession(null);
    expect(queue.get(key)).toBeUndefined();
    await Bun.sleep(250);
    expect(operations).toEqual([]);
    queue.setSession({ ...session, generation: "2" });
    expect(queue.get(key)).toBeUndefined();
    await Bun.sleep(250);
    expect(operations).toEqual([]);
  } finally {
    queue.stop();
  }
});
