import type { ComponentProps } from "react";
import type { CategoryIcon } from "@/components/ui/category-icon";
import type { Database } from "@/db";
import type { DownloadManager } from "@/core/downloads/manager";
import type { ProviderDownload } from "@/core/downloads/types";
import type { Plugin, PluginDescriptor } from "@/core/plugins/contracts";
import type { PluginRuntime } from "@/core/plugins/runtime";
import { guardianAngel } from "./guardian-angel";
import { torrents } from "./torrents/descriptor";

type Account = {
  db: Database;
  scope: string;
  downloadKey: Uint8Array;
  random(size: number): Uint8Array;
  newId(): string;
  downloads(): DownloadManager;
};

type Entry = {
  descriptor: PluginDescriptor;
  badge?: ComponentProps<typeof CategoryIcon>;
  bind(account: Account): Plugin["register"] | Promise<Plugin["register"]>;
};

// The only JS composition point. Recovery and account erasure can read the
// lightweight descriptors without mounting React, SQLite or native adapters.
export const catalog: readonly Entry[] = [
  {
    descriptor: torrents,
    badge: { category: "connections", icon: "download" },
    async bind(account) {
      const { registerTorrents } = await import("./torrents/register");
      return (runtime: PluginRuntime) => registerTorrents(runtime, account);
    },
  },
  {
    descriptor: guardianAngel.descriptor,
    badge: { category: "privacy" },
    bind: () => guardianAngel.register,
  },
];

export function pluginBadge(id: string) {
  return (
    catalog.find((entry) => entry.descriptor.id === id)?.badge ?? {
      category: "plugins" as const,
    }
  );
}

const formats = new Map(
  catalog.map(({ descriptor }) => [descriptor.id, descriptor.provider]),
);
export function providerFormat({ provider, version }: ProviderDownload) {
  const format = formats.get(provider);
  return format?.versions.includes(version) ? format : undefined;
}

export function accountPlugins(account: Account): Promise<Plugin[]> {
  return Promise.all(
    catalog.map(async ({ descriptor, bind }) => {
      try {
        return { descriptor, register: await bind(account) };
      } catch {
        return {
          descriptor,
          register: () => {
            throw new Error("PluginBindFailed");
          },
        };
      }
    }),
  );
}

export type PluginAccount = Account;
