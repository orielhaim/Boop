import type { BaseSQLiteDatabase } from "drizzle-orm/sqlite-core";
import { createStore } from "zustand/vanilla";
import { preference, setPreference } from "@/db/queries";
import type * as schema from "@/db/schema";
import type { AppLanguage } from "@/i18n";
import { languageCode } from "./service";

const preferenceKey = "chats.translation";
type TranslationPreferences = {
  automatic: boolean;
  target: string;
  excludedSources: string[];
};

const languageTag = /^[a-z]{2,3}(?:-[a-z]{2,8})?$/;

function parse(
  value: string | null | undefined,
  language: AppLanguage,
): TranslationPreferences {
  let saved: unknown;
  try {
    saved = value ? JSON.parse(value) : null;
  } catch {
    saved = null;
  }
  if (
    saved &&
    typeof saved === "object" &&
    "target" in saved &&
    typeof saved.target === "string" &&
    languageTag.test(saved.target)
  ) {
    const excluded = "excludedSources" in saved ? saved.excludedSources : null;
    return {
      automatic: "automatic" in saved && saved.automatic === true,
      target: saved.target,
      excludedSources: Array.isArray(excluded)
        ? [
            ...new Set(
              excluded.flatMap((tag: unknown) =>
                typeof tag === "string" && languageTag.test(tag)
                  ? [languageCode(tag)]
                  : [],
              ),
            ),
          ].sort()
        : [],
    };
  }
  return { automatic: false, target: language, excludedSources: [] };
}

export function createTranslationPreferences<Result>(
  db: BaseSQLiteDatabase<"sync", Result, typeof schema>,
  language: AppLanguage,
) {
  const value = preference(db, preferenceKey);
  const initial = parse(value, language);
  if (value === null) setPreference(db, preferenceKey, JSON.stringify(initial));
  const store = createStore(() => initial);
  function update(patch: Partial<TranslationPreferences>) {
    const next = { ...store.getState(), ...patch };
    setPreference(db, preferenceKey, JSON.stringify(next));
    store.setState(next, true);
  }
  return {
    subscribe: store.subscribe,
    getState: store.getState,
    setAutomatic: (automatic: boolean) => update({ automatic }),
    setTarget: (target: string) => update({ target }),
    toggleSource(code: string) {
      const excluded = new Set(store.getState().excludedSources);
      const source = languageCode(code);
      if (excluded.has(source)) excluded.delete(source);
      else excluded.add(source);
      update({ excludedSources: [...excluded].sort() });
    },
  };
}
