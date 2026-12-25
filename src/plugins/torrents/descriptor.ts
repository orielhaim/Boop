import type { PluginDescriptor } from "@/core/plugins/contracts";
import { torrentPayload } from "./contracts";

export const torrents = {
  id: "torrents",
  native: { module: "torrents", abi: 1 },
  enabledPreference: "torrentsEnabled",
  title: "torrents",
  description: "torrentsDescription",
  notice: "torrentPrivacyNotice",
  settings: {
    resolution: {
      kind: "choice",
      title: "torrentResolutionPolicy",
      preference: "torrentResolution",
      default: "onTap",
      options: [
        { value: "onTap", label: "torrentOnTap" },
        { value: "automatic", label: "torrentAutomatic" },
      ],
    },
  },
  provider: {
    directory: "torrent-downloads",
    versions: [1],
    key({ payload }) {
      const { torrentId, fileIndex } = torrentPayload.parse(payload);
      return `${torrentId}:${fileIndex}`;
    },
    group({ payload }) {
      return torrentPayload.safeParse(payload).data?.torrentId;
    },
  },
} as const satisfies PluginDescriptor;
