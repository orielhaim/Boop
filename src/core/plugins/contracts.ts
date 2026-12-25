import type { ReactNode } from "react";
import type { ParseKeys } from "i18next";
import type { DownloadTransport } from "@/core/downloads/transport";
import type { DownloadSource, ProviderDownload } from "@/core/downloads/types";
import type { en } from "@/i18n/locales/en";
import type { PluginRuntime } from "./runtime";

type Labels = typeof en.settings;
export type PluginLabel = {
  [Key in keyof Labels]: Labels[Key] extends string
    ? Labels[Key] extends `${string}{{${string}`
      ? never
      : Extract<Key, ParseKeys<"settings">>
    : never;
}[keyof Labels];

export type PluginSetting = {
  title: PluginLabel;
  detail?: PluginLabel;
  requires?: string;
  preference?: string;
} & (
  | { kind: "toggle"; default: boolean }
  | {
      kind: "choice";
      default: string;
      options: readonly { value: string; label: PluginLabel }[];
    }
);

// This part of a provider has to work before an account is mounted, and
// after the optional native code was removed (recovery, deletion, playback).
export type ProviderFormat = {
  versions: readonly number[];
  directory?: string;
  key(source: ProviderDownload): string;
  group?(source: ProviderDownload): string | undefined;
};

export type PluginDescriptor = {
  id: string;
  title: PluginLabel;
  description: PluginLabel;
  notice?: PluginLabel;
  native?: { module: string; abi: number };
  enabledPreference?: string;
  settings: Readonly<Record<string, PluginSetting>>;
  provider?: ProviderFormat;
};

export type Embed<Payload = unknown> = {
  id: string;
  payload: Payload;
};

export type MessageTarget = {
  group: string;
  message: string;
  sourceId: string;
};
export type EmbedProps<E extends Embed = Embed> = MessageTarget & {
  eligible: boolean;
  embed: E;
  renderFiles(files: readonly DownloadSource[]): ReactNode;
  authorize<T>(
    signal: AbortSignal,
    work: (payload: E["payload"], signal: AbortSignal) => Promise<T>,
  ): Promise<T>;
};

export type MessageProvider<E extends Embed = Embed> = {
  prefix: string;
  match(text: string): readonly E[];
  render(props: EmbedProps<E>): ReactNode;
};

export type LinkSubject = { url: string; label?: string };
export type FileSubject = { name: string; type: string; path?: string };
export type Assessment = {
  level: "low" | "caution" | "high" | "unknown";
  reasons: readonly PluginLabel[];
  note?: PluginLabel;
  detectedType?: string;
  host?: string;
};
export type AssessmentProvider<T> = {
  // Settings requiring this toggle form its policy group. A provider
  // without a toggle observes all settings of its plugin.
  setting?: string;
  assess(subject: T, signal: AbortSignal): Promise<Assessment>;
};

export type PluginCapabilities = {
  messages?: MessageProvider;
  links?: AssessmentProvider<LinkSubject>;
  files?: AssessmentProvider<FileSubject>;
  downloads?: DownloadTransport<ProviderDownload> & {
    allowBackground?: boolean;
    exportable?: boolean;
    // Bind one lookup while the owner has the container metadata in memory.
    relatedTo?(
      source: ProviderDownload,
    ): ((candidate: ProviderDownload) => boolean) | undefined;
  };
  storage?: {
    title: PluginLabel;
    clearLabel: PluginLabel;
    bytes(): number;
    clear(): void;
  };
  onAccessLost?(): void;
  onSuspend?(): Promise<void>;
  onDispose?(): void;
};

export type Plugin = {
  descriptor: PluginDescriptor;
  register(runtime: PluginRuntime): PluginCapabilities;
};
