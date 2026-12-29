import { expect, test } from "bun:test";
import {
  canQueueConversationText,
  createDirectChatOpening,
} from "@/core/marmot/conversation-lifecycle";

test("a joined chat admits text while its live window authority is still loading", () => {
  const conversation = {
    lifecycle: "stable",
    authorityReady: false,
    canSend: false,
    invited: false,
    participating: true,
  };
  expect(canQueueConversationText(conversation)).toBe(true);
  expect(
    canQueueConversationText({ ...conversation, lifecycle: "reinitialized" }),
  ).toBe(false);
  expect(
    canQueueConversationText({ ...conversation, participating: false }),
  ).toBe(false);
  expect(canQueueConversationText({ ...conversation, invited: true })).toBe(
    false,
  );
  expect(
    canQueueConversationText({ ...conversation, authorityReady: true }),
  ).toBe(false);
  expect(
    canQueueConversationText({
      ...conversation,
      authorityReady: true,
      canSend: true,
    }),
  ).toBe(true);
});

test("returning during a direct chat open consumes the same native operation", async () => {
  const response = Promise.withResolvers<string>();
  const open = createDirectChatOpening();
  let starts = 0;
  const start = () => {
    starts++;
    return response.promise;
  };
  const backgrounded = open(3, start);
  const resumed = open(3, start);
  response.resolve("conversation");
  expect(await resumed).toBe("conversation");
  expect(await backgrounded).toBe("conversation");
  expect(await open(3, start)).toBe("conversation");
  expect(starts).toBe(1);
});

test("a replacement session waits for the earlier direct chat open and uses its own result", async () => {
  const response = Promise.withResolvers<string>();
  const open = createDirectChatOpening();
  const previous = open(3, () => response.promise);
  let replacementStarted = false;
  const replacement = open(4, async () => {
    replacementStarted = true;
    return "current conversation";
  });
  expect(replacementStarted).toBe(false);
  response.resolve("retired conversation");
  expect(await previous).toBe("retired conversation");
  expect(await replacement).toBe("current conversation");
});

test("a failed direct chat open can be retried at the same account revision", async () => {
  const open = createDirectChatOpening();
  await expect(
    open(1, async () => {
      throw Error("unavailable");
    }),
  ).rejects.toThrow("unavailable");
  expect(await open(1, async () => "conversation")).toBe("conversation");
});
