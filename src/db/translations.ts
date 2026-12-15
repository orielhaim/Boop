import { z } from "zod";
import type { DerivedTextCache, TextSource } from "./derived-text";

type TranslationRow = {
  messageId: string;
  targetLanguage: string;
  sourceLanguage: string;
  translatedText: string;
};
export type TranslationCache = {
  read(
    ids: string[],
    target: string,
  ): (TranslationRow & { original: string })[];
  matchesIncoming(id: string, body: string): boolean;
  store(row: TranslationRow, body: string): boolean;
  remove(id: string, target: string): void;
  clear(): void;
};

const stored = z.object({
  source: z.string(),
  body: z.string(),
});

export function createDerivedTranslations(
  cache: DerivedTextCache,
  incoming: (id: string) => TextSource | undefined,
): TranslationCache {
  return {
    read(ids, target) {
      const sources = ids
        .map(incoming)
        .filter((source) => source !== undefined);
      const hits = cache.read(`translation:${target}`, sources);
      return sources.flatMap(({ id, text: original }) => {
        const value = hits.get(id);
        if (!value) return [];
        try {
          const row = stored.parse(JSON.parse(value));
          return [
            {
              messageId: id,
              targetLanguage: target,
              sourceLanguage: row.source,
              translatedText: row.body,
              original,
            },
          ];
        } catch {
          return [];
        }
      });
    },
    matchesIncoming(id, body) {
      return incoming(id)?.text === body;
    },
    store(row, body) {
      const source = incoming(row.messageId);
      if (!source || source.text !== body) return false;
      return cache.save(
        `translation:${row.targetLanguage}`,
        source,
        JSON.stringify({
          source: row.sourceLanguage,
          body: row.translatedText,
        }),
      );
    },
    remove(id, target) {
      const source = incoming(id);
      if (source) cache.forget(source, `translation:${target}`);
    },
    clear: cache.clearTranslations,
  };
}
