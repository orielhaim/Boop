import { getPublicKey } from "nostr-tools/pure";
import { join } from "node:path";
import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { fileURLToPath } from "node:url";
import { drizzle } from "drizzle-orm/bun-sqlite";
import { getExactRoutes } from "expo-router/build/getRoutes";
import { relayUrl } from "../src/core/nostr/relays";
import { initializeTestDatabase } from "./db-fixture";
import { callList, preference, setPreference } from "../src/db/queries";
import * as schema from "../src/db/schema";

const secret = "01".repeat(32);
const peerKey = getPublicKey(Buffer.from(secret, "hex"));
const localKey = getPublicKey(Buffer.from("02".repeat(32), "hex"));
test("fresh baseline keeps application state and enforces contact uniqueness", () => {
  using db = new Database(":memory:");
  initializeTestDatabase(db);
  initializeTestDatabase(db);
  expect(db.query("PRAGMA user_version").values()).toEqual([[7]]);
  expect(
    db.query("SELECT count(*) FROM __drizzle_migrations").values(),
  ).toEqual([[3]]);
  expect(
    db
      .query(
        "SELECT name FROM sqlite_master WHERE type = 'table' AND name <> '__drizzle_migrations' ORDER BY name",
      )
      .values()
      .flat(),
  ).toEqual([
    "call_history",
    "contacts",
    "derived_text",
    "downloads",
    "link_preview_cache",
    "outgoing_messages",
    "peer_permissions",
    "settings",
    "speech_jobs",
    "torrent_cache",
  ]);
  db.run("INSERT INTO contacts (public_key, name) VALUES (?, 'Alice')", [
    peerKey,
  ]);
  expect(() =>
    db.run("INSERT INTO contacts (public_key, name) VALUES (?, 'Duplicate')", [
      peerKey,
    ]),
  ).toThrow("UNIQUE");
});

test("queries local call history and preferences", () => {
  using sqlite = new Database(":memory:");
  initializeTestDatabase(sqlite);
  const db = drizzle(sqlite, { schema });
  db.insert(schema.contacts)
    .values({ publicKey: peerKey, name: "Alice" })
    .run();
  db.insert(schema.callHistory)
    .values({
      id: "call-1",
      peerKey,
      direction: "incoming",
      outcome: "missed",
      startedAt: 100,
    })
    .run();
  expect(callList(db).all()[0]).toMatchObject({
    peerKey,
    outcome: "missed",
  });
  setPreference(db, "theme", "dark");
  expect(preference(db, "theme")).toBe("dark");
});

test("requires a secure relay URL", () => {
  for (const invalid of [
    "",
    "relay.example",
    "ws://relay.example",
    "wss://user:password@relay.example",
    "wss:relay.example",
  ]) {
    expect(relayUrl.safeParse(invalid).success).toBe(false);
  }
});
test("Expo Router discovers the feature tabs and the separate launch route", () => {
  const context = Object.assign(() => ({}), {
    keys: () =>
      Array.from(
        new Bun.Glob("**/*.tsx").scanSync({
          cwd: fileURLToPath(new URL("../src/app", import.meta.url)),
        }),
        (path) => `./${path.replaceAll("\\", "/")}`,
      ),
    id: "boop-routes",
    resolve: (path: string) => path,
  });
  const root = getExactRoutes(context, { importMode: "lazy" });
  expect(root?.children.map((route) => route.route).sort()).toEqual([
    "(messenger)",
    "call/[key]",
    "dial-address",
    "scan",
  ]);
  const messenger = root?.children.find(
    (route) => route.route === "(messenger)",
  );
  expect(messenger?.children.map((route) => route.route).sort()).toEqual([
    "(tabs)",
    "add-contact",
    "audio-player",
    "chat/[key]",
    "connect",
    "downloads",
    "incoming-file",
    "person/[key]",
    "profile-photo/[key]",
    "requests",
    "settings",
    "shared-media",
    "social-browse/[view]",
    "social-compose",
    "social-compose/drafts",
    "social-compose/publications",
    "video-player",
  ]);
  const tabs = messenger?.children.find((route) => route.route === "(tabs)");
  expect(tabs?.children.map((route) => route.route).sort()).toEqual([
    "calls",
    "chats",
    "index",
    "people",
    "social",
  ]);
  expect(
    messenger?.children
      .find((route) => route.route === "settings")
      ?.children.map((route) => route.route)
      .sort(),
  ).toEqual([
    "about",
    "appearance",
    "calls",
    "connections",
    "connections/media-storage",
    "connections/relays/[relay]",
    "connections/relays/add",
    "connections/relays/published",
    "devices",
    "edit-profile",
    "features",
    "identity",
    "identity-keys",
    "identity/backup",
    "index",
    "language",
    "language/translation/excluded",
    "language/translation/index",
    "language/translation/models",
    "language/translation/target",
    "language/voice-transcription/index",
    "language/voice-transcription/models",
    "playback",
    "plugins",
    "plugins/torrents",
    "privacy",
    "privacy/app-lock",
    "privacy/blocked",
    "privacy/incoming-calls",
    "privacy/permissions",
    "privacy/profile-photos",
    "social/content-types",
    "social/engagement",
    "social/hidden-posts",
    "social/index",
    "social/muted-accounts",
    "social/muted-hashtags",
    "social/muted-words",
    "social/notifications",
    "social/search-privacy",
    "storage",
  ]);
});
