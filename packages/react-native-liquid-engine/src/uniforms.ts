import type { Uniforms } from "react-native-skia";
import {
  MAX_GLASS_SHAPES,
  packGlassEffects,
  packScene,
  packSceneOptics,
  type GlassScene,
} from "./geometry";
import { type GlassColor, type GlassMaterial } from "./material";
const clamp = (n: number, low: number, high: number) => {
  "worklet";
  return Number.isFinite(n) ? Math.max(low, Math.min(high, n)) : low;
};

function materialUniforms(m: number[], i: number) {
  "worklet";
  return {
    optics: [
      clamp(m[i], 0, 36),
      clamp(m[i + 1], -2, 2),
      clamp(m[i + 2], 0, 80),
      clamp(m[i + 3], 0, 36),
    ],
    colorControls: [
      clamp(m[i + 6], 0, 3),
      clamp(m[i + 7], 0, 3),
      clamp(m[i + 8], 0, 3),
      clamp(m[i + 9], -1, 2),
    ],
    lighting: [
      clamp(m[i + 10], 0, 1),
      clamp(m[i + 11], 0, 1),
      clamp(m[i + 12], 0, 16),
      clamp(m[i + 13], 0, 1),
    ],
    finish: [
      clamp(m[i + 14], 0, 1),
      clamp(m[i + 15], 0, 1),
      clamp(m[i + 16], 0, 1),
      clamp(m[i + 4], 0, 0.6),
    ],
    extras: [clamp(m[i + 5], -1, 1), 0.5, 14, clamp(m[i + 17], 0, 1)],
    tint: [
      clamp(m[i + 18], 0, 1),
      clamp(m[i + 19], 0, 1),
      clamp(m[i + 20], 0, 1),
      clamp(m[i + 21], 0, 1),
    ],
  };
}

export function uniformsFor(
  frame: GlassScene,
  material: GlassMaterial,
  fallback: GlassColor,
  layer: "backdrop" | "foreground" | "lens" = "backdrop",
): Uniforms {
  "worklet";
  const packed = packScene(frame);
  const shapeCount = (packed.length - 7) / 10;
  const shapeRect = new Array<number>(MAX_GLASS_SHAPES * 4).fill(0);
  const shapeRadii = new Array<number>(MAX_GLASS_SHAPES * 4).fill(0);
  const shapeTransform = new Array<number>(MAX_GLASS_SHAPES * 4).fill(0);
  for (let i = 0; i < shapeCount; i++) {
    const offset = 7 + i * 10;
    const w = packed[offset + 2] / 2;
    const h = packed[offset + 3] / 2;
    const angle = packed[offset + 8];
    const slot = i * 4;
    shapeRect[slot] = packed[offset] + w;
    shapeRect[slot + 1] = packed[offset + 1] + h;
    shapeRect[slot + 2] = w;
    shapeRect[slot + 3] = h;
    for (let corner = 0; corner < 4; corner++) {
      shapeRadii[slot + corner] = clamp(
        packed[offset + 4 + corner],
        0,
        packed[offset + 9] === 3 ? (corner === 0 ? w : h) : Math.min(w, h),
      );
    }
    shapeTransform[slot] = Math.cos(angle);
    shapeTransform[slot + 1] = Math.sin(angle);
    shapeTransform[slot + 2] = packed[offset + 9];
  }
  const packedOptics = packSceneOptics(frame, material);
  const usesShapeMaterials = packedOptics.length > 22;
  const mats = new Array<number>(MAX_GLASS_SHAPES * 24).fill(0);
  for (let i = 0; usesShapeMaterials && i < shapeCount; i++) {
    const { optics, colorControls, lighting, finish, extras, tint } =
      materialUniforms(packedOptics, (i + 1) * 22);
    const values = [
      ...optics,
      ...colorControls,
      ...lighting,
      ...finish,
      ...extras,
      ...tint,
    ];
    for (let j = 0; j < values.length; j++) mats[i * 24 + j] = values[j];
  }
  const [sigma, x, y, radius, intensity, shadowRadius, shadowOffset] =
    packGlassEffects(frame);
  const base = materialUniforms(packedOptics, 0);
  const blur =
    layer === "backdrop"
      ? frame.backdropBlurRadius
      : frame.foregroundBlurRadius;
  if (blur !== undefined) base.optics[0] = clamp(blur, 0, 36);
  else if (layer !== "backdrop") base.optics[0] = 0;
  return {
    shapeRect,
    shapeRadii,
    shapeTransform,
    shapeCount,
    mergeRadius: clamp(packed[0], 0, 80),
    ...base,
    usesShapeMaterials: Number(usesShapeMaterials),
    shapeMaterials: mats,
    fallback,
    coatingProgress: frame.coatingProgress ?? 0,
    refractContent: layer === "foreground" ? 2 : layer === "lens" ? 1 : 0,
    pointerLight: [x, y, clamp(radius, 0, 500), clamp(intensity, 0, 2)],
    lensOptions: [
      clamp(frame.lens?.exposure?.x ?? 0, -48, 48),
      clamp(frame.lens?.exposure?.y ?? 0, -48, 48),
      clamp(frame.lens?.reflection ?? 0, 0, 1),
    ],
    fieldOptions: [
      clamp(sigma, 0, 40),
      clamp(shadowRadius, 0, 80),
      clamp(shadowOffset, -40, 40),
    ],
    lightA: [packed[1], packed[2], clamp(packed[3], 0, 2)],
    lightB: [packed[4], packed[5], clamp(packed[6], 0, 2)],
  };
}
