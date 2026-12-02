import type {
  FeatureConfiguration,
  FeatureId,
  FeatureLayout,
} from "./preferences";

export type FeatureDestination = FeatureId | "people";

export const featureHrefs = {
  chats: "/chats",
  calls: "/calls",
  social: "/social",
  people: "/people",
} as const satisfies Record<FeatureDestination, string>;

export function featureNavigation({ enabled, layout }: FeatureConfiguration) {
  const primary = layout.primaryOrder.filter(
    (id) =>
      id === "people" ||
      (enabled[id] && (id !== "calls" || layout.separateCalls)),
  );
  const callsInsidePeople = enabled.calls && !layout.separateCalls;
  const social: "social" | undefined = enabled.social ? "social" : undefined;
  const preferred = arrangeSocial<FeatureId>(
    layout.primaryOrder.filter((id) => id !== "people"),
    "social",
    layout.socialPlacement,
  );
  const launchIndex = preferred.indexOf(layout.launch);
  const launch: FeatureDestination =
    [...preferred.slice(launchIndex), ...preferred.slice(0, launchIndex)].find(
      (id) => enabled[id],
    ) ?? "people";
  const launchTab = launch === "calls" && callsInsidePeople ? "people" : launch;
  const launchHref =
    launch !== launchTab
      ? { pathname: featureHrefs.people, params: { section: "calls" } }
      : featureHrefs[launchTab];
  return {
    primary,
    social,
    socialPlacement: layout.socialPlacement,
    launch,
    launchTab,
    launchHref,
    callsInsidePeople,
  };
}

export function arrangeSocial<T>(
  primary: readonly T[],
  social: T | undefined,
  placement: FeatureLayout["socialPlacement"],
): T[] {
  if (social === undefined) return [...primary];
  return placement === "before" ? [social, ...primary] : [...primary, social];
}
