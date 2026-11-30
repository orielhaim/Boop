import { preference, setPreference } from "@/db/queries";
import * as schema from "@/db/schema";
import { inArray } from "drizzle-orm";
import type { BaseSQLiteDatabase } from "drizzle-orm/sqlite-core";
import { z } from "zod";

export const featureIds = ["chats", "calls", "social"] as const;
export type FeatureId = (typeof featureIds)[number];
const featureId = z.enum(featureIds);
const primaryDestination = z.enum(["chats", "people", "calls"]);
export type PrimaryDestination = z.infer<typeof primaryDestination>;
const preferredOrder = z
  .array(primaryDestination)
  .length(3)
  .refine((order) => new Set(order).size === 3);
const arrangement = z.object({
  primaryOrder: preferredOrder,
  socialPlacement: z.enum(["before", "after"]),
  separateCalls: z.boolean(),
  launch: featureId,
});
const configuration = z.object({
  enabled: z.object({
    chats: z.boolean(),
    calls: z.boolean(),
    social: z.boolean(),
  }),
  layout: arrangement,
});

export type FeatureConfiguration = z.infer<typeof configuration>;
export type FeatureLayout = z.infer<typeof arrangement>;

const defaultLayout: FeatureLayout = {
  primaryOrder: ["chats", "people", "calls"],
  socialPlacement: "after",
  separateCalls: false,
  launch: "chats",
};
const defaultEnabled = { chats: true, calls: true, social: false };
const key = "features.configuration";
const legacy = {
  chats: "chat.enabled",
  separateCallsTab: "calls.separate-tab",
  launch: "calls.default-screen",
};
const recoverConfiguration = z
  .object({
    enabled: z
      .object({
        chats: configuration.shape.enabled.shape.chats.catch(
          defaultEnabled.chats,
        ),
        calls: configuration.shape.enabled.shape.calls.catch(
          defaultEnabled.calls,
        ),
        social: configuration.shape.enabled.shape.social.catch(
          defaultEnabled.social,
        ),
      })
      .catch(defaultEnabled),
    layout: z
      .object({
        primaryOrder: preferredOrder.catch(defaultLayout.primaryOrder),
        socialPlacement: arrangement.shape.socialPlacement.catch(
          defaultLayout.socialPlacement,
        ),
        separateCalls: z.boolean().catch(defaultLayout.separateCalls),
        launch: featureId.catch(defaultLayout.launch),
      })
      .catch(defaultLayout),
  })
  .catch({ enabled: defaultEnabled, layout: defaultLayout });

function readConfiguration(raw: string): FeatureConfiguration {
  let saved: unknown;
  try {
    saved = JSON.parse(raw);
  } catch {}
  return recoverConfiguration.parse(saved);
}

export function createFeaturePreferences<Result>(
  db: BaseSQLiteDatabase<"sync", Result, typeof schema>,
) {
  const stored = preference(db, key);
  let current =
    stored === null
      ? db.transaction((tx) => {
          const separateCalls =
            preference(tx, legacy.separateCallsTab) === "on";
          const startsWithCalls = preference(tx, legacy.launch) === "calls";
          const initial: FeatureConfiguration = {
            enabled: {
              ...defaultEnabled,
              chats: preference(tx, legacy.chats) !== "false",
            },
            layout: {
              ...defaultLayout,
              separateCalls,
              launch: startsWithCalls ? "calls" : "chats",
              primaryOrder: separateCalls
                ? startsWithCalls
                  ? ["calls", "chats", "people"]
                  : ["chats", "calls", "people"]
                : defaultLayout.primaryOrder,
            },
          };
          setPreference(tx, key, JSON.stringify(initial));
          tx.delete(schema.settings)
            .where(inArray(schema.settings.key, Object.values(legacy)))
            .run();
          return initial;
        })
      : readConfiguration(stored);
  const listeners = new Set<() => void>();

  function save(next: FeatureConfiguration) {
    const validated = configuration.parse(next);
    const json = JSON.stringify(validated);
    if (JSON.stringify(current) === json) return;
    setPreference(db, key, json);
    current = validated;
    for (const listener of listeners) listener();
  }

  return {
    getSnapshot: () => current,
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    setEnabled(id: FeatureId, enabled: boolean) {
      save({ ...current, enabled: { ...current.enabled, [id]: enabled } });
    },
    setLayout(patch: Partial<FeatureLayout>) {
      save({ ...current, layout: { ...current.layout, ...patch } });
    },
    movePrimary(id: PrimaryDestination, relativeTo: PrimaryDestination) {
      const primaryOrder = current.layout.primaryOrder.map((other) =>
        other === id ? relativeTo : other === relativeTo ? id : other,
      );
      save({ ...current, layout: { ...current.layout, primaryOrder } });
    },
    restoreLayout() {
      save({
        ...current,
        layout: { ...defaultLayout, launch: current.layout.launch },
      });
    },
  };
}
