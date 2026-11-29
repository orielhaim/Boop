import { z } from "zod";

export const richPollKind = 24885;

const pollOptionSchema = z
  .object({
    id: z.string().min(1).max(64),
    text: z.string().min(1).max(150),
  })
  .strict();

const pollCreateSchema = z
  .object({
    type: z.literal("poll_create"),
    v: z.literal(1),
    id: z.string().min(1).max(128),
    question: z.string().min(1).max(500),
    options: z.array(pollOptionSchema).min(2).max(10),
    mode: z.enum(["poll", "quiz"]),
    multiple: z.boolean(),
    anonymous: z.boolean(),
    correctOptionId: z.string().min(1).max(64).nullish(),
    explanation: z.string().max(400).nullish(),
    expiresAt: z.number().int().positive().nullish(),
  })
  .strict()
  .refine(
    (data) =>
      data.mode !== "quiz" ||
      (!data.multiple &&
        Boolean(data.correctOptionId) &&
        data.options.some((opt) => opt.id === data.correctOptionId)),
    { message: "Quiz must have a valid single correct option" },
  );

const pollVoteSchema = z
  .object({
    type: z.literal("poll_vote"),
    v: z.literal(1),
    pollId: z.string().min(1).max(128),
    optionIds: z.array(z.string().min(1).max(64)).min(1).max(10),
  })
  .strict();

const pollCloseSchema = z
  .object({
    type: z.literal("poll_close"),
    v: z.literal(1),
    pollId: z.string().min(1).max(128),
  })
  .strict();

const richPollEventSchema = z.discriminatedUnion("type", [
  pollCreateSchema,
  pollVoteSchema,
  pollCloseSchema,
]);

export type RichPollCreateEvent = z.output<typeof pollCreateSchema>;
export type RichPollVoteEvent = z.output<typeof pollVoteSchema>;
export type RichPollCloseEvent = z.output<typeof pollCloseSchema>;
export type RichPollEvent = z.output<typeof richPollEventSchema>;

export function parseRichPollEvent(raw: string): RichPollEvent | null {
  if (!raw || raw.length > 16_000) return null;
  try {
    const parsed = richPollEventSchema.safeParse(JSON.parse(raw));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

export function encodeRichPollCreate(
  input: Omit<RichPollCreateEvent, "type" | "v">,
): string {
  return JSON.stringify(
    pollCreateSchema.parse({
      type: "poll_create",
      v: 1,
      ...input,
    }),
  );
}

export function encodeRichPollVote(
  pollId: string,
  optionIds: string[],
): string {
  return JSON.stringify(
    pollVoteSchema.parse({
      type: "poll_vote",
      v: 1,
      pollId,
      optionIds: [...new Set(optionIds)],
    }),
  );
}

export function encodeRichPollClose(pollId: string): string {
  return JSON.stringify(
    pollCloseSchema.parse({
      type: "poll_close",
      v: 1,
      pollId,
    }),
  );
}

export type RichPollOptionState = {
  id: string;
  text: string;
  votes: number;
  voters: string[];
  percentage: number;
};

export type RichPollState = {
  messageId: string;
  pollId: string;
  creator: string;
  question: string;
  mode: "poll" | "quiz";
  multiple: boolean;
  anonymous: boolean;
  correctOptionId: string | null;
  explanation: string | null;
  expiresAt: number | null;
  closed: boolean;
  closedByCreator: boolean;
  totalVoters: number;
  selected: string[];
  answered: boolean;
  answeredCorrectly: boolean | null;
  options: RichPollOptionState[];
};

export type RichPollTimelineRow = {
  id: string;
  sender: string;
  text: string;
  sentAt: number;
  eventKind: number;
  deleted?: boolean;
};

export function reduceRichPolls(
  rows: readonly RichPollTimelineRow[],
  selfKey: string,
  nowMs = Date.now(),
): {
  polls: Map<string, RichPollState>;
  hiddenMessageIds: Set<string>;
} {
  const hiddenMessageIds = new Set<string>();
  const createdByPollId = new Map<
    string,
    { row: RichPollTimelineRow; data: RichPollCreateEvent }
  >();
  const events: Array<{
    row: RichPollTimelineRow;
    event: RichPollVoteEvent | RichPollCloseEvent;
  }> = [];

  for (const row of rows) {
    if (row.deleted || row.eventKind !== richPollKind) continue;
    const parsed = parseRichPollEvent(row.text);
    if (!parsed) continue;
    if (parsed.type === "poll_create") {
      if (!createdByPollId.has(parsed.id)) {
        createdByPollId.set(parsed.id, { row, data: parsed });
      }
    } else {
      hiddenMessageIds.add(row.id);
      events.push({ row, event: parsed });
    }
  }

  // Process votes and closes in chronological order (oldest -> newest).
  events.sort((a, b) => a.row.sentAt - b.row.sentAt);

  const votesByPoll = new Map<string, Map<string, string[]>>();
  const closedByPoll = new Map<string, number>();

  for (const { row, event } of events) {
    const entry = createdByPollId.get(event.pollId);
    if (!entry) continue;
    const { data, row: createRow } = entry;
    const eventTimeSec =
      row.sentAt > 1e12 ? Math.floor(row.sentAt / 1_000) : row.sentAt;
    const closedAt = closedByPoll.get(event.pollId);
    if (closedAt !== undefined && eventTimeSec >= closedAt) continue;
    if (data.expiresAt != null && eventTimeSec > data.expiresAt) continue;

    if (event.type === "poll_close") {
      if (row.sender === createRow.sender && closedAt === undefined) {
        closedByPoll.set(event.pollId, eventTimeSec);
      }
      continue;
    }

    const validOptionIds = new Set(data.options.map((opt) => opt.id));
    const chosen = [...new Set(event.optionIds)].filter((id) =>
      validOptionIds.has(id),
    );
    if (!chosen.length) continue;
    if (!data.multiple && chosen.length > 1) continue;

    let pollVotes = votesByPoll.get(event.pollId);
    if (!pollVotes) {
      pollVotes = new Map();
      votesByPoll.set(event.pollId, pollVotes);
    }
    // Quiz answers are final once cast.
    if (data.mode === "quiz" && pollVotes.has(row.sender)) continue;
    pollVotes.set(row.sender, chosen);
  }

  const nowSec = Math.floor(nowMs / 1_000);
  const polls = new Map<string, RichPollState>();

  for (const [pollId, { row, data }] of createdByPollId) {
    const pollVotes = votesByPoll.get(pollId) ?? new Map<string, string[]>();
    const closedByCreator = closedByPoll.has(pollId);
    const expired = data.expiresAt != null && nowSec >= data.expiresAt;
    const closed = closedByCreator || expired;
    const totalVoters = pollVotes.size;
    const selected = pollVotes.get(selfKey) ?? [];
    const answered = selected.length > 0;
    const answeredCorrectly =
      data.mode === "quiz" && answered
        ? selected[0] === data.correctOptionId
        : null;

    const options: RichPollOptionState[] = data.options.map((opt) => {
      const voters: string[] = [];
      for (const [voter, choices] of pollVotes) {
        if (choices.includes(opt.id)) voters.push(voter);
      }
      const percentage =
        totalVoters > 0 ? Math.round((voters.length / totalVoters) * 100) : 0;
      return {
        id: opt.id,
        text: opt.text,
        votes: voters.length,
        voters: data.anonymous ? [] : voters,
        percentage,
      };
    });

    polls.set(row.id, {
      messageId: row.id,
      pollId,
      creator: row.sender,
      question: data.question,
      mode: data.mode,
      multiple: data.multiple,
      anonymous: data.anonymous,
      correctOptionId: data.correctOptionId ?? null,
      explanation: data.explanation?.trim() || null,
      expiresAt: data.expiresAt ?? null,
      closed,
      closedByCreator,
      totalVoters,
      selected,
      answered,
      answeredCorrectly,
      options,
    });
  }

  return { polls, hiddenMessageIds };
}
