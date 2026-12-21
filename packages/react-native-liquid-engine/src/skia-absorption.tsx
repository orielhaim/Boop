import { requireNativeView, requireOptionalNativeModule } from "expo";
import { useState } from "react";
import { PixelRatio, Platform, StyleSheet, type ViewProps } from "react-native";
import Animated, {
  useAnimatedProps,
  useDerivedValue,
  type SharedValue,
} from "react-native-reanimated";
import {
  Canvas,
  ImageShader,
  Rect,
  Shader,
  Skia,
  type SkImage,
  type Uniforms,
} from "react-native-skia";
import {
  absorptionGeometry,
  absorptionShader,
  type LiquidBounds,
} from "./absorption";

type DirectProps = ViewProps & {
  scrollTag: number;
  geometry: number[];
  texture: string;
  drawEnabled?: boolean;
};

function registerDirectAbsorption() {
  return Animated.createAnimatedComponent(
    requireNativeView<DirectProps>("LiquidGlassEngine", "LiquidAbsorptionView"),
  );
}

let directAbsorption: ReturnType<typeof registerDirectAbsorption> | undefined;

function getDirectAbsorption() {
  if (
    !directAbsorption &&
    Platform.OS === "android" &&
    requireOptionalNativeModule<{ supportsDirectAbsorption: boolean }>(
      "LiquidGlassEngine",
    )?.supportsDirectAbsorption
  ) {
    directAbsorption = registerDirectAbsorption();
  }
  return directAbsorption;
}

export function supportsDirectLiquidAbsorption() {
  return getDirectAbsorption() !== undefined;
}

function ScrollAbsorption({
  active,
  ...props
}: DirectProps & { active: SharedValue<boolean> }) {
  const [NativeAbsorption] = useState(getDirectAbsorption);
  const animatedProps = useAnimatedProps(() => ({ drawEnabled: active.get() }));
  return NativeAbsorption ? (
    <NativeAbsorption {...props} animatedProps={animatedProps} />
  ) : null;
}

export type LiquidAbsorptionTexture =
  | { kind: "scroll"; png: string; scrollTag: number; travel: number }
  | { kind: "skia"; image: SkImage };

export function makeLiquidAbsorptionEffect() {
  try {
    return Skia.RuntimeEffect.Make(absorptionShader);
  } catch {
    return null;
  }
}

export function SkiaLiquidAbsorption({
  effect,
  texture,
  source,
  target,
  progress,
  active,
}: {
  effect: NonNullable<ReturnType<typeof makeLiquidAbsorptionEffect>>;
  texture: LiquidAbsorptionTexture;
  source: LiquidBounds;
  target: LiquidBounds;
  progress: SharedValue<number>;
  active: SharedValue<boolean>;
}) {
  const frame = absorptionGeometry(source, target);
  const { left, top, width, height } = frame;
  const style = [styles.overlay, { start: left, top, width, height }];
  if (texture.kind === "scroll") {
    return (
      <ScrollAbsorption
        pointerEvents="none"
        importantForAccessibility="no-hide-descendants"
        scrollTag={texture.scrollTag}
        geometry={[...frame.source, ...frame.sink, texture.travel]}
        texture={texture.png}
        active={active}
        style={style}
      />
    );
  }
  return (
    <SkiaAbsorptionCanvas
      {...{ frame, style, progress, active, effect, image: texture.image }}
    />
  );
}

function SkiaAbsorptionCanvas({
  frame,
  style,
  progress,
  active,
  effect,
  image,
}: {
  frame: ReturnType<typeof absorptionGeometry>;
  style: ViewProps["style"];
  progress: SharedValue<number>;
  active: SharedValue<boolean>;
  effect: NonNullable<ReturnType<typeof makeLiquidAbsorptionEffect>>;
  image: SkImage;
}) {
  const { source, sink, width, height } = frame;
  const textureWidth = image.width();
  const textureHeight = image.height();
  const antialias = 0.65 / PixelRatio.get();
  const uniforms = useDerivedValue<Uniforms>(() => ({
    source,
    sink,
    progress: active.get() ? progress.get() : -1,
    antialias,
    textureSize: [textureWidth, textureHeight],
  }));

  return (
    <Canvas
      pointerEvents="none"
      importantForAccessibility="no-hide-descendants"
      style={style}
    >
      <Rect x={0} y={0} width={width} height={height}>
        <Shader source={effect} uniforms={uniforms}>
          <ImageShader
            image={image}
            rect={{ x: 0, y: 0, width: textureWidth, height: textureHeight }}
            tx="clamp"
            ty="clamp"
            fit="fill"
          />
        </Shader>
      </Rect>
    </Canvas>
  );
}

const styles = StyleSheet.create({
  overlay: { position: "absolute" },
});
