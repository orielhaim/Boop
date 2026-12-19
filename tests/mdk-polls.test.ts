import { expect, test } from "bun:test";
import {
  nextSelection,
  pollDraft,
  pollPercentages,
} from "../src/core/marmot/polls";

test("single-choice poll rounding preserves 100%, multi-choice counts people", () => {
  const options = (votes: number[]) => votes.map((votes) => ({ votes }));
  expect(pollPercentages(options([3, 5]), 8, false)).toEqual([38, 62]);
  expect(pollPercentages(options([1, 1, 1]), 3, false)).toEqual([34, 33, 33]);
  expect(pollPercentages(options([2, 3, 2]), 3, true)).toEqual([67, 100, 67]);
  expect(pollPercentages(options([0, 0]), 0, false)).toEqual([0, 0]);
});
import {
  submissionTags,
  outgoingRecord,
} from "../src/core/marmot/outgoing-types";

test("poll choices replace all prior votes and clearing the last one withdraws", () => {
  expect(nextSelection(["0"], "1", false)).toEqual(["1"]);
  expect(nextSelection(["0"], "1", true)).toEqual(["0", "1"]);
  expect(nextSelection(["1", "0"], "0", true)).toEqual(["1"]);
  for (const multiple of [true, false])
    expect(nextSelection(["0"], "0", multiple)).toEqual([]);
});

test("poll drafts enforce UTF-8, direction controls, unique choices and MDK's 30-day limit", () => {
  expect(pollDraft("שאלה", ["כן", "לא"], "720").ready).toBe(true);
  expect(pollDraft("A", ["1", "1"], "1").error).toBe("pollChoicesError");
  expect(pollDraft("A", ["1", " ", ""], "1").ready).toBe(false);
  expect(pollDraft("A", ["1", "2"], "721").error).toBe("pollDurationError");
  expect(pollDraft("A", ["1", "2"], "0").ready).toBe(false);
  expect(pollDraft("😀".repeat(257), ["1", "2"], "").error).toBe(
    "pollQuestionError",
  );
  expect(pollDraft("A", ["1", "א".repeat(129)], "").error).toBe(
    "pollLabelError",
  );
  expect(pollDraft("A", ["1", "\u202e2"], "").ready).toBe(false);
});

test("the native poll submission retains its original reply across a queue restore", () => {
  const id = crypto.randomUUID();
  const reply = { id: "abc", text: "Unchanged", author: "author" };
  const row = outgoingRecord.parse({
    id,
    token: id,
    group: "room",
    sequence: 1,
    createdAt: 10,
    attempted: false,
    attempts: 0,
    retryAt: 0,
    request: {
      kind: "poll",
      question: "Pick one",
      options: ["A", "B"],
      multiple: false,
      expiresAt: null,
      reply,
    },
  });
  expect(row.request.reply).toEqual(reply);
  expect(submissionTags(id, reply.id)).toContainEqual([
    "e",
    reply.id,
    "",
    "reply",
  ]);
});
