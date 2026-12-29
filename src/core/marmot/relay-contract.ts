import { z } from "zod";

const severity = z.enum(["notice", "warning", "critical"]);
const reason = z.enum([
  "retired",
  "invalid",
  "unsafe",
  "failing",
  "persistently_unreachable",
  "event_limit_too_small",
  "restricts_senders",
  "requires_high_pow",
  "excess_count",
  "restores_minimum_redundancy",
]);
const relayRole = z.enum(["inbox", "write", "read"]);
const relayCapabilities = z.object({
  nip11Status: z.enum(["unknown", "available", "unavailable", "malformed"]),
  effectiveMaxEventBytes: z.number().nullish(),
  maxContentLength: z.number().nullish(),
  minPowDifficulty: z.number().nullish(),
  authRequired: z.boolean(),
  paymentRequired: z.boolean(),
  restrictedWrites: z.boolean(),
  supportsNegentropy: z.boolean(),
  name: z.string().nullish(),
  software: z.string().nullish(),
  version: z.string().nullish(),
});
export const marmotRelayHealthSchema = z.object({
  inboxList: z.enum(["unknown", "published"]),
  rows: z.array(
    z.object({
      url: z.string(),
      roles: relayRole.array(),
      state: z.enum([
        "unchecked",
        "healthy",
        "suspected",
        "failing",
        "not_allowed",
      ]),
      fault: z
        .enum([
          "retired",
          "invalid",
          "unsafe",
          "authentication_required",
          "payment_required",
          "restricted",
          "unreachable",
          "timed_out",
          "unexplained",
        ])
        .nullish(),
      liveness: z.enum(["unknown", "connecting", "connected", "offline"]),
      checkedAtUnix: z.number().nullish(),
      checking: z.boolean(),
      lastHealthyUnix: z.number().nullish(),
      unhealthySinceUnix: z.number().nullish(),
      consecutiveFailures: z.number(),
      capabilities: relayCapabilities,
    }),
  ),
  warnings: z.array(
    z.object({
      kind: z.enum([
        "inbox_list_empty",
        "no_allowed_inbox_relay",
        "inbox_relays_not_allowed",
        "single_inbox_relay",
        "inbox_relay_failing",
        "too_many_inbox_relays",
        "too_many_relays",
        "inbox_relay_unreachable",
        "all_inbox_relays_unreachable",
        "nip65_relay_unreachable",
        "nip65_relays_not_allowed",
        "relay_event_limit_too_small",
        "inbox_relay_restricts_senders",
        "relay_requires_high_pow",
      ]),
      severity,
      relays: z.array(z.string()),
      actions: z.array(z.string()),
      observedValue: z.number().nullish(),
      recommendedValue: z.number().nullish(),
      dismissed: z.boolean(),
      affectedRelaysFingerprint: z.string(),
      dismissedUntilUnix: z.number().nullish(),
    }),
  ),
  highestSeverity: severity.nullish(),
  fallsBackToDefaults: z.boolean(),
  activeHighestSeverity: severity.nullish(),
});
export type MarmotRelayHealth = z.infer<typeof marmotRelayHealthSchema>;
const relayRepairEntry = z.object({
  url: z.string(),
  roles: relayRole.array(),
  reason: reason.nullish(),
});
const relayRepairTagChange = z.object({
  disposition: z.enum(["retained", "removed", "added"]),
  url: z.string().nullish(),
  rawFields: z.array(z.string()),
  roles: relayRole.array(),
  reason: reason.nullish(),
});
export const marmotRelayRepairProposalSchema = z.object({
  scope: z.enum(["all", "inbox_only", "nip65_only"]),
  mode: z.enum(["applicable", "no_changes", "manual_review"]),
  proposalId: z.string().regex(/^[0-9a-f]{64}$/),
  baseInboxEventId: z.string().nullish(),
  baseNip65EventId: z.string().nullish(),
  baseInboxCreatedAt: z.number().nullish(),
  baseNip65CreatedAt: z.number().nullish(),
  inboxChanges: relayRepairTagChange.array(),
  nip65Changes: relayRepairTagChange.array(),
  adding: relayRepairEntry.array(),
  removing: relayRepairEntry.array(),
  retaining: relayRepairEntry.array(),
});
export type MarmotRelayRepairProposal = z.infer<
  typeof marmotRelayRepairProposalSchema
>;

export const marmotRelayRepairOutcomeSchema = z.object({
  inboxPublished: z.boolean(),
  nip65Published: z.boolean(),
  inboxError: z.string().nullish(),
  nip65Error: z.string().nullish(),
  health: marmotRelayHealthSchema,
});
export type MarmotRelayRepairOutcome = z.infer<
  typeof marmotRelayRepairOutcomeSchema
>;
