import { z } from "zod";

export const taskListKind = 24886;

const taskItemSchema = z
  .object({
    id: z.string().min(1).max(64),
    text: z.string().min(1).max(200),
    done: z.boolean(),
    dueAt: z.number().int().positive().nullish(),
  })
  .strict();

const taskListCreateSchema = z
  .object({
    type: z.literal("tasklist_create"),
    v: z.literal(1),
    id: z.string().min(1).max(128),
    title: z.string().min(1).max(200),
    items: z.array(taskItemSchema).min(1).max(30),
    othersCanAdd: z.boolean(),
    othersCanMark: z.boolean(),
  })
  .strict();

const taskListToggleSchema = z
  .object({
    type: z.literal("tasklist_toggle"),
    v: z.literal(1),
    listId: z.string().min(1).max(128),
    itemId: z.string().min(1).max(64),
    done: z.boolean(),
  })
  .strict();

const taskListAddSchema = z
  .object({
    type: z.literal("tasklist_add"),
    v: z.literal(1),
    listId: z.string().min(1).max(128),
    itemId: z.string().min(1).max(64),
    text: z.string().min(1).max(200),
    dueAt: z.number().int().positive().nullish(),
  })
  .strict();

const taskListDeleteSchema = z
  .object({
    type: z.literal("tasklist_delete"),
    v: z.literal(1),
    listId: z.string().min(1).max(128),
    itemId: z.string().min(1).max(64),
  })
  .strict();

const taskListEventSchema = z.discriminatedUnion("type", [
  taskListCreateSchema,
  taskListToggleSchema,
  taskListAddSchema,
  taskListDeleteSchema,
]);

export type TaskListCreateEvent = z.output<typeof taskListCreateSchema>;
export type TaskListToggleEvent = z.output<typeof taskListToggleSchema>;
export type TaskListAddEvent = z.output<typeof taskListAddSchema>;
export type TaskListDeleteEvent = z.output<typeof taskListDeleteSchema>;
export type TaskListEvent = z.output<typeof taskListEventSchema>;

export function parseTaskListEvent(raw: string): TaskListEvent | null {
  if (!raw || raw.length > 16_000) return null;
  try {
    const parsed = taskListEventSchema.safeParse(JSON.parse(raw));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

export function encodeTaskListCreate(
  input: Omit<TaskListCreateEvent, "type" | "v">,
): string {
  return JSON.stringify(
    taskListCreateSchema.parse({
      type: "tasklist_create",
      v: 1,
      ...input,
    }),
  );
}

export function encodeTaskListToggle(
  listId: string,
  itemId: string,
  done: boolean,
): string {
  return JSON.stringify(
    taskListToggleSchema.parse({
      type: "tasklist_toggle",
      v: 1,
      listId,
      itemId,
      done,
    }),
  );
}

export function encodeTaskListAdd(
  listId: string,
  itemId: string,
  text: string,
  dueAt: number | null = null,
): string {
  return JSON.stringify(
    taskListAddSchema.parse({
      type: "tasklist_add",
      v: 1,
      listId,
      itemId,
      text: text.trim(),
      dueAt,
    }),
  );
}

export function encodeTaskListDelete(listId: string, itemId: string): string {
  return JSON.stringify(
    taskListDeleteSchema.parse({
      type: "tasklist_delete",
      v: 1,
      listId,
      itemId,
    }),
  );
}

export type TaskItemState = {
  id: string;
  text: string;
  done: boolean;
  dueAt: number | null;
  addedBy: string;
  updatedBy: string | null;
};

export type TaskListState = {
  messageId: string;
  listId: string;
  creator: string;
  title: string;
  items: TaskItemState[];
  othersCanAdd: boolean;
  othersCanMark: boolean;
  doneCount: number;
  totalCount: number;
};

export type TaskListTimelineRow = {
  id: string;
  sender: string;
  text: string;
  sentAt: number;
  eventKind: number;
  deleted?: boolean;
};

export function reduceTaskLists(rows: readonly TaskListTimelineRow[]): {
  lists: Map<string, TaskListState>;
  hiddenMessageIds: Set<string>;
} {
  const hiddenMessageIds = new Set<string>();
  const createdById = new Map<
    string,
    { row: TaskListTimelineRow; data: TaskListCreateEvent }
  >();
  const events: Array<{
    row: TaskListTimelineRow;
    event: TaskListToggleEvent | TaskListAddEvent | TaskListDeleteEvent;
  }> = [];

  for (const row of rows) {
    if (row.deleted || row.eventKind !== taskListKind) continue;
    const parsed = parseTaskListEvent(row.text);
    if (!parsed) continue;
    if (parsed.type === "tasklist_create") {
      if (!createdById.has(parsed.id)) {
        createdById.set(parsed.id, { row, data: parsed });
      }
    } else {
      hiddenMessageIds.add(row.id);
      events.push({ row, event: parsed });
    }
  }

  events.sort((a, b) => a.row.sentAt - b.row.sentAt);

  const itemsByList = new Map<string, TaskItemState[]>();
  for (const [listId, { row, data }] of createdById) {
    itemsByList.set(
      listId,
      data.items.map((item) => ({
        id: item.id,
        text: item.text,
        done: item.done,
        dueAt: item.dueAt ?? null,
        addedBy: row.sender,
        updatedBy: null,
      })),
    );
  }

  for (const { row, event } of events) {
    const entry = createdById.get(event.listId);
    const items = itemsByList.get(event.listId);
    if (!entry || !items) continue;
    const creator = entry.row.sender;
    const isCreator = row.sender === creator;

    if (event.type === "tasklist_toggle") {
      if (!isCreator && !entry.data.othersCanMark) continue;
      const target = items.find((item) => item.id === event.itemId);
      if (target) {
        target.done = event.done;
        target.updatedBy = row.sender;
      }
    } else if (event.type === "tasklist_add") {
      if (!isCreator && !entry.data.othersCanAdd) continue;
      if (items.length >= 30 || items.some((item) => item.id === event.itemId))
        continue;
      items.push({
        id: event.itemId,
        text: event.text,
        done: false,
        dueAt: event.dueAt ?? null,
        addedBy: row.sender,
        updatedBy: null,
      });
    } else if (event.type === "tasklist_delete") {
      const index = items.findIndex((item) => item.id === event.itemId);
      if (index < 0) continue;
      const target = items[index];
      if (!isCreator && target.addedBy !== row.sender) continue;
      items.splice(index, 1);
    }
  }

  const lists = new Map<string, TaskListState>();
  for (const [listId, { row, data }] of createdById) {
    const items = itemsByList.get(listId) ?? [];
    const doneCount = items.filter((item) => item.done).length;
    lists.set(row.id, {
      messageId: row.id,
      listId,
      creator: row.sender,
      title: data.title,
      items,
      othersCanAdd: data.othersCanAdd,
      othersCanMark: data.othersCanMark,
      doneCount,
      totalCount: items.length,
    });
  }

  return { lists, hiddenMessageIds };
}
