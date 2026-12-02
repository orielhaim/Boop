import { z } from "zod";
import { probeRelayHealth } from "@/core/social/native";
import { relayUrl } from "./relays";

const healthSchema = z.object({
  connectivity: z.enum(["reachable", "unreachable", "timeout"]),
  protocol: z.enum(["compatible", "restricted", "unverified"]),
  latencyMs: z
    .number()
    .nonnegative()
    .nullish()
    .transform((value) => value ?? undefined),
});

export type RelayHealth = z.infer<typeof healthSchema>;

export async function checkRelayHealth(
  account: string,
  address: string,
  signal?: AbortSignal,
): Promise<RelayHealth> {
  return healthSchema.parse(
    await probeRelayHealth(account, relayUrl.parse(address), signal),
  );
}
