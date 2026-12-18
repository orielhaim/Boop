export type RelayStatus =
  | "connected"
  | "connecting"
  | "offline"
  | "unknown"
  | "disabled"
  | "blocked"
  | "mixed";

// A relay can be assigned to several features, and a feature can use several
// relays. Ignore inactive routes in either direction, but never imply that an
// unobserved or partially connected route is healthy.
export function summarizeConnections(
  states: readonly RelayStatus[],
): RelayStatus {
  let summary: RelayStatus = "disabled";
  for (const state of states) {
    if (state === "disabled") continue;
    if (summary !== "disabled" && summary !== state) return "mixed";
    summary = state;
  }
  return summary;
}
