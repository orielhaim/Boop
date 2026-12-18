import { expect, test } from "bun:test";
import {
  controlLabels,
  searchSettings,
  settingsDirectory,
} from "@/components/settings/directory";
import { summarizeConnections } from "@/core/nostr/relay-status";
import { i18n, namespaces } from "@/i18n";

test("settings shortcuts respect route guards and include no duplicate destinations", () => {
  const index = settingsDirectory({ social: true, chats: true });
  const routes = index.map((item) => item.route);
  expect(new Set(routes).size).toBe(routes.length);
  expect(routes).toContain("/settings/social/search-privacy");
  expect(routes).toContain("/settings/identity/backup");
  const limited = settingsDirectory({ social: false, chats: false });
  for (const item of limited) {
    expect(item.route).not.toMatch(
      /^\/settings\/(social|language\/|identity\/backup)/,
    );
  }
  expect(
    limited.some((item) => item.route === "/settings/language"),
  ).toBeTrue();
});

test("search ranks titles first, matches across breadcrumbs and ignores Hebrew vowel marks", () => {
  const categories = [
    { title: "Connections", detail: "Relays and media", nested: false },
    { title: "Published relays", detail: "Connections", nested: true },
    { title: "Relays", detail: "Settings", nested: true },
    { title: "שָׂפָה", detail: "שפת האפליקציה", nested: false },
  ];
  expect(
    searchSettings(categories, "  RELAYs  ").map((row) => row.title),
  ).toEqual(["Relays", "Published relays", "Connections"]);
  expect(searchSettings(categories, "published connec")).toEqual([
    categories[1],
  ]);
  expect(searchSettings(categories, "שפה")).toEqual([categories[3]]);
  expect(searchSettings(categories, "")).toEqual([
    categories[0],
    categories[3],
  ]);
});

test("control names lead to one localized result per destination and preserve its guards", () => {
  for (const lng of ["en", "he"] as const) {
    const t = i18n.getFixedT(lng, namespaces);
    const all = settingsDirectory({ social: false, chats: true }).map(
      (row) => ({
        ...row,
        title: t(row.titleKey),
        detail: t(row.detailKey),
        controls: controlLabels(row.route).map((key) => t(key)),
      }),
    );
    for (const [key, route] of [
      ["settings:messageTextSize", "/settings/appearance"],
      ["security:appLock", "/settings/privacy"],
      ["security:messageRequests", "/settings/privacy"],
      ["common:microphone", "/settings/privacy/permissions"],
      ["security:importIdentityKey", "/settings/identity"],
    ] as const) {
      const label = t(key);
      const results = searchSettings(all, label);
      expect(results[0]).toMatchObject({ route, title: label, nested: true });
      expect(results.filter((row) => row.route === route)).toHaveLength(1);
    }
    expect(searchSettings(all, t("social:moderation.filterSpam"))).toEqual([]);
  }
});

test("connection summaries ignore inactive assignments without hiding partial availability", () => {
  expect(summarizeConnections([])).toBe("disabled");
  expect(summarizeConnections(["disabled", "connected"])).toBe("connected");
  expect(summarizeConnections(["unknown", "connected"])).toBe("mixed");
  expect(summarizeConnections(["offline", "connected"])).toBe("mixed");
  expect(summarizeConnections(["unknown", "disabled"])).toBe("unknown");
});
