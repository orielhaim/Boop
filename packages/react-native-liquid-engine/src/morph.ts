import {
  deformGlass,
  type GlassMorphTuning,
  type GlassMotionFrame,
} from "./motion";
import type { GlassShape } from "./geometry";

export type GlassBox = Pick<GlassShape, "x" | "y" | "width" | "height">;
export type GlassEndpoint = GlassBox & { radius: number };

export interface GlassPull {
  x: number;
  y: number;
  pressure: number;
}

export interface GlassProjection {
  destination: GlassBox;
  opacity: number;
  zoom: number;
  blur: number;
  refraction: number;
  sourceOpacity: number;
  sourceZoom: number;
  sourceBlur: number;
}

function clampUnit(value: number) {
  "worklet";
  return Math.max(0, Math.min(1, value));
}

function mix(a: number, b: number, t: number) {
  "worklet";
  return a + (b - a) * t;
}

/**
 * Resolve both lobes in a single local coordinate space. The residual lobe
 * travels inside the receiver before its field disappears. Changing endpoint
 * positions does not reset the springs or start a second animation.
 */
export function morphGlass(
  from: GlassEndpoint,
  to: GlassEndpoint,
  frame: GlassMotionFrame,
  pull?: GlassPull,
  tuning: GlassMorphTuning = {},
) {
  "worklet";
  const short = Math.min(from.width, from.height);
  const seed = Math.max(
    1,
    0.5 * short * Math.min(1, to.width / Math.max(to.height, 1)),
  );
  const x = from.x + from.width / 2;
  const y = from.y + from.height / 2;
  const vx = to.x + to.width / 2 - x;
  const vy = to.y + to.height / 2 - y;
  const length = Math.max(1, Math.hypot(vx, vy));
  const dirX = vx / length;
  const dirY = vy / length;
  const travel = Math.max(0, Math.min(1.055, frame.travel));
  const kick = Math.min(72, length * 0.34) * (tuning.impulse ?? 1);
  const sizeX = Math.max(1, mix(seed, to.width, frame.width));
  // Width firms up first. Long receivers leave as a bead, then lengthen.
  const sizeY = Math.max(
    1,
    mix(seed, to.height, frame.height * (0.62 + 0.38 * travel)),
  );
  const deform =
    pull &&
    deformGlass(
      sizeX,
      sizeY,
      pull.x,
      pull.y,
      Math.sign(vx),
      Math.sign(vy),
      pull.pressure,
    );
  const width = deform?.width ?? sizeX;
  const height = deform?.height ?? sizeY;
  const impulse = kick * frame.kick * travel;
  const cx = x + vx * travel + dirX * impulse + (deform?.dx ?? 0);
  const cy = y + vy * travel + dirY * impulse + (deform?.dy ?? 0);
  const rx = Math.max(
    0,
    Math.min(width / 2, mix(width / 2, to.radius, frame.roundX)),
  );
  const ry = Math.max(
    0,
    Math.min(height / 2, mix(height / 2, to.radius, frame.roundY)),
  );
  const body: GlassShape = {
    x: cx - width / 2,
    y: cy - height / 2,
    width,
    height,
    radius: Math.min(rx, ry),
    cornerAxes: [rx, ry],
  };

  const residual =
    Math.max(0.05, Math.min(0.65, tuning.residualScale ?? 0.25)) * short;
  const sw = Math.max(1, mix(from.width, residual, frame.shrink));
  const sh = Math.max(1, mix(from.height, residual, frame.shrink));
  const inset = Math.min(
    Math.min(to.width, to.height) / 2,
    Math.max(residual, to.radius * 0.86),
  );
  const sinkX = Math.max(
    to.x + inset,
    Math.min(to.x + to.width - inset, x + vx * 0.22),
  );
  const sinkY = Math.max(
    to.y + inset,
    Math.min(to.y + to.height - inset, y + vy * 0.22),
  );
  const recoil =
    -Math.min(28, short * 0.64) * frame.recoil * (tuning.impulse ?? 1);
  const sigma =
    Math.max(0, Math.min(tuning.neck ?? 17, short * 0.43)) *
    clampUnit(frame.neck);
  // The ellipse inscribed in the body supplies a conservative contact point
  // even at an oblique corner. Limit the gap before the neck can tear.
  const dx = mix(x, sinkX, frame.source) + dirX * recoil - cx;
  const dy = mix(y, sinkY, frame.source) + dirY * recoil - cy;
  const distance = Math.max(0.001, Math.hypot(dx, dy));
  const reach =
    distance / Math.max(0.001, 2 * Math.hypot(dx / width, dy / height));
  const slack = reach + Math.min(sw, sh) / 2 + sigma * 0.76 - distance;
  const stretch = Math.max(
    0,
    1 + (slack - Math.hypot(slack, Math.min(6, sigma))) / (2 * distance),
  );
  const origin: GlassShape = {
    x: cx + dx * stretch - sw / 2,
    y: cy + dy * stretch - sh / 2,
    width: sw,
    height: sh,
    radius: Math.min(
      sw / 2,
      sh / 2,
      mix(from.radius, short / 2, clampUnit(frame.shrink)),
    ),
  };
  const progress = clampUnit(frame.material);
  const reveal = clampUnit(frame.reveal);
  const sourceInk = clampUnit(frame.sourceInk);
  const haze = clampUnit(frame.haze);
  const zoom = 1 + mix(0.59, 0.2, clampUnit((to.height - 215) / 305)) * haze;
  const projection: GlassProjection = {
    destination: to,
    opacity: reveal,
    zoom,
    blur: 15 * (1 - reveal) + 4.5 * haze,
    refraction: clampUnit(frame.lens),
    sourceOpacity: sourceInk,
    sourceZoom: 1 + (zoom - 1) * 0.65,
    sourceBlur: 4 * (1 - sourceInk) + 1.6 * haze,
  };
  const absorbed =
    frame.shrink === 1 &&
    frame.source === 1 &&
    frame.neck === 0 &&
    sourceInk === 0;
  return { body, origin, fusionSigma: sigma, progress, projection, absorbed };
}

export function packProjection(frame: GlassProjection) {
  "worklet";
  const dest = frame.destination;
  return [
    dest.x,
    dest.y,
    dest.width,
    dest.height,
    frame.opacity,
    frame.zoom,
    frame.blur,
    frame.refraction,
    frame.sourceOpacity,
    frame.sourceZoom,
    frame.sourceBlur,
  ];
}
