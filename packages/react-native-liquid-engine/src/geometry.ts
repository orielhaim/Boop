import { packMaterial, type GlassMaterial } from "./material";

export const MAX_GLASS_SHAPES = 8;
export const GLASS_SCENE_HEADER = 9;
export const GLASS_SHAPE_STRIDE = 14;

export type GlassCorners = readonly [
  topLeft: number,
  topRight: number,
  bottomRight: number,
  bottomLeft: number,
];

export interface GlassShape {
  x: number;
  y: number;
  width: number;
  height: number;
  radius: number | GlassCorners;
  radiusY?: number | GlassCorners;
  rotation?: number;
  kind?: "roundedRect" | "ellipse" | "continuous";
  /** Overrides this shape's share of the optical field where shapes meet. */
  material?: Partial<GlassMaterial>;
}

export interface GlassLight {
  x: number;
  y: number;
  intensity?: number;
}

export interface GlassScene {
  shapes: readonly GlassShape[];
  mergeSmoothness?: number;
  /** Gaussian standard deviation in layout points. Zero keeps the analytical field. */
  fieldSmoothing?: number;
  /** Optical mixing width independent of the geometric union. */
  materialSmoothness?: number;
  light?: GlassLight;
  lights?: readonly GlassLight[];
  material?: GlassMaterial;
}

export function shapeCorners(
  shape: GlassShape,
  vertical = false,
): GlassCorners {
  "worklet";
  const radius =
    shape.kind === "ellipse"
      ? Math.min(shape.width, shape.height) / 2
      : vertical
        ? (shape.radiusY ?? shape.radius)
        : shape.radius;
  return typeof radius === "number" ? [radius, radius, radius, radius] : radius;
}

function hasArea(shape: GlassShape) {
  "worklet";
  return (
    Number.isFinite(shape.x) &&
    Number.isFinite(shape.y) &&
    Number.isFinite(shape.width) &&
    Number.isFinite(shape.height) &&
    shape.width > 0 &&
    shape.height > 0
  );
}

export function packScene(scene: GlassScene): number[] {
  "worklet";
  const lights = scene.lights ?? (scene.light ? [scene.light] : []);
  const first = lights[0] ?? { x: -100, y: -140, intensity: 1 };
  const second = lights[1] ?? { x: 300, y: 200, intensity: 0 };
  const props = [
    scene.mergeSmoothness ?? 0,
    first.x,
    first.y,
    first.intensity ?? 1,
    second.x,
    second.y,
    second.intensity ?? 1,
    scene.fieldSmoothing ?? 0,
    scene.materialSmoothness ?? scene.mergeSmoothness ?? 0,
  ];
  const count = Math.min(scene.shapes.length, MAX_GLASS_SHAPES);
  for (let i = 0; i < count; i++) {
    const shape = scene.shapes[i];
    if (!shape || !hasArea(shape)) continue;
    const maximumCircularRadius = Math.min(shape.width, shape.height) / 2;
    const ellipse = shape.kind === "ellipse";
    const radiusX = ellipse ? maximumCircularRadius : shape.radius;
    const radiusY = ellipse ? radiusX : (shape.radiusY ?? radiusX);
    const offset = props.length;
    props.push(
      shape.x,
      shape.y,
      shape.width,
      shape.height,
      0,
      0,
      0,
      0,
      shape.rotation ?? 0,
      ellipse ? 1 : shape.kind === "continuous" ? 2 : 0,
      0,
      0,
      0,
      0,
    );
    for (let corner = 0; corner < 4; corner++) {
      const x = typeof radiusX === "number" ? radiusX : radiusX[corner];
      const y = typeof radiusY === "number" ? radiusY : radiusY[corner];
      const horizontal = x === y ? Math.min(x, maximumCircularRadius) : x;
      props[offset + 4 + corner] = horizontal;
      props[offset + 10 + corner] = x === y ? horizontal : y;
    }
  }
  return props;
}

export function packSceneOptics(
  scene: GlassScene,
  fallback: GlassMaterial,
): number[] {
  "worklet";
  const material = scene.material ?? fallback;
  const base = packMaterial(material);
  const { shapes } = scene;
  const count = Math.min(shapes.length, MAX_GLASS_SHAPES);
  for (let i = 0; i < count; i++) {
    if (!shapes[i]?.material) continue;
    const optics = base.slice();
    for (let j = 0; j < count; j++) {
      const shape = shapes[j];
      if (!shape || !hasArea(shape)) continue;
      const values = shape.material
        ? packMaterial({ ...material, ...shape.material })
        : base;
      optics.push(...values);
    }
    return optics;
  }
  return base;
}

/** The smoothing radius is in points. Two disjoint equal contours join below radius / 2. */
export function smoothUnion(a: number, b: number, radius: number): number {
  "worklet";
  if (radius <= 0) return Math.min(a, b);
  const overlap = Math.max(radius - Math.abs(a - b), 0) / radius;
  return Math.min(a, b) - overlap * overlap * radius * 0.25;
}

/** Velocity is in points per second. Stretch decays to zero when velocity settles. */
export function stretchGlassShape(
  shape: GlassShape,
  velocityX: number,
  velocityY: number,
  elasticity: number,
): GlassShape {
  "worklet";
  const stretchX = Math.min(24, Math.abs(velocityX) * 0.009) * elasticity;
  const stretchY = Math.min(24, Math.abs(velocityY) * 0.009) * elasticity;
  return {
    ...shape,
    x: shape.x - stretchX / 2,
    y: shape.y - stretchY / 2,
    width: shape.width + stretchX,
    height: shape.height + stretchY,
  };
}
