import type {
  MessageProvider,
  PluginCapabilities,
} from "@/core/plugins/contracts";
import type { PluginRuntime } from "@/core/plugins/runtime";
import { torrentMetadataCache } from "@/db/torrents";
import type { PluginAccount } from "../catalog";
import { TorrentCard } from "./card";
import { siblings, torrentPayload } from "./contracts";
import { createTorrentDownloads } from "./downloads";
import { matchTorrents, type TorrentEmbed } from "./magnets";
import { createTorrents } from "./service";
import { torrentsSource } from "./source";

export function registerTorrents(
  runtime: PluginRuntime,
  account: PluginAccount,
): PluginCapabilities {
  const retained = () =>
    account
      .downloads()
      .snapshot()
      .flatMap((source) => {
        const result = torrentsSource.safeParse(source);
        return result.success ? [result.data.payload] : [];
      });
  const service = createTorrents(runtime, {
    newId: account.newId,
    cache: torrentMetadataCache(
      account.db,
      account.downloadKey,
      account.random,
    ),
    pinned: () => retained().map((job) => job.torrentId),
  });
  const transport = createTorrentDownloads(
    account.scope,
    service,
    ({ payload }) =>
      retained().some(
        (job) =>
          job.torrentId === payload.torrentId &&
          job.fileIndex !== payload.fileIndex,
      ),
  );
  const messages: MessageProvider<TorrentEmbed> = {
    prefix: "magnet:?",
    match: matchTorrents,
    render: (props) => <TorrentCard {...props} torrents={service} />,
  };
  return {
    messages,
    downloads: {
      ...transport,
      allowBackground: true,
      exportable: true,
      relatedTo(source) {
        const parsed = torrentPayload.safeParse(source.payload);
        if (!parsed.success) return;
        const { torrentId, fileIndex } = parsed.data;
        const metadata = service.cached(torrentId);
        const nearby = metadata && siblings(metadata.files, fileIndex);
        if (!nearby?.size) return;
        return (candidate) => {
          const sibling = torrentPayload.safeParse(candidate.payload);
          return (
            sibling.success &&
            sibling.data.torrentId === torrentId &&
            nearby.has(sibling.data.fileIndex)
          );
        };
      },
    },
    storage: {
      title: "torrentStorage",
      clearLabel: "torrentClearCache",
      bytes: service.cacheBytes,
      clear: service.clearCache,
    },
    onAccessLost: service.onAccessLost,
    onSuspend: service.onSuspend,
    onDispose: service.onDispose,
  };
}
