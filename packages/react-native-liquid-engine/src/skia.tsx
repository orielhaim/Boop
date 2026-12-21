import { useMemo } from "react";
import { StyleSheet, View } from "react-native";
import {
  Canvas,
  Fill,
  ImageShader,
  Shader,
  Skia,
  type SkImage,
  type SkRect,
} from "react-native-skia";
import { useDerivedValue } from "react-native-reanimated";
import {
  GlassRenderer,
  useGlassSceneEnabled,
  type GlassRendererProps,
} from "./components";
import { MAX_GLASS_SHAPES } from "./geometry";
import { resolveGlassMaterial, type GlassColor } from "./material";
import { glassShader } from "./shader";
import { uniformsFor } from "./uniforms";

export { absorptionEase, type LiquidBounds } from "./absorption";
export {
  makeLiquidAbsorptionEffect,
  SkiaLiquidAbsorption,
  supportsDirectLiquidAbsorption,
} from "./skia-absorption";

export interface SkiaGlassProps extends Pick<
  GlassRendererProps,
  "scene" | "material" | "style" | "enabled"
> {
  /** Consumer-owned, authorized image. The renderer never captures a React Native view. */
  image: SkImage | null;
  /** Where the source image lies in the renderer's local coordinates. */
  imageRect: SkRect;
  fallback: GlassColor;
  shapeCount?: number;
  /** Optional replacement SkSL with the same uniforms and one backdrop child shader. */
  shader?: string;
  /** Clip an authorized transparent foreground or refract a lens in place. */
  layer?: "backdrop" | "foreground" | "lens";
}

export function SkiaGlass({
  scene,
  material,
  style,
  enabled = true,
  image,
  imageRect,
  fallback,
  shader,
  layer = "backdrop",
  shapeCount = MAX_GLASS_SHAPES,
}: SkiaGlassProps) {
  const active = useGlassSceneEnabled(enabled);
  const effect = useMemo(() => {
    try {
      return Skia.RuntimeEffect.Make(shader ?? glassShader);
    } catch {
      return null;
    }
  }, [shader]);
  const resolved = resolveGlassMaterial(material);
  const uniforms = useDerivedValue(() =>
    uniformsFor(scene.get(), resolved, fallback, layer),
  );
  if (!active || !effect || !image) {
    if (layer !== "backdrop") return null;
    const opaque = `rgb(${fallback
      .slice(0, 3)
      .map((channel) => Math.round(channel * 255))
      .join(",")})`;
    return (
      <GlassRenderer
        enabled={false}
        scene={scene}
        shapeCount={shapeCount}
        style={style}
        opaqueColor={opaque}
      />
    );
  }
  return (
    <View
      style={style}
      pointerEvents="none"
      accessible={false}
      importantForAccessibility="no-hide-descendants"
    >
      <Canvas style={StyleSheet.absoluteFill} pointerEvents="none">
        <Fill>
          <Shader source={effect} uniforms={uniforms}>
            <ImageShader
              image={image}
              rect={imageRect}
              tx="clamp"
              ty="clamp"
              fit="fill"
            />
          </Shader>
        </Fill>
      </Canvas>
    </View>
  );
}
