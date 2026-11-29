import { z } from "zod";

export const sharedTimerKind = 24888;

const timerCreateSchema = z
  .object({
    type: z.literal("timer_create"),
    v: z.literal(1),
    id: z.string().min(1).max(128),
    mode: z.enum(["stopwatch", "alarm"]),
    title: z.string().min(1).max(120),
    targetAtMs: z.number().int().positive().nullish(),
    autoStart: z.boolean(),
  })
  .strict()
  .refine(
    (data) => data.mode !== "alarm" || typeof data.targetAtMs === "number",
    { message: "Alarm must include a target timestamp" },
  );

const timerJoinSchema = z
  .object({
    type: z.literal("timer_join"),
    v: z.literal(1),
    timerId: z.string().min(1).max(128),
  })
  .strict();

const timerLeaveSchema = z
  .object({
    type: z.literal("timer_leave"),
    v: z.literal(1),
    timerId: z.string().min(1).max(128),
  })
  .strict();

const timerControlSchema = z
  .object({
    type: z.literal("timer_control"),
    v: z.literal(1),
    timerId: z.string().min(1).max(128),
    action: z.enum(["start", "pause", "reset", "lap", "snooze"]),
    atMs: z.number().int().nonnegative(),
    elapsedMs: z.number().int().nonnegative().max(86_400_000 * 7).optional(),
    nextTargetAtMs: z.number().int().positive().optional(),
  })
  .strict();

const sharedTimerEventSchema = z.discriminatedUnion("type", [
  timerCreateSchema,
  timerJoinSchema,
  timerLeaveSchema,
  timerControlSchema,
]);

export type SharedTimerCreateEvent = z.output<typeof timerCreateSchema>;
export type SharedTimerJoinEvent = z.output<typeof timerJoinSchema>;
export type SharedTimerLeaveEvent = z.output<typeof timerLeaveSchema>;
export type SharedTimerControlEvent = z.output<typeof timerControlSchema>;
export type SharedTimerEvent = z.output<typeof sharedTimerEventSchema>;

export function parseSharedTimerEvent(raw: string): SharedTimerEvent | null {
  if (!raw || raw.length > 8_000) return null;
  try {
    const parsed = sharedTimerEventSchema.safeParse(JSON.parse(raw));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

export function encodeSharedTimerCreate(
  input: Omit<SharedTimerCreateEvent, "type" | "v">,
): string {
  return JSON.stringify(
    timerCreateSchema.parse({
      type: "timer_create",
      v: 1,
      ...input,
    }),
  );
}

export function encodeSharedTimerJoin(timerId: string): string {
  return JSON.stringify(
    timerJoinSchema.parse({ type: "timer_join", v: 1, timerId }),
  );
}

export function encodeSharedTimerLeave(timerId: string): string {
  return JSON.stringify(
    timerLeaveSchema.parse({ type: "timer_leave", v: 1, timerId }),
  );
}

export function encodeSharedTimerControl(
  input: Omit<SharedTimerControlEvent, "type" | "v">,
): string {
  return JSON.stringify(
    timerControlSchema.parse({
      type: "timer_control",
      v: 1,
      ...input,
    }),
  );
}

export type SharedTimerLap = {
  sender: string;
  elapsedMs: number;
};

export type SharedTimerState = {
  messageId: string;
  timerId: string;
  creator: string;
  mode: "stopwatch" | "alarm";
  title: string;
  running: boolean;
  startedAtMs: number | null;
  accumulatedMs: number;
  targetAtMs: number | null;
  participants: string[];
  joined: boolean;
  laps: SharedTimerLap[];
};

export type SharedTimerTimelineRow = {
  id: string;
  sender: string;
  text: string;
  sentAt: number;
  eventKind: number;
  deleted?: boolean;
};

export function reduceSharedTimers(
  rows: readonly SharedTimerTimelineRow[],
  selfKey: string,
): {
  timers: Map<string, SharedTimerState>;
  hiddenMessageIds: Set<string>;
} {
  const hiddenMessageIds = new Set<string>();
  const createdById = new Map<
    string,
    { row: SharedTimerTimelineRow; data: SharedTimerCreateEvent }
  >();
  const events: Array<{
    row: SharedTimerTimelineRow;
    event: SharedTimerJoinEvent | SharedTimerLeaveEvent | SharedTimerControlEvent;
  }> = [];

  for (const row of rows) {
    if (row.deleted || row.eventKind !== sharedTimerKind) continue;
    const parsed = parseSharedTimerEvent(row.text);
    if (!parsed) continue;
    if (parsed.type === "timer_create") {
      if (!createdById.has(parsed.id)) {
        createdById.set(parsed.id, { row, data: parsed });
      }
    } else {
      hiddenMessageIds.add(row.id);
      events.push({ row, event: parsed });
    }
  }

  events.sort((a, b) => a.row.sentAt - b.row.sentAt);

  const states = new Map<
    string,
    {
      running: boolean;
      startedAtMs: number | null;
      accumulatedMs: number;
      targetAtMs: number | null;
      participants: Set<string>;
      laps: SharedTimerLap[];
    }
  >();

  for (const [timerId, { row, data }] of createdById) {
    const sentAtMs = row.sentAt > 1e12 ? row.sentAt : row.sentAt * 1_000;
    states.set(timerId, {
      running: data.mode === "stopwatch" ? data.autoStart : true,
      startedAtMs:
        data.mode === "stopwatch" && data.autoStart ? sentAtMs : null,
      accumulatedMs: 0,
      targetAtMs: data.targetAtMs ?? null,
      participants: new Set([row.sender]),
      laps: [],
    });
  }

  for (const { row, event } of events) {
    const state = states.get(event.timerId);
    const created = createdById.get(event.timerId);
    if (!state || !created) continue;

    if (event.type === "timer_join") {
      state.participants.add(row.sender);
      continue;
    }
    if (event.type === "timer_leave") {
      state.participants.delete(row.sender);
      continue;
    }

    // Only joined participants can control the shared stopwatch/alarm.
    if (!state.participants.has(row.sender)) continue;

    if (created.data.mode === "stopwatch") {
      if (event.action === "start" && !state.running) {
        state.running = true;
        state.startedAtMs = event.atMs;
      } else if (event.action === "pause" && state.running) {
        state.running = false;
        state.accumulatedMs =
          event.elapsedMs ??
          state.accumulatedMs +
            Math.max(0, event.atMs - (state.startedAtMs ?? event.atMs));
        state.startedAtMs = null;
      } else if (event.action === "reset") {
        state.running = false;
        state.startedAtMs = null;
        state.accumulatedMs = 0;
        state.laps = [];
      } else if (event.action === "lap") {
        const elapsed =
          event.elapsedMs ??
          state.accumulatedMs +
            (state.running && state.startedAtMs != null
              ? Math.max(0, event.atMs - state.startedAtMs)
              : 0);
        if (state.laps.length < 30) {
          state.laps.push({ sender: row.sender, elapsedMs: elapsed });
        }
      }
    } else if (event.action === "snooze" && event.nextTargetAtMs) {
      state.targetAtMs = event.nextTargetAtMs;
      state.running = true;
    } else if (event.action === "pause") {
      state.running = false;
    }
  }

  const timers = new Map<string, SharedTimerState>();
  for (const [timerId, { row, data }] of createdById) {
    const state = states.get(timerId);
    if (!state) continue;
    const participants = [...state.participants];
    timers.set(row.id, {
      messageId: row.id,
      timerId,
      creator: row.sender,
      mode: data.mode,
      title: data.title,
      running: state.running,
      startedAtMs: state.startedAtMs,
      accumulatedMs: state.accumulatedMs,
      targetAtMs: state.targetAtMs,
      participants,
      joined: state.participants.has(selfKey),
      laps: state.laps,
    });
  }

  return { timers, hiddenMessageIds };
}

export function formatStopwatchMs(ms: number): string {
  const safe = Math.max(0, Math.floor(ms));
  const hours = Math.floor(safe / 3_600_000);
  const minutes = Math.floor((safe % 3_600_000) / 60_000);
  const seconds = Math.floor((safe % 60_000) / 1_000);
  const tenths = Math.floor((safe % 1_000) / 100);
  const pad = (n: number) => String(n).padStart(2, "0");
  return hours > 0
    ? `${hours}:${pad(minutes)}:${pad(seconds)}.${tenths}`
    : `${pad(minutes)}:${pad(seconds)}.${tenths}`;
}
