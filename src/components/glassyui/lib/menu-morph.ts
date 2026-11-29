import {
  sampleGlassSpring,
  type GlassSpringState,
} from "react-native-liquid-engine/motion";

type Leg = {
  from: GlassSpringState;
  target: number;
  response: number;
  damping: number;
};

type Channel = Leg & {
  release?: Leg & { at: number };
};

export type MenuMorph = Record<
  | "travel"
  | "sourceSize"
  | "pinch"
  | "corner"
  | "kick"
  | "sourceKick"
  | "rows"
  | "lens"
  | "blur"
  | "neck"
  | "overlay",
  Channel
>;

function at(channel: Channel, time: number) {
  "worklet";
  const release = channel.release;
  const leg = release && time >= release.at ? release : channel;
  return sampleGlassSpring(
    leg.from,
    leg.target,
    leg.response,
    leg.damping,
    release && leg === release ? time - release.at : time,
  );
}

export function createMenuMorph(
  open: boolean,
  speed: number,
  damping: number | undefined,
  previous: MenuMorph | null,
  elapsed: number,
  wasOpen: boolean,
): MenuMorph {
  "worklet";
  const spring = (
    key: keyof MenuMorph,
    rest: number,
    target: number,
    response: number,
    ratio: number,
    release?: { at: number; target: number; response: number; ratio: number },
  ): Channel => {
    const from = previous
      ? at(previous[key], elapsed)
      : { value: rest, velocity: 0 };
    const leg = { from, target, response: response * speed, damping: ratio };
    if (!release) return leg;
    const delay = release.at * speed;
    return {
      ...leg,
      release: {
        at: delay,
        from: at(leg, delay),
        target: release.target,
        response: release.response * speed,
        damping: release.ratio,
      },
    };
  };
  const target = Number(open);
  const start = Number(wasOpen);
  const ratio =
    damping === undefined
      ? open
        ? 0.75
        : 0.8
      : Math.min(1, Math.max(0.15, damping / 26));
  const response = open ? 0.32 : 0.35;
  return {
    travel: spring("travel", start, target, response, ratio),
    sourceSize: spring(
      "sourceSize",
      start,
      target,
      open ? 0.21 : response,
      open ? 1 : ratio,
    ),
    pinch: spring("pinch", 0, open ? 0 : 1, response, ratio),
    corner: spring(
      "corner",
      start,
      0,
      response,
      ratio,
      open ? { at: 0.07, target: 1, response, ratio } : undefined,
    ),
    kick: spring("kick", 0, 1, 0.14, 1, {
      at: 0.07,
      target: 0,
      response: 0.14,
      ratio: 1,
    }),
    sourceKick: spring(
      "sourceKick",
      0,
      Number(!open),
      0.14,
      1,
      open ? undefined : { at: 0.105, target: 0, response: 0.14, ratio: 1 },
    ),
    rows: spring("rows", start, target, open ? 0.3 : 0.15, 1),
    lens: spring("lens", open ? 1 : 0, 1, 0.14, 1, {
      at: open ? 0.084 : 0.07,
      target: 0,
      response: open ? 0.42 : 0.28,
      ratio: 1,
    }),
    blur: spring("blur", 0, 1, 0.21, 1, {
      at: open ? 0.084 : 0.07,
      target: 0,
      response: 0.315,
      ratio: 0.8,
    }),
    neck: spring("neck", 0, 1, open ? 0.21 : 0.07, 1, {
      at: open ? 0.21 : 0.07,
      target: 0,
      response: 0.42,
      ratio: 1,
    }),
    overlay: spring(
      "overlay",
      1,
      1,
      0.1,
      1,
      open ? undefined : { at: 0.16, target: 0, response: 0.13, ratio: 1 },
    ),
  };
}

export function readMenuMorph(
  morph: MenuMorph | null,
  elapsed: number,
  open: boolean,
) {
  "worklet";
  if (!morph) {
    const target = Number(open);
    return {
      travel: target,
      sourceSize: target,
      pinch: 0,
      corner: target,
      kick: 0,
      sourceKick: 0,
      rows: target,
      lens: 0,
      blur: 0,
      neck: 0,
      overlay: target,
    };
  }
  return {
    travel: at(morph.travel, elapsed).value,
    sourceSize: at(morph.sourceSize, elapsed).value,
    pinch: at(morph.pinch, elapsed).value,
    corner: at(morph.corner, elapsed).value,
    kick: at(morph.kick, elapsed).value,
    sourceKick: at(morph.sourceKick, elapsed).value,
    rows: at(morph.rows, elapsed).value,
    lens: at(morph.lens, elapsed).value,
    blur: at(morph.blur, elapsed).value,
    neck: at(morph.neck, elapsed).value,
    overlay: at(morph.overlay, elapsed).value,
  };
}
