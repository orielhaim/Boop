export type TabFrame = {
  from?: string;
  to?: string;
  sign: 1 | -1;
};

export type TabIntent = {
  name: string;
  confirmed: boolean;
};

// A measured page can slide on the UI thread while the router checks tabPress.
// Transfer focus as it settles, so a React commit can't interrupt fast motion.
// Cold pages and reduced motion require an immediate navigation commit.
export function tabToFocus(
  intent: TabIntent | undefined,
  frame: TabFrame,
  progress: number,
  canSlide: boolean,
) {
  "worklet";
  if (!intent?.confirmed) return;
  if (canSlide && (frame.to !== intent.name || progress < 0.8)) return;
  return intent.name;
}

export type TabTravel =
  | { kind: "unchanged" }
  | { kind: "settle"; frame: TabFrame }
  | { kind: "slide"; frame: TabFrame; start: number };

export function tabActionVisibility(
  { from, to }: TabFrame,
  progress: number,
  routes: readonly string[],
) {
  "worklet";
  const incoming = to !== undefined && routes.includes(to);
  if (from === undefined || incoming === routes.includes(from))
    return incoming ? 1 : 0;
  const value = Math.max(0, Math.min(1, progress));
  return incoming ? value : 1 - value;
}

// A registered tab is not necessarily in the router's mounted route list.
// Preloading an existing tab can wipe its params, including People → Calls.
export function nextPrimaryTab(state: {
  routeNames: readonly string[];
  routes: readonly { name: string }[];
}) {
  return (["chats", "people"] as const).find(
    (name) =>
      state.routeNames.includes(name) &&
      !state.routes.some((route) => route.name === name),
  );
}

export function resolveTabPressTarget(
  state: {
    index: number;
    routeNames: readonly string[];
    routes: readonly { name: string; key: string }[];
  },
  name: string,
  href: string,
) {
  // Expo Router creates a registered route's instance on its first visit.
  if (!state.routeNames.includes(name)) return undefined;
  return {
    eventTarget: state.routes.find((route) => route.name === name)?.key ?? href,
    selected: state.routes[state.index]?.name === name,
  };
}

export function nextTabTravel(
  previous: TabFrame,
  progress: number,
  active: string | undefined,
  physicalOrder: readonly string[],
  reduceMotion: boolean,
): TabTravel {
  "worklet";
  const last = physicalOrder.indexOf(previous.to ?? "");
  const selected = physicalOrder.indexOf(active ?? "");
  if (reduceMotion || last < 0 || selected < 0)
    return { kind: "settle", frame: { to: active, sign: 1 } };
  if (previous.to === active) return { kind: "unchanged" };
  const sign = selected > last ? 1 : -1;
  const reversing = active === previous.from && sign === -previous.sign;
  return {
    kind: "slide",
    frame: { from: previous.to, to: active, sign },
    start: reversing ? 1 - progress : 0,
  };
}
