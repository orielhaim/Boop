import "../packages/react-native-liquid-engine/tests/engine.test";
import "../packages/react-native-liquid-engine/tests/motion.test";
import { expect, test } from "bun:test";
import CanvasKitInit from "canvaskit-wasm";
import { absorptionShader } from "../packages/react-native-liquid-engine/src/absorption";

test("the Settings avatar flows into the center of the cutout without splitting or wrapping", async () => {
  const skia = await CanvasKitInit();
  const effect = skia.RuntimeEffect.Make(absorptionShader, (message) => {
    throw new Error(message);
  })!;
  const width = 200;
  const height = 256;
  const surface = skia.MakeSurface(width, height)!;
  const canvas = surface.getCanvas();
  const paint = new skia.Paint();
  // The real texture has a four-point background-colored rim. The bridge
  // must carry the avatar's interior color, even across padded camera bounds.
  const texture = skia.MakeSurface(104, 104)!;
  texture.getCanvas().clear(skia.Color(18, 19, 25));
  paint.setColor(skia.Color(31, 118, 130));
  texture.getCanvas().drawCircle(52, 52, 48, paint);
  paint.setColor(skia.WHITE);
  texture.getCanvas().drawRect(skia.XYWHRect(46, 41, 4, 22), paint);
  texture.getCanvas().drawRect(skia.XYWHRect(46, 59, 13, 4), paint);
  const image = texture.makeImageSnapshot();
  const input = image.makeShaderOptions(
    skia.TileMode.Clamp,
    skia.TileMode.Clamp,
    skia.FilterMode.Linear,
    skia.MipmapMode.None,
  );
  function draw(progress: number, sinkX = 100, halfWidth = 13) {
    const shader = effect.makeShaderWithChildren(
      [100, 198, 52, 52, sinkX, 17, halfWidth, 17, 104, 104, 0.65, progress],
      [input],
    );
    paint.setShader(shader);
    canvas.clear(skia.TRANSPARENT);
    canvas.drawPaint(paint);
    shader.delete();
    const pixels = canvas.readPixels(0, 0, {
      width,
      height,
      alphaType: skia.AlphaType.Unpremul,
      colorType: skia.ColorType.RGBA_8888,
      colorSpace: skia.ColorSpace.SRGB,
    })!;
    return (x: number, y: number, channel = 3) =>
      pixels[(y * width + x) * 4 + channel]!;
  }
  try {
    const start = draw(0);
    expect(start(100, 198)).toBe(255);
    expect(start(100, 148, 1)).toBe(19);
    expect(start(100, 17)).toBe(0);
    for (const [sinkX, halfWidth] of [
      [100, 13],
      [38, 13],
      [162, 13],
      [100, 54],
    ]) {
      for (const t of [0.54, 0.6, 0.7, 0.8, 0.9, 0.95]) {
        const sample = draw(t, sinkX, halfWidth);
        // Trace the neck from inside the camera to the moving body.
        // The rim or a disconnected tip would leave a dark band here.
        for (let y = 20; y <= 17 + 181 * (1 - t); y++) {
          const x = Math.round(sinkX + ((100 - sinkX) * (y - 17)) / 181);
          expect(sample(x, y)).toBeGreaterThan(200);
          expect(sample(x, y, 1)).toBeGreaterThan(90);
        }
        expect(sample(sinkX, 5)).toBe(0);
        for (let x = 0; x < width; x++) {
          if (Math.abs(x - sinkX) >= 10) expect(sample(x, 17)).toBe(0);
        }
      }
    }
    expect(draw(1)(100, 17)).toBe(0);
    expect(draw(0)(100, 198)).toBe(255);
  } finally {
    input.delete();
    image.delete();
    texture.dispose();
    paint.delete();
    surface.dispose();
    effect.delete();
  }
});
