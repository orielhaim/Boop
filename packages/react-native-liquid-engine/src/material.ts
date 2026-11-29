export type GlassColor = readonly [
  red: number,
  green: number,
  blue: number,
  alpha: number,
];

export interface GlassMaterial {
  /** Lengths are in layout points. Color channels are straight alpha, from 0 to 1. */
  blurRadius: number;
  refractionStrength: number;
  refractionDepth: number;
  thickness: number;
  chromaticAberration: number;
  magnification: number;
  saturation: number;
  contrast: number;
  brightness: number;
  vibrancy: number;
  tint: GlassColor;
  fresnelStrength: number;
  specularIntensity: number;
  highlightWidth: number;
  ambientLight: number;
  innerShadow: number;
  outerShadow: number;
  grain: number;
  opacity: number;
  /** Blend from the quadratic profile (0) to a circular lens (1). */
  lensProfile?: number;
  outerRefraction?: number;
  outerDepth?: number;
  normalMix?: number;
  blackLevel?: number;
  whiteLevel?: number;
  luminanceRollOff?: number;
  faceFill?: GlassColor;
  rimIntensity?: number;
  outerRimIntensity?: number;
  outerRimWidth?: number;
  rimFalloff?: number;
  rimAngle?: number;
  vibrantHighlight?: number;
  shadowRadius?: number;
  shadowOffsetX?: number;
  shadowOffsetY?: number;
  lightRadius?: number;
  surfaceLight?: number;
  rimLight?: number;
  /** Blend from inexpensive blur (0) to a five-by-five Gaussian (1). */
  gaussianBlur?: number;
}

export const GLASS_MATERIAL_STRIDE = 46;
const transparent: GlassColor = [0, 0, 0, 0];

const clear: GlassMaterial = {
  blurRadius: 2,
  refractionStrength: 1,
  refractionDepth: 14,
  thickness: 6,
  chromaticAberration: 0.12,
  magnification: 0.05,
  saturation: 1.12,
  contrast: 1,
  brightness: 1,
  vibrancy: 0,
  tint: [1, 1, 1, 0.09],
  fresnelStrength: 0.4,
  specularIntensity: 0.35,
  highlightWidth: 1.2,
  ambientLight: 0.03,
  innerShadow: 0.2,
  outerShadow: 0.18,
  grain: 0,
  opacity: 1,
};

export const glassMaterials = {
  clear,
  regular: { ...clear, blurRadius: 6, tint: [1, 1, 1, 0.22] },
  frosted: { ...clear, blurRadius: 14, tint: [1, 1, 1, 0.35], grain: 0.018 },
  thick: {
    ...clear,
    thickness: 12,
    refractionDepth: 22,
    chromaticAberration: 0.22,
  },
  tinted: { ...clear, blurRadius: 6, tint: [0.22, 0.39, 0.82, 0.38] },
  lens: {
    ...clear,
    blurRadius: 0,
    thickness: 10,
    magnification: 0.22,
    tint: [1, 1, 1, 0.04],
  },
  liquid: {
    ...clear,
    thickness: 9,
    refractionDepth: 18,
    specularIntensity: 0.5,
  },
  opaque: {
    ...clear,
    refractionStrength: 0,
    blurRadius: 0,
    tint: [0.16, 0.17, 0.2, 1],
  },
} satisfies Record<string, GlassMaterial>;

export type GlassPreset = keyof typeof glassMaterials;
export type GlassMaterialInput = GlassPreset | Partial<GlassMaterial>;

export function resolveGlassMaterial(
  input: GlassMaterialInput = "regular",
): GlassMaterial {
  return typeof input === "string"
    ? glassMaterials[input]
    : { ...glassMaterials.regular, ...input };
}

export function interpolateGlassMaterial(
  a: GlassMaterial,
  b: GlassMaterial,
  progress: number,
): GlassMaterial {
  "worklet";
  const t = Math.min(1, Math.max(0, progress));
  if (t === 0) return a;
  if (t === 1) return b;
  const mix = (from: number, to: number) => from + (to - from) * t;
  const fillA = a.faceFill ?? transparent;
  const fillB = b.faceFill ?? transparent;
  return {
    blurRadius: mix(a.blurRadius, b.blurRadius),
    refractionStrength: mix(a.refractionStrength, b.refractionStrength),
    refractionDepth: mix(a.refractionDepth, b.refractionDepth),
    thickness: mix(a.thickness, b.thickness),
    chromaticAberration: mix(a.chromaticAberration, b.chromaticAberration),
    magnification: mix(a.magnification, b.magnification),
    saturation: mix(a.saturation, b.saturation),
    contrast: mix(a.contrast, b.contrast),
    brightness: mix(a.brightness, b.brightness),
    vibrancy: mix(a.vibrancy, b.vibrancy),
    tint: [
      mix(a.tint[0], b.tint[0]),
      mix(a.tint[1], b.tint[1]),
      mix(a.tint[2], b.tint[2]),
      mix(a.tint[3], b.tint[3]),
    ],
    fresnelStrength: mix(a.fresnelStrength, b.fresnelStrength),
    specularIntensity: mix(a.specularIntensity, b.specularIntensity),
    highlightWidth: mix(a.highlightWidth, b.highlightWidth),
    ambientLight: mix(a.ambientLight, b.ambientLight),
    innerShadow: mix(a.innerShadow, b.innerShadow),
    outerShadow: mix(a.outerShadow, b.outerShadow),
    grain: mix(a.grain, b.grain),
    opacity: mix(a.opacity, b.opacity),
    lensProfile: mix(a.lensProfile ?? 0, b.lensProfile ?? 0),
    outerRefraction: mix(a.outerRefraction ?? 0, b.outerRefraction ?? 0),
    outerDepth: mix(a.outerDepth ?? 16, b.outerDepth ?? 16),
    normalMix: mix(a.normalMix ?? 0, b.normalMix ?? 0),
    blackLevel: mix(a.blackLevel ?? 0, b.blackLevel ?? 0),
    whiteLevel: mix(a.whiteLevel ?? 1, b.whiteLevel ?? 1),
    luminanceRollOff: mix(a.luminanceRollOff ?? 0, b.luminanceRollOff ?? 0),
    faceFill: [
      mix(fillA[0], fillB[0]),
      mix(fillA[1], fillB[1]),
      mix(fillA[2], fillB[2]),
      mix(fillA[3], fillB[3]),
    ],
    rimIntensity: mix(a.rimIntensity ?? 0, b.rimIntensity ?? 0),
    outerRimIntensity: mix(a.outerRimIntensity ?? 0, b.outerRimIntensity ?? 0),
    outerRimWidth: mix(a.outerRimWidth ?? 0, b.outerRimWidth ?? 0),
    rimFalloff: mix(a.rimFalloff ?? 2, b.rimFalloff ?? 2),
    rimAngle: mix(a.rimAngle ?? 0, b.rimAngle ?? 0),
    vibrantHighlight: mix(a.vibrantHighlight ?? 0, b.vibrantHighlight ?? 0),
    shadowRadius: mix(a.shadowRadius ?? 14, b.shadowRadius ?? 14),
    shadowOffsetX: mix(a.shadowOffsetX ?? 0, b.shadowOffsetX ?? 0),
    shadowOffsetY: mix(a.shadowOffsetY ?? 0, b.shadowOffsetY ?? 0),
    lightRadius: mix(a.lightRadius ?? 0, b.lightRadius ?? 0),
    surfaceLight: mix(a.surfaceLight ?? 0, b.surfaceLight ?? 0),
    rimLight: mix(a.rimLight ?? 0, b.rimLight ?? 0),
    gaussianBlur: mix(a.gaussianBlur ?? 0, b.gaussianBlur ?? 0),
  };
}

export function packMaterial(material: GlassMaterial): number[] {
  "worklet";
  return [
    material.blurRadius,
    material.refractionStrength,
    material.refractionDepth,
    material.thickness,
    material.chromaticAberration,
    material.magnification,
    material.saturation,
    material.contrast,
    material.brightness,
    material.vibrancy,
    material.fresnelStrength,
    material.specularIntensity,
    material.highlightWidth,
    material.ambientLight,
    material.innerShadow,
    material.outerShadow,
    material.grain,
    material.opacity,
    ...material.tint,
    material.lensProfile ?? 0,
    material.outerRefraction ?? 0,
    material.outerDepth ?? 16,
    material.normalMix ?? 0,
    material.blackLevel ?? 0,
    material.whiteLevel ?? 1,
    material.luminanceRollOff ?? 0,
    material.gaussianBlur ?? 0,
    ...(material.faceFill ?? transparent),
    material.rimIntensity ?? 0,
    material.rimFalloff ?? 2,
    material.rimAngle ?? 0,
    material.vibrantHighlight ?? 0,
    material.shadowOffsetX ?? 0,
    material.shadowOffsetY ?? 0,
    material.shadowRadius ?? 14,
    material.outerRimWidth ?? 0,
    material.lightRadius ?? 0,
    material.surfaceLight ?? 0,
    material.rimLight ?? 0,
    material.outerRimIntensity ?? 0,
  ];
}
