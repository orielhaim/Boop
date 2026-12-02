import { expect, test } from "bun:test";
import { SocialBridgeError } from "../src/core/social/errors";
import { createFollowQueue } from "../src/core/social/follows";

const session = { account: "a".repeat(64), generation: "1" };
const peer = "b".repeat(64);

test("Follow and Unfollow update immediately while native writes are serialized", async () => {
  const first = Promise.withResolvers<void>();
  const acknowledged = Promise.withResolvers<void>();
  const unfollowed = Promise.withResolvers<void>();
  const requests: unknown[] = [];
  let token = 0;
  const queue = createFollowQueue({
    token: () => String(++token),
    submit: async (_, request) => {
      requests.push(request);
      if (request.following) {
        first.resolve();
        await acknowledged.promise;
      } else {
        unfollowed.resolve();
      }
      return null;
    },
  });
  try {
    queue.setSession(session);
    queue.toggle(peer, false);
    expect(queue.get(peer)).toBe(true);
    await first.promise;
    queue.toggle(peer, false);
    expect(queue.get(peer)).toBe(false);
    expect(requests).toEqual([{ pubkey: peer, following: true, token: "1" }]);
    acknowledged.resolve();
    await unfollowed.promise;
    expect(requests).toEqual([
      { pubkey: peer, following: true, token: "1" },
      { pubkey: peer, following: false, token: "2" },
    ]);
    expect(queue.get(peer)).toBe(false);
  } finally {
    queue.stop();
  }
});

test("an uncertain identity write retries the same request without reverting the button", async () => {
  const retried = Promise.withResolvers<void>();
  const requests: unknown[] = [];
  const queue = createFollowQueue(
    {
      token: () => "follow",
      submit: async (_, request) => {
        requests.push(request);
        if (requests.length === 1)
          throw new SocialBridgeError("SocialIdentityMutationUncertain");
        retried.resolve();
        return null;
      },
    },
    0,
  );
  try {
    queue.setSession(session);
    queue.toggle(peer, false);
    await retried.promise;
    expect(queue.get(peer)).toBe(true);
    expect(requests).toEqual([
      { pubkey: peer, following: true, token: "follow" },
      { pubkey: peer, following: true, token: "follow" },
    ]);
  } finally {
    queue.stop();
  }
});

test("definitive rejection quietly restores the confirmed relationship", async () => {
  const restored = Promise.withResolvers<void>();
  const queue = createFollowQueue({
    token: () => "unfollow",
    submit: async () => {
      throw new SocialBridgeError("SocialNoWriteRelays");
    },
  });
  const unsubscribe = queue.subscribe(peer, () => {
    if (queue.get(peer) === true) restored.resolve();
  });
  try {
    queue.setSession(session);
    queue.toggle(peer, true);
    expect(queue.get(peer)).toBe(false);
    await restored.promise;
    expect(queue.get(peer)).toBe(true);
    queue.setSession({ ...session, generation: "2" });
    expect(queue.get(peer)).toBeUndefined();
  } finally {
    unsubscribe();
    queue.stop();
  }
});
