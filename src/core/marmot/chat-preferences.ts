import type { BaseSQLiteDatabase } from "drizzle-orm/sqlite-core";
import type * as schema from "@/db/schema";
import { preference, setPreference } from "@/db/queries";
import { settings } from "@/db/schema";
import { eq, sql } from "drizzle-orm";
import { z } from "zod";

const presentationKey = "chat.presentation";
const hiddenPrefix = "chat.hidden.";
const noMessages: readonly string[] = [];
const groupCreationKey = (group: string) => `chat.created.${group}`;
export const chatPresentationSaveDelayMs = 220;
export const chatPalettes = ["boop", "tide", "iris", "rose", "slate"] as const;
export type ChatPalette = (typeof chatPalettes)[number];

export const chatPresentationControls = {
  textSize: { min: 12, max: 28, step: 1, initial: 16 },
  rounding: { min: 0, max: 28, step: 2, initial: 18 },
};

const presentationValue = (control: keyof typeof chatPresentationControls) => {
  const { min, max, step, initial } = chatPresentationControls[control];
  return z.number().int().min(min).max(max).multipleOf(step).catch(initial);
};

const chatPresentation = z.object({
  textSize: presentationValue("textSize"),
  rounding: presentationValue("rounding"),
  palette: z.enum(chatPalettes).catch("boop"),
  contours: z.boolean().catch(true),
});

export type ChatPresentation = z.infer<typeof chatPresentation>;

function readPresentation<Result>(
  db: BaseSQLiteDatabase<"sync", Result, typeof schema>,
): ChatPresentation {
  try {
    return chatPresentation.parse(
      JSON.parse(preference(db, presentationKey) ?? "{}"),
    );
  } catch {
    return chatPresentation.parse({});
  }
}

export function createChatPreferences<Result>(
  db: BaseSQLiteDatabase<"sync", Result, typeof schema>,
  conversationKey: (group: string) => string = (group) => group,
) {
  const listeners = new Set<() => void>();
  const presentationListeners = new Set<() => void>();
  let presentation = readPresentation(db);
  let savedPresentation = presentation;
  let presentationTimer: ReturnType<typeof setTimeout> | undefined;
  let presentationDirty = false;
  let presentationSaveFailed = false;
  let retired = false;
  const messageLists = new Map<string, readonly string[]>();
  const messageIds = z.array(z.string());
  let hiddenGroups: ReadonlyMap<string, readonly string[]> | undefined;
  function notifyPresentation() {
    for (const listener of presentationListeners) listener();
  }
  function samePresentation(a: ChatPresentation, b: ChatPresentation) {
    return (
      a.textSize === b.textSize &&
      a.rounding === b.rounding &&
      a.palette === b.palette &&
      a.contours === b.contours
    );
  }
  function clearPresentationTimer() {
    clearTimeout(presentationTimer);
    presentationTimer = undefined;
  }
  function flushPresentation(): boolean {
    clearPresentationTimer();
    if (retired || !presentationDirty) return !presentationDirty;
    try {
      setPreference(db, presentationKey, JSON.stringify(presentation));
      savedPresentation = presentation;
      presentationDirty = false;
      if (presentationSaveFailed) {
        presentationSaveFailed = false;
        notifyPresentation();
      }
      return true;
    } catch {
      if (!presentationSaveFailed) {
        presentationSaveFailed = true;
        notifyPresentation();
      }
      return false;
    }
  }
  function schedulePresentationSave() {
    clearPresentationTimer();
    presentationTimer = setTimeout(() => {
      presentationTimer = undefined;
      flushPresentation();
    }, chatPresentationSaveDelayMs);
  }
  function parseList(value: string): readonly string[] {
    try {
      return messageIds.parse(JSON.parse(value));
    } catch {
      // A corrupt presentation preference has no effect on native history.
      return noMessages;
    }
  }
  function hiddenSnapshot() {
    if (!hiddenGroups) {
      const rows = db
        .select()
        .from(settings)
        .where(sql`${settings.key} GLOB ${hiddenPrefix + "*"}`)
        .all();
      hiddenGroups = new Map(
        rows.map(({ key, value }) => [
          key.slice(hiddenPrefix.length),
          parseList(value),
        ]),
      );
    }
    return hiddenGroups;
  }
  function list(group: string, kind: "pin" | "hidden" | "listened") {
    if (retired) return noMessages;
    group = conversationKey(group);
    if (kind === "hidden") return hiddenSnapshot().get(group) ?? noMessages;
    const key = `chat.${kind}.${group}`;
    const cached = messageLists.get(key);
    if (cached) return cached;
    const items = parseList(preference(db, key) ?? "[]");
    messageLists.set(key, items);
    return items;
  }
  function setMessage(
    group: string,
    kind: "pin" | "hidden" | "listened",
    id: string,
    present: boolean,
  ) {
    if (retired) return;
    group = conversationKey(group);
    const current = list(group, kind);
    if (current.includes(id) === present) return;
    const next =
      present && kind === "listened"
        ? [...current.slice(-1999), id]
        : present
          ? [...current, id]
          : current.filter((item) => item !== id);
    const key = `chat.${kind}.${group}`;
    setPreference(db, key, JSON.stringify(next));
    if (kind === "hidden")
      hiddenGroups = new Map(hiddenSnapshot()).set(group, next);
    else messageLists.set(key, next);
    for (const listener of listeners) listener();
  }
  return {
    // A restore can stitch two chats for which this device already has
    // preferences. Merge once in the account DB, preserving local hiding.
    reconcileGroups(stable: (id: string) => string) {
      if (retired) return;
      db.transaction((tx) => {
        const rows = tx
          .select()
          .from(settings)
          .where(sql`${settings.key} GLOB 'chat.*'`)
          .all();
        const groups = new Set<string>();
        for (const row of rows) {
          const match =
            /^chat\.(pin|hidden|listened|created)\.([a-f0-9]+)$/u.exec(row.key);
          if (!match) continue;
          const [, kind, group] = match;
          const root = stable(group);
          if (root === group) continue;
          const key = "chat." + kind + "." + root;
          const original = preference(tx, key);
          if (kind === "created") {
            const values = [Number(original), Number(row.value)].filter(
              (value) => Number.isSafeInteger(value) && value > 0,
            );
            if (values.length)
              setPreference(tx, key, String(Math.min(...values)));
          } else {
            const merged = [
              ...new Set([
                ...parseList(original ?? "[]"),
                ...parseList(row.value),
              ]),
            ];
            setPreference(
              tx,
              key,
              JSON.stringify(
                kind === "listened" ? merged.slice(-2000) : merged,
              ),
            );
          }
          tx.delete(settings).where(eq(settings.key, row.key)).run();
          groups.add(root);
        }
        for (const group of groups) {
          const hidden = new Set(
            parseList(preference(tx, hiddenPrefix + group) ?? "[]"),
          );
          const key = "chat.pin." + group;
          const pins = parseList(preference(tx, key) ?? "[]");
          if (pins.some((id) => hidden.has(id)))
            setPreference(
              tx,
              key,
              JSON.stringify(pins.filter((id) => !hidden.has(id))),
            );
        }
      });
      messageLists.clear();
      hiddenGroups = undefined;
      return () => {
        for (const listener of listeners) listener();
      };
    },
    presentation: () => presentation,
    setPresentation(
      ...[control, value]:
        | [keyof typeof chatPresentationControls, number]
        | ["palette", ChatPalette]
        | ["contours", boolean]
    ) {
      if (retired) return false;
      let snapped: ChatPresentation[keyof ChatPresentation] = value;
      if (control === "textSize" || control === "rounding") {
        const { min, max, step } = chatPresentationControls[control];
        const clamped = Math.max(min, Math.min(max, value));
        snapped = min + Math.round((clamped - min) / step) * step;
      }
      const next = chatPresentation.parse({
        ...presentation,
        [control]: snapped,
      });
      if (next[control] === presentation[control]) return true;
      presentation = next;
      presentationDirty = !samePresentation(next, savedPresentation);
      presentationSaveFailed = false;
      if (presentationDirty) schedulePresentationSave();
      else clearPresentationTimer();
      notifyPresentation();
      return true;
    },
    flushPresentation,
    retire() {
      if (retired) return !presentationDirty;
      const saved = flushPresentation();
      clearPresentationTimer();
      retired = true;
      messageLists.clear();
      hiddenGroups = new Map();
      return saved;
    },
    presentationSaveFailed: () => presentationSaveFailed,
    subscribePresentation(listener: () => void) {
      presentationListeners.add(listener);
      return () => {
        presentationListeners.delete(listener);
      };
    },
    hiddenSnapshot,
    pinned: (group: string) => list(group, "pin"),
    hidden: (group: string) => list(group, "hidden"),
    listened: (group: string) => list(group, "listened"),
    markListened: (group: string, id: string) =>
      setMessage(group, "listened", id, true),
    setPin: (group: string, id: string, present: boolean) =>
      setMessage(group, "pin", id, present),
    hide(group: string, id: string) {
      setMessage(group, "pin", id, false);
      setMessage(group, "hidden", id, true);
    },
    recordGroupCreation(group: string, createdAt: number) {
      if (retired) return;
      setPreference(
        db,
        groupCreationKey(conversationKey(group)),
        String(createdAt),
      );
    },
    clearGroupCreation(group: string) {
      if (retired) return;
      db.delete(settings)
        .where(eq(settings.key, groupCreationKey(conversationKey(group))))
        .run();
    },
    groupCreatedAt(group: string) {
      if (retired) return undefined;
      return z.coerce
        .number()
        .int()
        .positive()
        .safeParse(preference(db, groupCreationKey(conversationKey(group))))
        .data;
    },
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
}
