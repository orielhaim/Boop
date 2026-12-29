import { describe, expect, it } from "bun:test";
import {
  marmotRelayHealthSchema,
  type MarmotRelayHealth,
  type MarmotRelayRepairProposal,
  marmotRelayRepairProposalSchema,
  marmotRelayRepairOutcomeSchema,
} from "../src/core/marmot/relay-contract";

describe("MDK relay host contract", () => {
  it("keeps persisted relay health and NIP-11 summary fields", () => {
    const health: MarmotRelayHealth = {
      inboxList: "published",
      rows: [
        {
          url: "wss://relay.example",
          roles: ["inbox", "write"],
          state: "healthy",
          fault: null,
          liveness: "connected",
          checkedAtUnix: 1_800_000_000,
          checking: false,
          lastHealthyUnix: 1_800_000_000,
          unhealthySinceUnix: null,
          consecutiveFailures: 0,
          capabilities: {
            nip11Status: "available",
            effectiveMaxEventBytes: 262_144,
            maxContentLength: 262_154,
            minPowDifficulty: 12,
            authRequired: false,
            paymentRequired: false,
            restrictedWrites: false,
            supportsNegentropy: true,
            name: "Relay",
            software: "example",
            version: "1.0",
          },
        },
      ],
      warnings: [],
      highestSeverity: null,
      fallsBackToDefaults: false,
      activeHighestSeverity: null,
    };
    expect(marmotRelayHealthSchema.parse(health)).toEqual(health);
    const partial = {
      inboxPublished: true,
      nip65Published: false,
      inboxError: null,
      nip65Error: "publish",
      health,
    };
    expect(marmotRelayRepairOutcomeSchema.parse(partial)).toEqual(partial);
    expect(marmotRelayRepairOutcomeSchema.safeParse(undefined).success).toBe(
      false,
    );
  });

  it("preserves the native proposal id, list changes, roles and exact raw tags", () => {
    const proposal: MarmotRelayRepairProposal = {
      scope: "all",
      mode: "applicable",
      proposalId: "a".repeat(64),
      baseInboxEventId: "inbox-head",
      baseNip65EventId: null,
      baseInboxCreatedAt: 12,
      baseNip65CreatedAt: null,
      inboxChanges: [
        {
          disposition: "removed",
          url: "wss://old.example",
          rawFields: ["r", "wss://old.example", "read", "write"],
          roles: ["write", "read"],
          reason: "retired",
        },
      ],
      nip65Changes: [],
      adding: [
        {
          url: "wss://new.example",
          roles: ["inbox"],
          reason: "restores_minimum_redundancy",
        },
      ],
      removing: [],
      retaining: [],
    };
    expect(marmotRelayRepairProposalSchema.parse(proposal)).toEqual(proposal);
  });
});
