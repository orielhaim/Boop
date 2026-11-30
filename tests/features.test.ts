import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { drizzle } from "drizzle-orm/bun-sqlite";
import { featureNavigation } from "../src/core/features/navigation";
import { createFeaturePreferences } from "../src/core/features/preferences";
import { preference, setPreference } from "../src/db/queries";
import * as schema from "../src/db/schema";
import { initializeTestDatabase } from "./db-fixture";

function database(sqlite: Database) {
  initializeTestDatabase(sqlite);
  return drizzle(sqlite, { schema });
}

test("migrates account preferences while preserving other settings", () => {
  using sqlite = new Database(":memory:");
  const db = database(sqlite);
  setPreference(db, "chat.enabled", "false");
  setPreference(db, "calls.separate-tab", "on");
  setPreference(db, "calls.default-screen", "calls");
  setPreference(db, "chat.presentation", '{"textSize":20}');
  const features = createFeaturePreferences(db);

  expect(features.getSnapshot()).toEqual({
    enabled: { chats: false, calls: true, social: false },
    layout: {
      primaryOrder: ["calls", "chats", "people"],
      separateCalls: true,
      socialPlacement: "after",
      launch: "calls",
    },
  });
  for (const key of [
    "chat.enabled",
    "calls.separate-tab",
    "calls.default-screen",
  ])
    expect(preference(db, key)).toBeNull();
  expect(preference(db, "chat.presentation")).toBe('{"textSize":20}');
});

test("persists layout and revokes only the selected feature for this account", () => {
  using first = new Database(":memory:");
  using second = new Database(":memory:");
  const db = database(first);
  const features = createFeaturePreferences(db);
  const otherAccount = createFeaturePreferences(database(second));
  features.setLayout({
    socialPlacement: "before",
    separateCalls: true,
    launch: "social",
  });
  features.movePrimary("calls", "people");
  features.setEnabled("social", true);

  const enabled = features.getSnapshot();
  const observed: ReturnType<typeof features.getSnapshot>[] = [];
  const unsubscribe = features.subscribe(() =>
    observed.push(features.getSnapshot()),
  );
  features.setEnabled("calls", false);
  features.setEnabled("social", false);
  features.setEnabled("calls", true);
  features.setEnabled("social", true);
  unsubscribe();

  expect(observed.map((snapshot) => snapshot.enabled)).toEqual([
    { chats: true, calls: false, social: true },
    { chats: true, calls: false, social: false },
    { chats: true, calls: true, social: false },
    { chats: true, calls: true, social: true },
  ]);
  expect(features.getSnapshot()).toEqual(enabled);
  expect(createFeaturePreferences(db).getSnapshot()).toEqual(enabled);
  expect(otherAccount.getSnapshot().enabled).toEqual({
    chats: true,
    calls: true,
    social: false,
  });
  expect(otherAccount.getSnapshot().layout.separateCalls).toBe(false);

  features.restoreLayout();
  expect(features.getSnapshot()).toEqual({
    enabled: enabled.enabled,
    layout: {
      primaryOrder: ["chats", "people", "calls"],
      separateCalls: false,
      socialPlacement: "after",
      launch: "social",
    },
  });
});

test("all eight feature combinations resolve a visible launch tab in both Calls layouts", () => {
  using sqlite = new Database(":memory:");
  const { layout } = createFeaturePreferences(database(sqlite)).getSnapshot();
  for (const chats of [false, true]) {
    for (const calls of [false, true]) {
      for (const social of [false, true]) {
        for (const separateCalls of [false, true]) {
          const navigation = featureNavigation({
            enabled: { chats, calls, social },
            layout: { ...layout, separateCalls, launch: "social" },
          });
          expect(navigation.primary).toEqual([
            ...(chats ? ["chats" as const] : []),
            "people",
            ...(calls && separateCalls ? ["calls" as const] : []),
          ]);
          expect(navigation.social).toBe(social ? "social" : undefined);
          expect(navigation.callsInsidePeople).toBe(calls && !separateCalls);
          expect(navigation.launch).toBe(
            social ? "social" : chats ? "chats" : calls ? "calls" : "people",
          );
          if (navigation.launch === "calls" && !separateCalls) {
            expect(navigation.launchTab).toBe("people");
            expect(navigation.launchHref).toEqual({
              pathname: "/people",
              params: { section: "calls" },
            });
          }
        }
      }
    }
  }
});

test("invalid persisted geometry is repaired independently of valid feature states", () => {
  using sqlite = new Database(":memory:");
  const db = database(sqlite);
  setPreference(
    db,
    "features.configuration",
    JSON.stringify({
      enabled: { chats: false, calls: true, social: false },
      layout: {
        primaryOrder: ["calls", "calls", "people"],
        socialPlacement: "before",
        launch: "invalid",
      },
    }),
  );
  const { enabled, layout } = createFeaturePreferences(db).getSnapshot();
  expect(enabled.chats).toBe(false);
  expect(layout.primaryOrder).toEqual(["chats", "people", "calls"]);
  expect(layout.socialPlacement).toBe("before");
  expect(layout.launch).toBe("chats");
});
