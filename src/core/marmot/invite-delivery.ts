import { z } from "zod";

const count = z.number().int().nonnegative();
const account = z.string().regex(/^[a-f0-9]{64}$/);
const resolutionFailures = [
  "missing_key_package",
  "obsolete_key_package",
  "invalid_key_package",
  "incompatible_key_package",
  "missing_inbox_route",
  "incomplete",
] as const;
export const memberOutcome = z.object({
  account,
  status: z.enum(["selected", ...resolutionFailures]),
  devices: count,
});

const attempt = z.object({ account, createdMs: count });
const queued = attempt.extend({
  status: z.enum([
    "queued",
    "publishing",
    "group_commit_undelivered",
    "group_catching_up",
    "failed",
  ]),
  reason: z
    .enum([
      ...resolutionFailures,
      "too_large",
      "not_group_admin",
      "group_terminal",
      "group_unavailable",
      "no_usable_relay",
      "missing_required_capabilities",
      "blob_upload_failed",
      "stage_failed",
    ])
    .nullish(),
});
const delivery = attempt
  .extend({
    status: z.enum([
      "waiting",
      "sending",
      "relay_accepted",
      "undeliverable",
      "cancelled",
    ]),
    reason: z
      .enum([
        "no_inbox_relays",
        "refused_by_relays",
        "relays_unreachable",
        "mixed",
        "too_large",
        "key_package_retired",
        "inbox_lookup_failed",
        "proof_of_work_required",
        "superseded_by_group_change",
        "withdrawn",
      ])
      .nullish(),
    devices: count.positive(),
    accepted: count,
  })
  .refine(
    (row) =>
      row.accepted <= row.devices &&
      (row.status !== "relay_accepted" || row.accepted > 0),
  );

type Entry = z.infer<typeof queued> | z.infer<typeof delivery>;

export const invitationReport = z
  .object({
    active: z.boolean(),
    pending: z.array(queued),
    deliveries: z.array(delivery),
    expired: z.array(
      z.object({
        id: z.string().min(1),
        account,
        own: z.boolean(),
        expiredAt: count,
      }),
    ),
  })
  .transform(({ active, pending, deliveries, expired }) => {
    // A new plan may still be waiting for the group while the last Welcome
    // for that account is in MDK's delivery history. Only show the newest.
    const latest = new Map<string, Entry>();
    for (const row of [...deliveries, ...pending]) {
      const previous = latest.get(row.account);
      if (!previous || previous.createdMs <= row.createdMs)
        latest.set(row.account, row);
    }
    const rows = [...latest.values()].sort(
      (a, b) =>
        Number(a.status === "relay_accepted") -
          Number(b.status === "relay_accepted") ||
        b.createdMs - a.createdMs ||
        a.account.localeCompare(b.account),
    );
    return { active, rows, expired };
  });
