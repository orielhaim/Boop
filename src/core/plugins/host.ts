import type { DownloadTransport } from "@/core/downloads/transport";
import type { ProviderDownload } from "@/core/downloads/types";
import type { Embed, MessageProvider, Plugin } from "./contracts";
import { createAssessments } from "./assessments";
import {
  registerPlugin,
  type PluginEnvironment,
  type RegisteredPlugin,
} from "./runtime";

export type { Embed, Plugin } from "./contracts";

export type MatchedEmbed = {
  id: string;
  plugin: string;
  embed: Embed;
  provider: MessageProvider;
};

export function createPluginHost(
  plugins: readonly Plugin[],
  environment: PluginEnvironment,
) {
  const ids = new Set<string>();
  const modules = new Set<string>();
  for (const {
    descriptor: { id, native },
  } of plugins) {
    if (!/^[a-z][a-z0-9_-]{0,63}$/u.test(id) || ids.has(id))
      throw new Error("Invalid or duplicate plugin ID");
    if (native && modules.has(native.module))
      throw new Error("Duplicate delivery module");
    ids.add(id);
    if (native) modules.add(native.module);
  }

  const registry = new Map<string, RegisteredPlugin>();
  const transports: Record<
    string,
    DownloadTransport<ProviderDownload>
  > = Object.create(null);
  const listeners = new Set<() => void>();
  let disposed = false;
  const policy = { links: 0, files: 0 };
  let access = environment.canAccess();
  function changed(id?: string, setting?: string) {
    if (disposed) return;
    const contributions = id ? registry.get(id)?.capabilities : undefined;
    for (const kind of ["links", "files"] as const) {
      const provider = contributions?.[kind];
      if (
        !id ||
        (provider &&
          (!setting || !provider.setting || provider.setting === setting))
      )
        policy[kind]++;
    }
    for (const notify of listeners) notify();
    environment.changed();
  }
  try {
    for (const plugin of plugins) {
      const { id, provider } = plugin.descriptor;
      const entry = registerPlugin(plugin, {
        ...environment,
        changed: (setting) => changed(id, setting),
      });
      registry.set(id, entry);
      if (provider && entry.capabilities.downloads) {
        transports[id] = {
          ...entry.capabilities.downloads,
          supportedVersions: provider.versions,
        };
      }
    }
  } catch (error) {
    for (const { runtime } of registry.values()) void runtime.dispose();
    throw error;
  }
  const entries = [...registry.values()];
  const messages = entries.flatMap(({ runtime, capabilities }) =>
    runtime.supported && capabilities.messages
      ? [
          {
            id: runtime.descriptor.id,
            provider: capabilities.messages,
            prefix: capabilities.messages.prefix.toLowerCase(),
          },
        ]
      : [],
  );
  const subscribe = (notify: () => void) => {
    listeners.add(notify);
    return () => {
      listeners.delete(notify);
    };
  };
  const assessments = createAssessments(entries, {
    subscribe,
    version: (kind) => policy[kind],
    allowed: () => !disposed && environment.canAccess(),
  });

  function providerFor(source: ProviderDownload) {
    const entry = registry.get(source.provider);
    return entry?.runtime.descriptor.provider?.versions.includes(source.version)
      ? entry
      : undefined;
  }
  return {
    entries,
    transports,
    assessments,
    subscribe,
    providerFor,
    mayMatch(text: string) {
      if (disposed || !messages.length || !text || text.length > 16_384)
        return false;
      const lower = text.toLowerCase();
      return messages.some(({ prefix }) => lower.includes(prefix));
    },
    get: (id: string) => registry.get(id),
    canTransfer: (source: ProviderDownload) =>
      providerFor(source)?.runtime.allowed() ?? false,
    canContinue: (source: ProviderDownload) =>
      providerFor(source)?.runtime.background() ?? false,
    // Matching is a bounded, local discovery step, including install prompts.
    // A live accepted message is checked again before executing any action.
    match({
      text,
      eligible,
    }: {
      text: string;
      eligible: boolean;
    }): MatchedEmbed[] {
      if (
        disposed ||
        !eligible ||
        text.length > 16_384 ||
        !text ||
        !messages.length
      )
        return [];
      const lower = text.toLowerCase();
      const found = new Map<string, MatchedEmbed>();
      for (const { id: plugin, provider, prefix } of messages) {
        if (!lower.includes(prefix)) continue;
        try {
          for (const embed of provider.match(text)) {
            const id = `${plugin}:${embed.id}`;
            if (!found.has(id)) found.set(id, { id, plugin, embed, provider });
            if (found.size === 6) return [...found.values()];
          }
        } catch {
          // A failed matcher must not suppress the message or other embeds.
          continue;
        }
      }
      return [...found.values()];
    },
    sync() {
      if (disposed) return;
      for (const { runtime } of entries) runtime.sync();
      const next = environment.canAccess();
      if (access !== next) {
        access = next;
        changed();
      }
    },
    async dispose() {
      disposed = true;
      policy.files++;
      policy.links++;
      for (const notify of listeners) notify();
      listeners.clear();
      const results = await Promise.allSettled(
        entries.map(({ runtime }) => runtime.dispose()),
      );
      for (const result of results)
        if (result.status === "rejected") throw result.reason;
    },
  };
}
export type PluginHost = ReturnType<typeof createPluginHost>;
