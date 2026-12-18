import { expect, test } from "bun:test";
import type { SocialPublication } from "../src/core/social/mutations";
import {
  createPublicationRefresh,
  hasPendingPublications,
} from "../src/core/social/publications-refresh";

function publication(
  state: SocialPublication["state"],
  relayState: SocialPublication["relays"][number]["state"],
  options: { localCachePending?: boolean; nextAttemptAt?: number | null } = {},
): SocialPublication {
  return {
    token: "publication",
    event_id: null,
    state,
    cancelled: state === "cancelled",
    created_at: 100,
    private_post_id: null,
    local_cache_pending: options.localCachePending ?? false,
    relays: [
      {
        sender_copy: false,
        url: "wss://relay.example",
        state: relayState,
        attempts: 0,
        next_attempt_at: options.nextAttemptAt ?? null,
        uncertain: false,
      },
    ],
  };
}

function deferred<T>() {
  let resolve: (value: T) => void = () => {};
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

test("polls while publication work is pending, then stops at a terminal receipt", async () => {
  let reads = 0;
  const refresh = createPublicationRefresh({
    read: async () =>
      ++reads === 1
        ? [publication("publishing", "publishing")]
        : [publication("replicated", "acknowledged")],
    publish: () => {},
    loading: () => {},
    failure: () => {},
    pollIntervalMs: 5,
  });

  await refresh.start();
  await Bun.sleep(20);

  expect(reads).toBe(2);
  refresh.stop();
});

test("coalesces refresh calls and does not poll terminal receipts", async () => {
  const result = deferred<SocialPublication[]>();
  let reads = 0;
  const refresh = createPublicationRefresh({
    read: () => {
      reads++;
      return result.promise;
    },
    publish: () => {},
    loading: () => {},
    failure: () => {},
    pollIntervalMs: 5,
  });

  const initial = refresh.start();
  const duplicate = refresh.refresh();
  expect(reads).toBe(0);
  result.resolve([publication("rejected", "rejected")]);
  await Promise.all([initial, duplicate]);
  await Bun.sleep(20);

  expect(reads).toBe(1);
  refresh.stop();
});

test("a paused request cannot overwrite mutation results and resume starts a fresh read", async () => {
  const stale = deferred<SocialPublication[]>();
  let reads = 0;
  const received: SocialPublication["state"][] = [];
  const refresh = createPublicationRefresh({
    read: () => {
      reads++;
      return reads === 1
        ? stale.promise
        : Promise.resolve([publication("cancelled", "cancelled")]);
    },
    publish: (rows) => received.push(rows[0]!.state),
    loading: () => {},
    failure: () => {},
    pollIntervalMs: 5,
  });

  const oldRead = refresh.start();
  await Bun.sleep(0);
  refresh.pause();
  stale.resolve([publication("publishing", "publishing")]);
  await oldRead;
  await refresh.resume(true);

  expect(reads).toBe(2);
  expect(received).toEqual(["cancelled"]);
  refresh.stop();
});

test("stopping a session aborts its read and disarms future polling", async () => {
  const result = deferred<SocialPublication[]>();
  let signal: AbortSignal | undefined;
  let reads = 0;
  const received: SocialPublication[][] = [];
  const refresh = createPublicationRefresh({
    read: (requestSignal) => {
      reads++;
      signal = requestSignal;
      return result.promise;
    },
    publish: (rows) => received.push(rows),
    loading: () => {},
    failure: () => {},
    pollIntervalMs: 5,
  });

  const initial = refresh.start();
  await Bun.sleep(0);
  refresh.stop();
  result.resolve([publication("publishing", "publishing")]);
  await initial;
  await Bun.sleep(20);

  expect(signal?.aborted).toBe(true);
  expect(reads).toBe(1);
  expect(received).toEqual([]);
});

test("only work that can progress without another action keeps polling", () => {
  expect(
    hasPendingPublications([
      publication("partially_replicated", "retry_pending", {
        nextAttemptAt: 100,
      }),
    ]),
  ).toBe(true);
  expect(
    hasPendingPublications([
      publication("acknowledged", "acknowledged", {
        localCachePending: true,
      }),
    ]),
  ).toBe(true);
  expect(
    hasPendingPublications([
      publication("possibly_published", "possibly_published"),
      publication("rejected", "rejected"),
      publication("cancelled", "cancelled"),
      publication("replicated", "acknowledged"),
    ]),
  ).toBe(false);
});
