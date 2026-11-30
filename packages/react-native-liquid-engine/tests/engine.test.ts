import { expect, test } from "bun:test";
import {
  MAX_GLASS_SHAPES,
  GLASS_SCENE_HEADER,
  GLASS_SHAPE_STRIDE,
  packScene,
  packSceneOptics,
  smoothUnion,
  stretchGlassShape,
} from "../src/geometry";
import {
  glassMaterials,
  interpolateGlassMaterial,
  packMaterial,
  resolveGlassMaterial,
} from "../src/material";
import { createGlassMorphScene } from "../src/motion";

test("smooth union closes a narrow gap and preserves distant contours", () => {
  expect(smoothUnion(2, 2, 16)).toBe(-2);
  expect(smoothUnion(-5, 20, 16)).toBe(-5);
  expect(smoothUnion(2, 2, 0)).toBe(2);
});

test("scene holds bounded shape and light slots in renderer-local units", () => {
  const shape = { x: 10, y: 20, width: 50, height: 30, radius: 15 };
  const packed = packScene({
    shapes: [
      { ...shape, width: 0 },
      {
        ...shape,
        radius: [2, 4, 8, 12],
        radiusY: 6,
        kind: "continuous",
        rotation: 0.5,
      },
    ],
    mergeSmoothness: 12,
    fieldSmoothing: 3,
    materialSmoothness: 7,
    lights: [
      { x: 3, y: 9, intensity: 0.7 },
      { x: 8, y: 12, intensity: 0.3 },
    ],
  });
  expect(packed).toEqual([
    12, 3, 9, 0.7, 8, 12, 0.3, 3, 7, 10, 20, 50, 30, 2, 4, 8, 12, 0.5, 2, 6, 6,
    6, 6,
  ]);
  expect(
    packScene({ shapes: Array.from({ length: 20 }, () => shape) }),
  ).toHaveLength(GLASS_SCENE_HEADER + GLASS_SHAPE_STRIDE * MAX_GLASS_SHAPES);
});

test("velocity stretches the shape in local axes while preserving its center", () => {
  const shape = { x: 10, y: 20, width: 50, height: 30, radius: 15 };
  expect(stretchGlassShape(shape, -4000, 0, 1)).toEqual({
    ...shape,
    x: -2,
    width: 74,
  });
  expect(stretchGlassShape(shape, 1000, 1000, 0)).toEqual(shape);
});

test("an opted-in shape adds a material without shifting slots for hidden shapes", () => {
  const plain = { x: 12, y: 10, width: 44, height: 32, radius: 12 };
  const fallback = glassMaterials.clear;
  const tint = glassMaterials.tinted.tint;
  const frame = {
    shapes: [{ ...plain, width: 0 }, { ...plain, material: { tint } }, plain],
  };
  expect(packSceneOptics({ shapes: [plain] }, fallback)).toEqual(
    packMaterial(fallback),
  );
  expect(packSceneOptics(frame, fallback)).toEqual([
    ...packMaterial(fallback),
    ...packMaterial({ ...fallback, tint }),
    ...packMaterial(fallback),
  ]);
});

test("material interpolation blends every packed optical parameter and preserves endpoints", () => {
  const a = glassMaterials.clear;
  const b = resolveGlassMaterial({
    blurRadius: 15,
    tint: [0, 0.5, 0, 0.8],
    opacity: 0.5,
    lensProfile: 1,
    outerRefraction: 20,
    faceFill: [0.4, 0.5, 0.6, 0.2],
  });
  const expected = packMaterial(a).map(
    (value, i) => (value + packMaterial(b)[i]) / 2,
  );
  for (const [index, parameter] of packMaterial(
    interpolateGlassMaterial(a, b, 0.5),
  ).entries()) {
    expect(parameter).toBeCloseTo(expected[index]);
  }
  expect(interpolateGlassMaterial(a, b, -1)).toEqual(a);
  expect(interpolateGlassMaterial(a, b, 2)).toEqual(b);
});

test("morph retains the source center, independent radius axes, and channel endpoints", () => {
  const origin = { x: 20, y: 10, width: 60, height: 32, radius: 16 };
  const destination = {
    x: 80,
    y: 40,
    width: 250,
    height: 170,
    radius: [24, 30, 32, 34] as const,
    radiusY: 40,
  };
  const options = {
    origin,
    destination,
    incoming: { x: 55, y: 26, radiusX: 10, radiusY: 14 },
    sourceMaterial: glassMaterials.clear,
    destinationMaterial: glassMaterials.frosted,
    fieldSmoothing: 8,
  };
  const middle = createGlassMorphScene({
    ...options,
    progress: { geometry: 0.5, content: 0.75, optics: 0, merge: 0.5 },
  });
  expect(middle.scene.shapes[0]).toMatchObject({
    x: 35,
    y: 18,
    width: 30,
    height: 16,
  });
  expect(middle.scene.shapes[1]).toMatchObject({
    radius: [17, 20, 21, 22],
    radiusY: 27,
  });
  expect(middle.scene.fieldSmoothing).toBe(4);
  expect(middle.scene.material).toBe(glassMaterials.clear);
  expect(middle.contentProgress).toBe(0.75);

  const rest = createGlassMorphScene({
    ...options,
    progress: { geometry: 1, content: 1, optics: 1, merge: 0 },
  });
  expect(rest.scene.shapes[0]).toMatchObject({ width: 0, height: 0 });
  expect(rest.scene.shapes[1]).toEqual(destination);
  expect(rest.scene.fieldSmoothing).toBe(0);
  expect(rest.scene.material).toBe(glassMaterials.frosted);
});
