import { glassMaterials, type GlassMaterial } from "react-native-liquid-engine";

export function menuMaterial(
  colorScheme: "light" | "dark",
  { width, height }: { width: number; height: number },
  overrides: Partial<GlassMaterial>,
): GlassMaterial {
  const dark = colorScheme === "dark";
  const extent = Math.min(width, height);
  return {
    ...glassMaterials.liquid,
    lensProfile: 1,
    refractionDepth: Math.min(20, extent * 0.25),
    thickness: Math.min(36, extent * 0.45),
    refractionStrength: 1.2,
    magnification: 0.025,
    normalMix: 0.1,
    outerRefraction: Math.min(55, Math.max(16, extent * 0.25)),
    outerDepth: Math.max(16, extent * 0.2),
    chromaticAberration: 0.025,
    blurRadius: 12,
    gaussianBlur: 1,
    saturation: dark ? 1.3 : 1.2,
    blackLevel: dark ? 0.125 : 0.4,
    whiteLevel: dark ? 1.125 : 1.03,
    luminanceRollOff: dark ? 0.4 : 0.08,
    faceFill: dark ? [0, 0, 0, 0] : [0.95, 0.96, 0.99, 0.2],
    tint: dark ? [0.042, 0.042, 0.048, 0.7] : [0.975, 0.975, 0.985, 0.5],
    fresnelStrength: 0.26,
    specularIntensity: 0.12,
    highlightWidth: 1.2,
    rimIntensity: 0.38,
    outerRimIntensity: dark ? 0.14 : 0.08,
    outerRimWidth: 0.9,
    rimFalloff: 2.6,
    vibrantHighlight: 0.82,
    shadowRadius: 24,
    shadowOffsetY: 8,
    outerShadow: dark ? 0.56 : 0.34,
    lightRadius: 68,
    surfaceLight: dark ? 0.13 : 0.065,
    rimLight: 0.12,
    ...overrides,
  };
}
