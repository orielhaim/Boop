import type { GlassScene, GlassShape } from "./geometry";
import { interpolateGlassMaterial, type GlassMaterial } from "./material";

export interface GlassSpringState {
  value: number;
  velocity: number;
}

/** Samples a damped spring from its position and velocity at a retarget. Time is in seconds. */
export function sampleGlassSpring(
  state: GlassSpringState,
  target: number,
  response: number,
  dampingRatio: number,
  seconds: number,
): GlassSpringState {
  "worklet";
  const frequency = (2 * Math.PI) / Math.max(0.001, response);
  const time = Math.max(0, seconds);
  const displacement = state.value - target;
  const decay = frequency * Math.max(0, dampingRatio);
  if (decay > frequency + 0.001) {
    const split = Math.sqrt(decay ** 2 - frequency ** 2);
    const fast = -decay - split;
    const slow = -(frequency ** 2) / (decay + split);
    const slowOffset = (state.velocity - fast * displacement) / (slow - fast);
    const a = slowOffset * Math.exp(slow * time);
    const b = (displacement - slowOffset) * Math.exp(fast * time);
    return { value: target + a + b, velocity: a * slow + b * fast };
  }
  const envelope = Math.exp(-decay * time);
  const slope = state.velocity + decay * displacement;
  const oscillation = Math.sqrt(Math.max(0, frequency ** 2 - decay ** 2));
  if (oscillation < 0.001) {
    const offset = displacement + slope * time;
    return {
      value: target + envelope * offset,
      velocity: envelope * (slope - decay * offset),
    };
  }
  const sine = Math.sin(oscillation * time);
  const cosine = Math.cos(oscillation * time);
  const offset = displacement * cosine + (slope / oscillation) * sine;
  return {
    value: target + envelope * offset,
    velocity:
      envelope *
      (slope * cosine - displacement * oscillation * sine - decay * offset),
  };
}

export interface GlassMorphProgress {
  /** Moves the incoming shape, changes its size, and shrinks the source shape. */
  geometry: number;
  /** Progress for caller-owned content deformation or opacity. */
  content: number;
  /** Interpolates source and destination optical materials. */
  optics: number;
  /** Scales the scene's merge smoothness from zero to its configured maximum. */
  merge: number;
  /** Override the source collapse independently of the incoming geometry. */
  source?: number;
  /** Override incoming corner interpolation independently of its size. */
  corners?: number;
  /** Override the growth of either axis independently of travel. */
  width?: number;
  height?: number;
}

export interface GlassMorphOrigin {
  x: number;
  y: number;
  radiusX: number;
  radiusY: number;
}

export interface GlassMorphOptions {
  /** Shape that shrinks in place as the incoming shape travels. */
  origin: GlassShape;
  /** Final shape and position of the incoming lens. */
  destination: GlassShape;
  /** Initial center and horizontal/vertical radii of the incoming lens. */
  incoming: GlassMorphOrigin;
  progress: GlassMorphProgress;
  /** Fraction of the source shape's size removed at geometry progress 1. Defaults to 1. */
  sourceShrink?: number;
  /** Maximum geometry-progress overshoot retained by the rubber band. Defaults to 0.24. */
  rubberBand?: number;
  /** Peak travel-axis stretch, in layout points. Defaults to 0. */
  jelly?: number;
  /** Maximum merge smoothing radius in layout points. Defaults to 28. */
  mergeSmoothness?: number;
  /** Peak Gaussian field smoothing, ramped by merge progress. Defaults to zero. */
  fieldSmoothing?: number;
  /** Peak optical mixing width, ramped by merge progress. Defaults to zero. */
  materialSmoothness?: number;
  sourceMaterial?: GlassMaterial;
  destinationMaterial?: GlassMaterial;
}

export interface GlassMorphFrame {
  scene: GlassScene;
  contentProgress: number;
  opticsProgress: number;
}

const clamp = (value: number, min: number, max: number) => {
  "worklet";
  return Math.min(max, Math.max(min, value));
};

export function rubberBandGlassOffset(offset: number, limit: number): number {
  "worklet";
  if (limit <= 0 || offset === 0) return 0;
  return (offset * limit) / (Math.abs(offset) + limit);
}

function rubberBandProgress(progress: number, limit: number) {
  "worklet";
  if (progress < 0) return rubberBandGlassOffset(progress, limit);
  if (progress > 1) return 1 + rubberBandGlassOffset(progress - 1, limit);
  return progress;
}

function interpolateNumber(from: number, to: number, progress: number) {
  "worklet";
  return from + (to - from) * progress;
}

function interpolateRadius(
  from: number,
  to: GlassShape["radius"],
  progress: number,
): GlassShape["radius"] {
  "worklet";
  if (typeof to === "number") return interpolateNumber(from, to, progress);
  return [
    interpolateNumber(from, to[0], progress),
    interpolateNumber(from, to[1], progress),
    interpolateNumber(from, to[2], progress),
    interpolateNumber(from, to[3], progress),
  ];
}

function scaleRadius(
  radius: GlassShape["radius"],
  scaleX: number,
  scaleY: number,
) {
  "worklet";
  if (typeof radius === "number") return radius * Math.min(scaleX, scaleY);
  return [
    radius[0] * Math.min(scaleX, scaleY),
    radius[1] * Math.min(scaleX, scaleY),
    radius[2] * Math.min(scaleX, scaleY),
    radius[3] * Math.min(scaleX, scaleY),
  ] as const;
}

/**
 * Builds a two-shape liquid transition frame from independent caller-driven progress values.
 * Keep spring ownership in the caller and invoke this from a Reanimated worklet.
 */
export function createGlassMorphScene({
  origin,
  destination,
  incoming,
  progress,
  sourceShrink = 1,
  rubberBand = 0.24,
  jelly = 0,
  mergeSmoothness = 28,
  fieldSmoothing = 0,
  materialSmoothness = 0,
  sourceMaterial,
  destinationMaterial,
}: GlassMorphOptions): GlassMorphFrame {
  "worklet";
  const geometryProgress = rubberBandProgress(
    progress.geometry,
    clamp(rubberBand, 0, 1),
  );
  const boundedGeometry = clamp(geometryProgress, -0.95, 1.95);
  const travel = clamp(boundedGeometry, 0, 1);
  const shrink =
    clamp(sourceShrink, 0, 1) * clamp(progress.source ?? travel, 0, 1);
  const corners = clamp(progress.corners ?? travel, 0, 1);
  const sourceScale = 1 - shrink;
  const sourceWidth = origin.width * sourceScale;
  const sourceHeight = origin.height * sourceScale;
  const source = {
    ...origin,
    x: origin.x + (origin.width - sourceWidth) / 2,
    y: origin.y + (origin.height - sourceHeight) / 2,
    width: sourceWidth,
    height: sourceHeight,
    radius: scaleRadius(
      origin.radius,
      sourceWidth / Math.max(origin.width, 0.001),
      sourceHeight / Math.max(origin.height, 0.001),
    ),
    radiusY:
      origin.radiusY !== undefined
        ? scaleRadius(
            origin.radiusY,
            sourceWidth / Math.max(origin.width, 0.001),
            sourceHeight / Math.max(origin.height, 0.001),
          )
        : origin.radiusY,
  };

  const centerX = interpolateNumber(
    incoming.x,
    destination.x + destination.width / 2,
    boundedGeometry,
  );
  const centerY = interpolateNumber(
    incoming.y,
    destination.y + destination.height / 2,
    boundedGeometry,
  );
  const width = interpolateNumber(
    incoming.radiusX * 2,
    destination.width,
    clamp(progress.width ?? travel, 0, 1),
  );
  const height = interpolateNumber(
    incoming.radiusY * 2,
    destination.height,
    clamp(progress.height ?? travel, 0, 1),
  );
  const jellyAmount = clamp(jelly, 0, 48) * Math.sin(Math.PI * travel);
  const dx = Math.abs(destination.x + destination.width / 2 - incoming.x);
  const dy = Math.abs(destination.y + destination.height / 2 - incoming.y);
  const stretchX = dx >= dy ? jellyAmount : jellyAmount * 0.35;
  const stretchY = dy > dx ? jellyAmount : jellyAmount * 0.35;
  const destinationRadiusY = destination.radiusY ?? destination.radius;
  const incomingShape: GlassShape = {
    ...destination,
    x: centerX - (width + stretchX) / 2,
    y: centerY - (height + stretchY) / 2,
    width: Math.max(0.001, width + stretchX),
    height: Math.max(0.001, height + stretchY),
    radius: interpolateRadius(incoming.radiusX, destination.radius, corners),
    radiusY: interpolateRadius(incoming.radiusY, destinationRadiusY, corners),
  };
  const opticsProgress = clamp(progress.optics, 0, 1);
  const material =
    sourceMaterial && destinationMaterial
      ? interpolateGlassMaterial(
          sourceMaterial,
          destinationMaterial,
          opticsProgress,
        )
      : (destinationMaterial ?? sourceMaterial);

  return {
    scene: {
      shapes: [source, incomingShape],
      mergeSmoothness: mergeSmoothness * clamp(progress.merge, 0, 1),
      fieldSmoothing: fieldSmoothing * clamp(progress.merge, 0, 1),
      materialSmoothness: materialSmoothness * clamp(progress.merge, 0, 1),
      ...(material ? { material } : {}),
    },
    contentProgress: clamp(progress.content, 0, 1),
    opticsProgress,
  };
}
