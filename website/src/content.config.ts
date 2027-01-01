import { defineCollection } from "astro:content";
import { z } from "astro/zod";
import { pageLoader } from "@fumadocs/astro/loaders";
import { pageSchema } from "fumadocs-core/source/schema";

export const collections = {
  docs: defineCollection({
    loader: pageLoader(),
    schema: pageSchema.extend({
      description: z.string().min(1),
      updated: z.iso.date(),
    }),
  }),
};
