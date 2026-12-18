import { z } from "zod";
import { relayUrl, secureRelays } from "./relays";

const defaultRelays: readonly string[] = ["wss://boopy.orielhaim.com/"];
export const initialAccountRelays: RelayConfiguration = {
  general: defaultRelays,
  write: defaultRelays,
  inbox: defaultRelays,
  discovery: defaultRelays,
};

export const discoveryPreference = "relay.discovery";
export const callInboxDisabledPreference = "relay.calls.disabled";
export const callHandoffPreference = "relay.calls.handoff";
export const featureRelaysPreference = "relay.features.v1";

export const relayPurposes = ["chats", "calls", "social"] as const;
export type RelayPurpose = (typeof relayPurposes)[number];
export const featureRelaySchema = z.object({
  url: relayUrl,
  enabled: z.boolean().default(true),
  purposes: z.array(z.enum(relayPurposes)).max(relayPurposes.length),
  read: z.boolean(),
  write: z.boolean(),
  discovery: z.boolean(),
  inbox: z.boolean().default(true),
});
const featureRelayList = z.array(featureRelaySchema).max(64);
export type FeatureRelay = z.infer<typeof featureRelaySchema>;

export function readFeatureRelays(
  value: string | null,
): FeatureRelay[] | undefined {
  if (value === null) return undefined;
  try {
    return featureRelayList.parse(JSON.parse(value));
  } catch {
    return [];
  }
}

export function featureRelayConfiguration(
  relays: readonly FeatureRelay[],
  purpose: RelayPurpose,
  inbox: readonly string[] = [],
): RelayConfiguration {
  const assigned = relays.filter(
    (relay) => relay.enabled && relay.purposes.includes(purpose),
  );
  const general = assigned.filter(({ read }) => read).map(({ url }) => url);
  return {
    general,
    write: assigned.filter(({ write }) => write).map(({ url }) => url),
    discovery: assigned
      .filter(({ discovery }) => discovery)
      .map(({ url }) => url),
    inbox: assigned
      .filter((relay) => relay.read && relay.inbox && inbox.includes(relay.url))
      .map(({ url }) => url),
  };
}

export type RelayConfiguration = {
  general: readonly string[];
  write: readonly string[];
  inbox: readonly string[];
  discovery: readonly string[];
};

export function readDiscovery(value: string | null): readonly string[] {
  if (value === null) return initialAccountRelays.discovery;
  try {
    return relayUrl.array().parse(JSON.parse(value));
  } catch {
    return initialAccountRelays.discovery;
  }
}

const callHandoff = z
  .array(z.tuple([relayUrl, z.number().int().positive()]))
  .max(12);
export type CallHandoff = z.infer<typeof callHandoff>;

export function readCallHandoff(value: string | null): CallHandoff {
  if (value === null) return [];
  try {
    return callHandoff.parse(JSON.parse(value));
  } catch {
    return [];
  }
}

export function sameRelays(a: readonly string[], b: readonly string[]) {
  return a.length === b.length && a.every((url) => b.includes(url));
}

export function relayRoutes(configuration: RelayConfiguration) {
  return secureRelays([...configuration.discovery, ...configuration.general]);
}
