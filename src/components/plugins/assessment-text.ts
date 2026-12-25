import type { TFunction } from "i18next";
import type { Assessment } from "@/core/plugins/contracts";
import { isolateText } from "@/i18n/format";

const levels = {
  low: "assessmentLow",
  unknown: "assessmentUnknown",
  caution: "assessmentCaution",
  high: "assessmentHigh",
} as const;

// Only the displayed copy is escaped. The original is preserved for Copy,
// assessments and the surface's existing authorized Open handler.
export function displayUntrusted(value: string) {
  const visible = value.replace(/[\p{Cc}\p{Cf}\u034f\u2028\u2029]/gu, "\ufffd");
  return isolateText(
    visible.length > 1024 ? visible.slice(0, 1024) + "…" : visible,
  );
}

// One decision, with every distinct finding. A low assessment from another
// provider must never obscure an inconclusive result or a warning.
export function assessmentSummary(
  reports: readonly Assessment[],
  t: TFunction<"settings">,
) {
  if (!reports.length) return;
  const rank = { low: 0, unknown: 1, caution: 2, high: 3 };
  const level = reports.reduce<Assessment["level"]>(
    (worst, report) =>
      rank[report.level] > rank[worst] ? report.level : worst,
    "low",
  );
  const hosts = [...new Set(reports.flatMap((report) => report.host ?? []))];
  const types = [
    ...new Set(reports.flatMap((report) => report.detectedType ?? [])),
  ];
  return {
    level,
    title: t(levels[level]),
    host: hosts.length === 1 ? hosts[0] : undefined,
    details: [
      ...(hosts.length > 1
        ? hosts.map((host) =>
            t("linkDestination", { host: displayUntrusted(host) }),
          )
        : []),
      ...types.map((type) =>
        t("fileIdentified", { type: displayUntrusted(type) }),
      ),
      ...new Set(
        reports.flatMap((report) => report.reasons.map((reason) => t(reason))),
      ),
    ],
    notes: [
      ...new Set(
        reports.flatMap((report) => (report.note ? t(report.note) : [])),
      ),
    ],
  };
}

export function linkHeading(url: string, host?: string) {
  const raw = displayUntrusted(url);
  if (
    !host ||
    [
      "https://" + host,
      "https://" + host + "/",
      "http://" + host,
      "http://" + host + "/",
    ].includes(url.toLowerCase())
  ) {
    return { title: raw };
  }
  return { title: displayUntrusted(host), detail: raw };
}
