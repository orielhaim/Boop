import { z } from "zod";
import { providerSource } from "@/core/downloads/types";
import { torrentPayload } from "./contracts";
import { torrents } from "./descriptor";

export const torrentsSource = providerSource.extend({
  provider: z.literal(torrents.id),
  version: z.literal(1),
  payload: torrentPayload,
});
export type TorrentsDownload = z.infer<typeof torrentsSource>;
