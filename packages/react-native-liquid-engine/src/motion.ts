// Damped oscillator and transfer timings adapted from expo-glass-custom-menu (MIT).
// Distances are layout points. Time is in seconds and velocity is units/second.
export interface SpringState {
  value: number;
  velocity: number;
}

export interface SpringResponse {
  response: number;
  dampingRatio: number;
}

export interface GlassTravel extends SpringResponse {
  start: SpringState;
  target: number;
  duration: number;
}

export function springConfig(response: number, dampingRatio: number) {
  "worklet";
  const omega = (2 * Math.PI) / Math.max(0.01, response);
  return {
    mass: 1,
    stiffness: omega * omega,
    damping: 2 * omega * dampingRatio,
  };
}

/** Exact solution, including the initial momentum on each change of target. */
export function advanceGlassSpring(
  start: SpringState,
  target: number,
  seconds: number,
  response: number,
  dampingRatio: number,
): SpringState {
  "worklet";
  if (!(seconds > 0) || !Number.isFinite(seconds)) return start;
  const omega = (2 * Math.PI) / Math.max(0.01, response);
  const alpha = omega * Math.max(0, dampingRatio);
  const x = start.value - target;
  const v = start.velocity;
  const w2 = omega * omega;
  const delta = w2 - alpha * alpha;
  let c: number;
  let s: number;
  if (Math.abs(delta) < w2 * 1e-6) {
    c = Math.exp(-alpha * seconds);
    s = c * seconds;
  } else if (delta > 0) {
    const w = Math.sqrt(delta);
    const decay = Math.exp(-alpha * seconds);
    c = decay * Math.cos(w * seconds);
    s = (decay * Math.sin(w * seconds)) / w;
  } else {
    const w = Math.sqrt(-delta);
    const a = Math.exp((-alpha + w) * seconds);
    const b = Math.exp((-alpha - w) * seconds);
    c = (a + b) * 0.5;
    s = (a - b) / (2 * w);
  }
  return {
    value: target + x * c + (v + alpha * x) * s,
    velocity: v * c - (w2 * x + alpha * v) * s,
  };
}

/** A settling lens keeps its momentum on reversal and stops at the first
 * crossing of the destination. Distance may be in points or in slots. */
export function glassTravel(
  start: SpringState,
  target: number,
  { response, dampingRatio }: SpringResponse,
): GlassTravel {
  "worklet";
  const period = Math.max(0.01, response);
  const ratio = Math.max(0.1, Math.min(1, dampingRatio));
  const omega = (2 * Math.PI) / period;
  const w = omega * Math.sqrt(1 - ratio * ratio);
  const offset = start.value - target;
  const initial = start.velocity + omega * ratio * offset;
  // First positive root of x(t). Clipping each sample independently can
  // otherwise let an underdamped lens reappear after its second crossing.
  let duration = period * (1.75 / ratio);
  if (w > omega * 0.001) {
    const phase = offset === 0 ? Math.PI : Math.atan2(-offset * w, initial);
    duration = Math.min(duration, (phase > 0 ? phase : phase + Math.PI) / w);
  } else if (offset * initial < 0) {
    duration = Math.min(duration, -offset / initial);
  }
  return {
    start,
    target,
    response: period,
    dampingRatio: ratio,
    duration,
  };
}

export function sampleGlassTravel(
  travel: GlassTravel,
  time: number,
): SpringState {
  "worklet";
  const { start, target, response, dampingRatio, duration } = travel;
  if (time <= 0) return start;
  if (time >= duration) return { value: target, velocity: 0 };
  return advanceGlassSpring(start, target, time, response, dampingRatio);
}

/** Bounded drag and cross-axis compression, with unit slope at rest. */
export function glassResistance(distance: number, reach: number) {
  "worklet";
  return reach > 0 ? reach * Math.tanh(distance / reach) : 0;
}

export function deformGlass(
  width: number,
  height: number,
  dx: number,
  dy: number,
  awayX: number,
  awayY: number,
  pressure: number,
) {
  "worklet";
  const x = Math.tanh(dx / 222);
  const y = Math.tanh(dy / 222);
  const pullX = x * awayX;
  const pullY = y * awayY;
  const amount = Math.min(1, Math.min(width, height) / 86);
  return {
    dx: 15 * x * amount,
    dy: 15 * y * amount,
    width: Math.max(
      1,
      width + (14 * pullX - 16 * pullY + 2 * pressure) * amount,
    ),
    height: Math.max(
      1,
      height + (14 * pullY - 16 * pullX + 2 * pressure) * amount,
    ),
  };
}

// Each segment keeps its analytic initial conditions. Sampling never integrates
// frame deltas, so a dropped frame cannot skip a stage or lose momentum.
export type GlassSpringStage = SpringResponse & { at: number; target: number };
type Segment = GlassSpringStage & SpringState;

export function glassSpringTrack(
  start: SpringState,
  stages: readonly GlassSpringStage[],
) {
  "worklet";
  const track: Segment[] = [];
  for (let i = 0; i < stages.length; ++i) {
    const stage = stages[i];
    const previous = track[i - 1];
    const initial = previous
      ? advanceGlassSpring(
          previous,
          previous.target,
          stage.at - previous.at,
          previous.response,
          previous.dampingRatio,
        )
      : start;
    track.push({ ...stage, value: initial.value, velocity: initial.velocity });
  }
  return track;
}

export function sampleGlassTrack(
  track: readonly Segment[],
  time: number,
): SpringState {
  "worklet";
  let index = track.length - 1;
  while (index > 0 && track[index].at > time) --index;
  const stage = track[index];
  return advanceGlassSpring(
    stage,
    stage.target,
    time - stage.at,
    stage.response,
    stage.dampingRatio,
  );
}

export interface GlassMorphTuning {
  /** Natural period of the incoming body in seconds. */
  response?: number;
  dampingRatio?: number;
  /** Natural period of absorption in seconds. */
  absorbResponse?: number;
  /** Fraction of the source's short side remaining after transfer. */
  residualScale?: number;
  /** Strength of the deflection before spring recovery. */
  impulse?: number;
  /** Standard deviation of the Gaussian field, in points. */
  neck?: number;
}

const channels = [
  "travel",
  "width",
  "height",
  "roundX",
  "roundY",
  "source",
  "shrink",
  "kick",
  "recoil",
  "neck",
  "material",
  "reveal",
  "sourceInk",
  "lens",
  "haze",
] as const;
type Channel = (typeof channels)[number];
export type GlassMotionFrame = Record<Channel, number>;
export interface GlassTransition {
  tracks: Record<Channel, Segment[]>;
  duration: number;
  expanded: boolean;
}

function rest(channel: Channel, expanded: boolean) {
  "worklet";
  switch (channel) {
    case "kick":
    case "recoil":
    case "neck":
    case "haze":
    case "lens":
      return 0;
    case "sourceInk":
      return Number(!expanded);
    default:
      return Number(expanded);
  }
}

export function restingGlassMotion(expanded: boolean): GlassMotionFrame {
  "worklet";
  const frame = {} as GlassMotionFrame;
  for (const channel of channels) frame[channel] = rest(channel, expanded);
  return frame;
}

export function sampleGlassMotion(
  transition: GlassTransition,
  time: number,
): GlassMotionFrame {
  "worklet";
  if (time >= transition.duration)
    return restingGlassMotion(transition.expanded);
  const frame = {} as GlassMotionFrame;
  for (const channel of channels)
    frame[channel] = sampleGlassTrack(transition.tracks[channel], time).value;
  return frame;
}

/** Retarget from the last displayed time. The two directions have different impulses and release schedules. */
export function retargetGlassMotion(
  expanded: boolean,
  previous: GlassTransition | null,
  time: number,
  tuning: GlassMorphTuning = {},
): GlassTransition {
  "worklet";
  const open = expanded;
  const response = open
    ? Math.max(0.14, Math.min(1.2, tuning.response ?? 0.32))
    : Math.max(0.14, Math.min(1.2, tuning.absorbResponse ?? 0.37));
  const ratio = open
    ? Math.max(0.55, Math.min(1, tuning.dampingRatio ?? 0.76))
    : 0.81;
  const speed = response / (open ? 0.32 : 0.37);
  const tracks = {} as GlassTransition["tracks"];
  const stage = (target: number, period: number, damping: number, at = 0) => ({
    at: at * speed,
    target,
    response: period * speed,
    dampingRatio: damping,
  });
  const to = (
    channel: Channel,
    first: GlassSpringStage,
    second?: GlassSpringStage,
  ) => {
    const start =
      previous && time < previous.duration
        ? sampleGlassTrack(previous.tracks[channel], time)
        : {
            value: rest(channel, previous ? previous.expanded : !expanded),
            velocity: 0,
          };
    tracks[channel] = glassSpringTrack(
      start,
      second ? [first, second] : [first],
    );
  };
  const goal = Number(open);
  to("travel", stage(goal, open ? 0.32 : 0.37, ratio));
  to("width", stage(goal, open ? 0.305 : 0.32, ratio));
  to("height", stage(goal, open ? 0.335 : 0.39, ratio));
  // Keep the young surface nearly oval. The x and y corrections arrive independently.
  to(
    "roundX",
    stage(0, 0.18, 1),
    open ? stage(1, 0.302, 0.8, 0.068) : undefined,
  );
  to(
    "roundY",
    stage(0, 0.22, 0.94),
    open ? stage(1, 0.318, 0.82, 0.077) : undefined,
  );
  to("source", stage(goal, open ? 0.32 : 0.35, open ? 0.76 : 0.79));
  to("shrink", stage(goal, open ? 0.21 : 0.364, open ? 1 : 0.72));
  to("kick", stage(1, 0.14, 1), stage(0, 0.15, 0.93, 0.07));
  to("recoil", stage(open ? 0 : 1, 0.14, 1), stage(0, 0.17, 0.74, 0.105));
  to(
    "neck",
    stage(1, open ? 0.21 : 0.09, 1),
    stage(0, 0.34, 1, open ? 0.188 : 0.083),
  );
  to("material", stage(goal, open ? 0.33 : 0.176, 0.96));
  to("reveal", stage(goal, open ? 0.3 : 0.15, 1));
  to("sourceInk", stage(1 - goal, open ? 0.26 : 0.365, 0.87));
  to(
    "lens",
    stage(1, 0.135, 1),
    stage(0, open ? 0.405 : 0.28, 1, open ? 0.084 : 0.07),
  );
  to("haze", stage(1, 0.205, 1), stage(0, 0.315, 0.84, open ? 0.084 : 0.07));
  return {
    tracks,
    expanded,
    duration: (open ? Math.max(0.62, 0.48 / ratio) : 0.56) * speed,
  };
}
