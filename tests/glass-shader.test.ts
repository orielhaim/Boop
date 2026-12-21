import { expect, test } from "bun:test";
import CanvasKitInit from "canvaskit-wasm";
import { glassShader } from "../packages/react-native-liquid-engine/src/shader";
import { uniformsFor } from "../packages/react-native-liquid-engine/src/uniforms";
import { glassMaterials } from "../packages/react-native-liquid-engine/src/material";
import type { GlassScene } from "../packages/react-native-liquid-engine/src/geometry";

test("Skia shades a Gaussian neck and the same foreground mask with independent lighting and blur", async () => {
  const skia = await CanvasKitInit();
  const effect = skia.RuntimeEffect.Make(glassShader, (message) => {
    throw new Error(message);
  })!;
  const s = skia.MakeSurface(128, 96)!;
  const texture = skia.MakeSurface(128, 96)!;
  const paint = new skia.Paint();
  const tc = texture.getCanvas();
  tc.clear(skia.Color(24, 70, 124));
  paint.setColor(skia.WHITE);
  tc.drawRect(skia.XYWHRect(25, 0, 2, 96), paint);
  const img = texture.makeImageSnapshot();
  const input = img.makeShaderOptions(
    skia.TileMode.Clamp,
    skia.TileMode.Clamp,
    skia.FilterMode.Linear,
    skia.MipmapMode.None,
  );
  const material = {
    ...glassMaterials.clear,
    refractionStrength: 0,
    magnification: 0,
    outerShadow: 0,
    blurRadius: 0,
  };
  const pair: GlassScene = {
    shapes: [
      { x: 12, y: 20, width: 48, height: 56, radius: 24, cornerAxes: [22, 26] },
      { x: 68, y: 20, width: 48, height: 56, radius: 24, cornerAxes: [22, 26] },
    ],
    lights: [{ x: 0, y: 0, intensity: 0 }],
  };
  function draw(
    scene: GlassScene,
    layer: "foreground" | "backdrop" | "lens" = "backdrop",
  ) {
    const values = uniformsFor(scene, material, [0, 0, 0, 1], layer);
    const slots = new Float32Array(effect.getUniformFloatCount());
    for (let n = 0; n < effect.getUniformCount(); n++) {
      const name = effect.getUniformName(n);
      const slot = effect.getUniform(n);
      const value = values[name];
      const v =
        typeof value === "number" ? [value] : Array.from(value as number[]);
      expect(v.length).toBe(slot.columns * slot.rows);
      slots.set(v, slot.slot);
    }
    const shader = effect.makeShaderWithChildren(slots, [input]);
    paint.setShader(shader);
    const canvas = s.getCanvas();
    canvas.clear(skia.TRANSPARENT);
    canvas.drawPaint(paint);
    shader.delete();
    const pixels = canvas.readPixels(0, 0, {
      width: 128,
      height: 96,
      alphaType: skia.AlphaType.Unpremul,
      colorType: skia.ColorType.RGBA_8888,
      colorSpace: skia.ColorSpace.SRGB,
    })!;
    return (x: number, y: number, c = 3) => pixels[(y * 128 + x) * 4 + c]!;
  }
  try {
    const split = draw(pair);
    expect(split(64, 48)).toBe(0);
    expect(split(26, 48)).toBe(255);
    const fused = { ...pair, fusionSigma: 8 };
    const body = draw(fused);
    const ink = draw(fused, "foreground");
    expect(body(64, 48)).toBeGreaterThan(230);
    expect(ink(64, 48)).toBe(body(64, 48));
    expect(ink(1, 48)).toBe(0);
    for (let x = 20; x <= 106; x++) expect(ink(x, 48)).toBeGreaterThan(220);
    const bright = draw({
      ...fused,
      pointer: { x: 38, y: 48, radius: 22, intensity: 1 },
    });
    expect(bright(38, 48, 0)).toBeGreaterThan(body(38, 48, 0));
    expect(bright(100, 48, 0)).toBeLessThan(bright(38, 48, 0));
    const blurred = draw({ ...fused, foregroundBlurRadius: 8 }, "foreground");
    expect(blurred(26, 48, 0)).toBeLessThan(ink(26, 48, 0));
    expect(blurred(1, 48)).toBe(0);
    const shade = draw({
      ...fused,
      material: { ...material, outerShadow: 0.42 },
      shadow: { radius: 22, offsetY: 8 },
    });
    expect(shade(33, 82)).toBeGreaterThan(shade(33, 13));

    // The original selection lens samples deeply at its rim. Check the
    // actual green channel against a two-pixel white stroke at x=25..27.
    // A weaker or inverted curve loses that stroke at the rim.
    const materialLens = {
      ...material,
      refractionDepth: 20,
      thickness: 8,
      refractionStrength: 0.9,
      magnification: 0.065,
      chromaticAberration: 0.09,
    };
    for (let step = 0; step <= 32; step++) {
      const edge = 16 + step / 8;
      const lens = draw(
        {
          shapes: [{ x: edge, y: 21.5, width: 68, height: 54, radius: 27 }],
          material: materialLens,
        },
        "lens",
      );
      for (let x = 16; x <= 33; x++) {
        const depth = (x + 0.5 - edge) / materialLens.refractionDepth;
        if (depth < 0.05 || depth >= 1) continue;
        const slope = (1 - depth) ** 2;
        const focus = Math.min(
          materialLens.refractionDepth,
          edge + 34 - x - 0.5,
        );
        const sample = x + 0.5 + 7.2 * slope + 0.065 * focus * (1 - slope);
        const white = Math.max(0, Math.min(1, 1.5 - Math.abs(sample - 26)));
        expect(Math.abs(lens(x, 48, 1) - (70 + 185 * white))).toBeLessThan(4);
      }
      if (edge === 18.5) expect(lens(19, 48, 1)).toBeGreaterThan(245);
    }
    // Integrate the same profile directly at the moving edge. Across an
    // exposure, some rays miss the glass and the rest follow the bevel.
    const scene = {
      shapes: [{ x: 22.5, y: 21.5, width: 68, height: 54, radius: 27 }],
      material: materialLens,
    };
    const exposure = (x: number, y: number) =>
      draw({ ...scene, lens: { exposure: { x, y } } }, "lens");
    const moving = exposure(14, 0);
    const reverse = exposure(-14, 0);
    const tangent = exposure(0, 14);
    const held = draw(scene, "lens");
    for (let x = 13; x < 37; x++) {
      let sample = x + 0.5;
      for (let n = 0; n < 1024; n++) {
        const depth = x - 22 + 14 * ((n + 0.5) / 1024 - 0.5);
        if (depth < 0) continue;
        const slope = Math.max(0, 1 - depth / 20) ** 2;
        sample += (7.2 * slope + 1.3 * (1 - slope)) / 1024;
      }
      const white = Math.max(0, Math.min(1, 1.5 - Math.abs(sample - 26)));
      expect(Math.abs(moving(x, 48, 1) - (70 + 185 * white))).toBeLessThan(4);
      expect(reverse(x, 48, 1)).toEqual(moving(x, 48, 1));
      expect(tangent(x, 48, 1)).toEqual(held(x, 48, 1));
    }
  } finally {
    paint.delete();
    input.delete();
    img.delete();
    texture.dispose();
    s.dispose();
    effect.delete();
  }
}, 15000);
