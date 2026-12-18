import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { drizzle } from "drizzle-orm/bun-sqlite";
import {
  createChatPreferences,
  chatPresentationSaveDelayMs,
} from "../src/core/marmot/chat-preferences";
import { preference } from "../src/db/queries";
import * as schema from "../src/db/schema";
import { initializeTestDatabase } from "./db-fixture";

function setup(sqlite: Database) {
  initializeTestDatabase(sqlite);
  sqlite.exec(`
    CREATE TABLE presentation_write_count (count INTEGER NOT NULL);
    INSERT INTO presentation_write_count VALUES (0);
    CREATE TRIGGER count_presentation_insert AFTER INSERT ON settings
      WHEN NEW.key = 'chat.presentation'
      BEGIN UPDATE presentation_write_count SET count = count + 1; END;
    CREATE TRIGGER count_presentation_update AFTER UPDATE ON settings
      WHEN NEW.key = 'chat.presentation'
      BEGIN UPDATE presentation_write_count SET count = count + 1; END;
  `);
  return drizzle(sqlite, { schema });
}

function writeCount(sqlite: Database) {
  return (
    sqlite.query("SELECT count FROM presentation_write_count").get() as {
      count: number;
    }
  ).count;
}

test("the inbox reads hidden previews once and observes only committed changes", () => {
  using sqlite = new Database(":memory:");
  initializeTestDatabase(sqlite);
  sqlite.exec(`INSERT INTO settings (key, value) VALUES
    ('chat.hidden.first', '["secret"]'),
    ('chat.hidden.other', '["other"]'),
    ('chat.listened.first', '["played"]')`);
  const queries: string[] = [];
  const db = drizzle(sqlite, {
    schema,
    logger: { logQuery: (sql) => queries.push(sql) },
  });
  const preferences = createChatPreferences(db);
  queries.length = 0;
  for (let index = 0; index < 80; index++)
    expect(preferences.hidden(String(index))).toEqual([]);
  expect(preferences.hidden("first")).toEqual(["secret"]);
  expect(queries).toHaveLength(1);
  const snapshot = preferences.hiddenSnapshot();
  preferences.markListened("first", "second");
  expect(preferences.hiddenSnapshot()).toBe(snapshot);
  preferences.hide("first", "hidden");
  expect(preferences.hiddenSnapshot()).not.toBe(snapshot);
  expect(snapshot.get("first")).toEqual(["secret"]);
  expect(preferences.hidden("first")).toEqual(["secret", "hidden"]);
  preferences.retire();
  expect(preferences.hidden("first")).toEqual([]);
});

test("appearance updates are live immediately and persist once after idle", async () => {
  using sqlite = new Database(":memory:");
  const db = setup(sqlite);
  const preferences = createChatPreferences(db);
  const changes: ReturnType<typeof preferences.presentation>[] = [];
  const unsubscribe = preferences.subscribePresentation(() =>
    changes.push(preferences.presentation()),
  );

  preferences.setPresentation("textSize", 19);
  preferences.setPresentation("textSize", 22);
  preferences.setPresentation("rounding", 20);

  expect(preferences.presentation()).toEqual({
    textSize: 22,
    rounding: 20,
    palette: "boop",
    contours: true,
  });
  expect(changes).toHaveLength(3);
  expect(preference(db, "chat.presentation")).toBeNull();
  expect(writeCount(sqlite)).toBe(0);

  await Bun.sleep(chatPresentationSaveDelayMs + 40);

  expect(preference(db, "chat.presentation")).toBe(
    JSON.stringify({
      textSize: 22,
      rounding: 20,
      palette: "boop",
      contours: true,
    }),
  );
  expect(writeCount(sqlite)).toBe(1);
  preferences.setPresentation("textSize", 22);
  expect(preferences.flushPresentation()).toBe(true);
  expect(writeCount(sqlite)).toBe(1);
  unsubscribe();
});

test("palette and pattern changes coalesce with sliders and survive reopening an account", () => {
  using sqlite = new Database(":memory:");
  const db = setup(sqlite);
  const preferences = createChatPreferences(db);
  preferences.setPresentation("palette", "iris");
  preferences.setPresentation("contours", false);
  preferences.setPresentation("rounding", 12);
  expect(writeCount(sqlite)).toBe(0);
  preferences.retire();
  expect(writeCount(sqlite)).toBe(1);
  const reopened = createChatPreferences(db);
  expect(reopened.presentation()).toEqual({
    textSize: 16,
    rounding: 12,
    palette: "iris",
    contours: false,
  });
  reopened.setPresentation("palette", "slate");
  reopened.setPresentation("palette", "iris");
  reopened.flushPresentation();
  expect(writeCount(sqlite)).toBe(1);
  reopened.retire();
});

test("reverting before flush cancels the write and slider values snap to steps", () => {
  using sqlite = new Database(":memory:");
  const db = setup(sqlite);
  const preferences = createChatPreferences(db);

  preferences.setPresentation("textSize", 24);
  preferences.setPresentation("textSize", 16);
  expect(preferences.flushPresentation()).toBe(true);
  expect(preference(db, "chat.presentation")).toBeNull();
  expect(writeCount(sqlite)).toBe(0);

  preferences.setPresentation("rounding", 19);
  expect(preferences.presentation()).toEqual({
    textSize: 16,
    rounding: 20,
    palette: "boop",
    contours: true,
  });
  expect(preferences.flushPresentation()).toBe(true);
  expect(preference(db, "chat.presentation")).toBe(
    JSON.stringify({
      textSize: 16,
      rounding: 20,
      palette: "boop",
      contours: true,
    }),
  );
  expect(writeCount(sqlite)).toBe(1);
});

test("flush failures stay observable and can be retried without stale state", () => {
  using sqlite = new Database(":memory:");
  const db = setup(sqlite);
  const preferences = createChatPreferences(db);
  sqlite.exec(`
    CREATE TRIGGER reject_presentation BEFORE INSERT ON settings
      WHEN NEW.key = 'chat.presentation'
      BEGIN SELECT RAISE(ABORT, 'forced presentation failure'); END;
  `);
  let notifications = 0;
  const unsubscribe = preferences.subscribePresentation(() => notifications++);

  preferences.setPresentation("textSize", 24);
  expect(preferences.presentation()).toEqual({
    textSize: 24,
    rounding: 18,
    palette: "boop",
    contours: true,
  });
  expect(preferences.flushPresentation()).toBe(false);
  expect(preferences.presentationSaveFailed()).toBe(true);
  expect(writeCount(sqlite)).toBe(0);

  sqlite.exec("DROP TRIGGER reject_presentation");
  expect(preferences.flushPresentation()).toBe(true);
  expect(preferences.presentationSaveFailed()).toBe(false);
  expect(preference(db, "chat.presentation")).toBe(
    JSON.stringify({
      textSize: 24,
      rounding: 18,
      palette: "boop",
      contours: true,
    }),
  );
  expect(writeCount(sqlite)).toBe(1);
  expect(notifications).toBeGreaterThanOrEqual(3);
  unsubscribe();
});

test("idle-save failures are contained and leave the latest value retryable", async () => {
  using sqlite = new Database(":memory:");
  const db = setup(sqlite);
  const preferences = createChatPreferences(db);
  sqlite.exec(`
    CREATE TRIGGER reject_presentation BEFORE INSERT ON settings
      WHEN NEW.key = 'chat.presentation'
      BEGIN SELECT RAISE(ABORT, 'forced presentation failure'); END;
  `);

  preferences.setPresentation("rounding", 24);
  await Bun.sleep(chatPresentationSaveDelayMs + 40);

  expect(preferences.presentationSaveFailed()).toBe(true);
  expect(preferences.presentation()).toEqual({
    textSize: 16,
    rounding: 24,
    palette: "boop",
    contours: true,
  });
  expect(writeCount(sqlite)).toBe(0);
  sqlite.exec("DROP TRIGGER reject_presentation");
  expect(preferences.flushPresentation()).toBe(true);
  expect(preferences.presentationSaveFailed()).toBe(false);
  expect(writeCount(sqlite)).toBe(1);
});

test("retirement flushes pending state and cancels later database work", async () => {
  using sqlite = new Database(":memory:");
  const db = setup(sqlite);
  const preferences = createChatPreferences(db);

  preferences.setPresentation("rounding", 26);
  expect(preferences.retire()).toBe(true);
  expect(writeCount(sqlite)).toBe(1);
  sqlite.close();

  expect(preferences.setPresentation("textSize", 28)).toBe(false);
  await Bun.sleep(chatPresentationSaveDelayMs + 40);
  expect(preferences.presentationSaveFailed()).toBe(false);
});
