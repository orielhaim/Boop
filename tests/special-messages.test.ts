import { describe, expect, test } from "bun:test";
import {
  contactDisplayHandle,
  encodeContactMessage,
  parseContactMessage,
} from "@/core/messaging/special-messages/contact";
import {
  encodeRichPollClose,
  encodeRichPollCreate,
  encodeRichPollVote,
  reduceRichPolls,
  richPollKind,
} from "@/core/messaging/special-messages/poll";
import {
  encodeSharedTimerControl,
  encodeSharedTimerCreate,
  encodeSharedTimerJoin,
  formatStopwatchMs,
  reduceSharedTimers,
  sharedTimerKind,
} from "@/core/messaging/special-messages/shared-timer";
import {
  encodeTaskListAdd,
  encodeTaskListCreate,
  encodeTaskListDelete,
  encodeTaskListToggle,
  reduceTaskLists,
  taskListKind,
} from "@/core/messaging/special-messages/task-list";
import { isPublicRelayAddress } from "@/core/nostr/relays";

const alice = "a".repeat(64);
const bob = "b".repeat(64);

describe("rich polls and quizzes", () => {
  test("aggregates quiz votes, locks first answer, and enforces creator close", () => {
    const createBody = encodeRichPollCreate({
      id: "poll-1",
      question: "Capital of Israel?",
      options: [
        { id: "o1", text: "Jerusalem" },
        { id: "o2", text: "Tel Aviv" },
      ],
      mode: "quiz",
      multiple: false,
      anonymous: false,
      correctOptionId: "o1",
      explanation: "Jerusalem is the capital.",
      expiresAt: null,
    });

    const rows = [
      {
        id: "m1",
        sender: alice,
        text: createBody,
        sentAt: 1_000,
        eventKind: richPollKind,
      },
      {
        id: "m2",
        sender: bob,
        text: encodeRichPollVote("poll-1", ["o1"]),
        sentAt: 1_010,
        eventKind: richPollKind,
      },
      // Bob tries to change quiz answer — must be ignored.
      {
        id: "m3",
        sender: bob,
        text: encodeRichPollVote("poll-1", ["o2"]),
        sentAt: 1_020,
        eventKind: richPollKind,
      },
      // Bob tries to close Alice's poll — must be ignored.
      {
        id: "m4",
        sender: bob,
        text: encodeRichPollClose("poll-1"),
        sentAt: 1_030,
        eventKind: richPollKind,
      },
      // Alice closes her own poll.
      {
        id: "m5",
        sender: alice,
        text: encodeRichPollClose("poll-1"),
        sentAt: 1_040,
        eventKind: richPollKind,
      },
    ];

    const { polls, hiddenMessageIds } = reduceRichPolls(rows, bob, 2_000_000);
    const poll = polls.get("m1");
    expect(poll).toBeDefined();
    expect(poll?.selected).toEqual(["o1"]);
    expect(poll?.answeredCorrectly).toBe(true);
    expect(poll?.closed).toBe(true);
    expect(poll?.closedByCreator).toBe(true);
    expect(poll?.totalVoters).toBe(1);
    expect(poll?.options[0]?.voters).toEqual([bob]);
    expect(hiddenMessageIds).toEqual(new Set(["m2", "m3", "m4", "m5"]));
  });
});

describe("task lists", () => {
  test("enforces othersCanMark and othersCanAdd permissions", () => {
    const createBody = encodeTaskListCreate({
      id: "list-1",
      title: "Groceries",
      items: [{ id: "t1", text: "Milk", done: false }],
      othersCanAdd: false,
      othersCanMark: true,
    });

    const rows = [
      {
        id: "m1",
        sender: alice,
        text: createBody,
        sentAt: 1_000,
        eventKind: taskListKind,
      },
      {
        id: "m2",
        sender: bob,
        text: encodeTaskListToggle("list-1", "t1", true),
        sentAt: 1_010,
        eventKind: taskListKind,
      },
      // Bob cannot add when othersCanAdd is false.
      {
        id: "m3",
        sender: bob,
        text: encodeTaskListAdd("list-1", "t2", "Bread"),
        sentAt: 1_020,
        eventKind: taskListKind,
      },
      // Alice can always add.
      {
        id: "m4",
        sender: alice,
        text: encodeTaskListAdd("list-1", "t3", "Eggs"),
        sentAt: 1_030,
        eventKind: taskListKind,
      },
      // Bob cannot delete Alice's task.
      {
        id: "m5",
        sender: bob,
        text: encodeTaskListDelete("list-1", "t3"),
        sentAt: 1_040,
        eventKind: taskListKind,
      },
    ];

    const { lists, hiddenMessageIds } = reduceTaskLists(rows);
    const list = lists.get("m1");
    expect(list?.items).toHaveLength(2);
    expect(list?.items[0]?.done).toBe(true);
    expect(list?.items[1]?.text).toBe("Eggs");
    expect(list?.doneCount).toBe(1);
    expect(hiddenMessageIds).toEqual(new Set(["m2", "m3", "m4", "m5"]));
  });
});

describe("contact messages", () => {
  test("encodes and parses valid contact payloads", () => {
    const raw = encodeContactMessage({
      name: "Alice",
      nip05: "alice@example.com",
      phone: "+972501234567",
    });
    const parsed = parseContactMessage(raw);
    expect(parsed?.name).toBe("Alice");
    expect(parsed?.nip05).toBe("alice@example.com");
    expect(contactDisplayHandle(parsed!)).toBe("alice@example.com");
  });
});

describe("relay address security", () => {
  test("rejects IPv6 literals and private/onion suffixes", () => {
    expect(isPublicRelayAddress("wss://[::1]/")).toBe(false);
    expect(isPublicRelayAddress("wss://[::ffff:127.0.0.1]/")).toBe(false);
    expect(isPublicRelayAddress("wss://relay.onion/")).toBe(false);
    expect(isPublicRelayAddress("wss://relay.home/")).toBe(false);
    expect(isPublicRelayAddress("wss://relay.damus.io/")).toBe(true);
  });
});

describe("shared stopwatch and alarm", () => {
  test("allows participants to join and synchronize stopwatch controls", () => {
    const createBody = encodeSharedTimerCreate({
      id: "timer-1",
      mode: "stopwatch",
      title: "Sprint",
      targetAtMs: null,
      autoStart: false,
    });

    const rows = [
      {
        id: "t1",
        sender: alice,
        text: createBody,
        sentAt: 1_000,
        eventKind: sharedTimerKind,
      },
      // Bob cannot start before joining.
      {
        id: "t2",
        sender: bob,
        text: encodeSharedTimerControl({
          timerId: "timer-1",
          action: "start",
          atMs: 1_005_000,
        }),
        sentAt: 1_005,
        eventKind: sharedTimerKind,
      },
      {
        id: "t3",
        sender: bob,
        text: encodeSharedTimerJoin("timer-1"),
        sentAt: 1_010,
        eventKind: sharedTimerKind,
      },
      {
        id: "t4",
        sender: bob,
        text: encodeSharedTimerControl({
          timerId: "timer-1",
          action: "start",
          atMs: 1_015_000,
        }),
        sentAt: 1_015,
        eventKind: sharedTimerKind,
      },
    ];

    const { timers, hiddenMessageIds } = reduceSharedTimers(rows, bob);
    const timer = timers.get("t1");
    expect(timer?.joined).toBe(true);
    expect(timer?.participants).toEqual([alice, bob]);
    expect(timer?.running).toBe(true);
    expect(timer?.startedAtMs).toBe(1_015_000);
    expect(formatStopwatchMs(65_400)).toBe("01:05.4");
    expect(hiddenMessageIds).toEqual(new Set(["t2", "t3", "t4"]));
  });
});
