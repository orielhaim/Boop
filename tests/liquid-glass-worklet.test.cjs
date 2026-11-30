const { expect, test } = require("bun:test");
const { transformFileSync } = require("@babel/core");
const { resolve } = require("node:path");

const source = resolve(__dirname, "../packages/react-native-liquid-engine/src");
const caller = { name: "metro", platform: "android", isDev: true };

function loadEngineFile(name, loadDependency = require) {
  const { code } = transformFileSync(resolve(source, name), { caller });
  const exports = {};
  new Function("require", "exports", code)(loadDependency, exports);
  return exports;
}

test("the Expo worklet transform preserves geometry helpers on the first render", () => {
  const materials = loadEngineFile("material.ts");
  const { GLASS_SCENE_HEADER, packScene, packSceneOptics } = loadEngineFile(
    "geometry.ts",
    (name) => (name === "./material" ? materials : require(name)),
  );
  const frame = {
    shapes: [
      {
        x: 4,
        y: 8,
        width: 48,
        height: 24,
        radius: 12,
        material: { blurRadius: 5 },
      },
    ],
  };
  expect(packScene(frame).slice(GLASS_SCENE_HEADER)).toEqual([
    4, 8, 48, 24, 12, 12, 12, 12, 0, 0, 12, 12, 12, 12,
  ]);
  expect(
    packSceneOptics(frame, materials.glassMaterials.clear)[
      materials.GLASS_MATERIAL_STRIDE
    ],
  ).toBe(5);
});

test("Android glass recovers when Expo registers the native module after startup", () => {
  let nativeModule = null;
  const registeredViews = [];
  const dependencies = {
    expo: {
      requireOptionalNativeModule: () => nativeModule,
      requireNativeView: (_module, view) => {
        registeredViews.push(view);
        return () => null;
      },
    },
    "expo-glass-effect": {},
    "react-native": {
      Platform: { OS: "android" },
      StyleSheet: { create: (styles) => styles },
    },
    "react-native-reanimated": {
      createAnimatedComponent: (component) => component,
    },
    "react-native-worklets": {},
    "./geometry": {},
    "./material": {},
  };
  const { getGlassCapabilities } = loadEngineFile(
    "components.tsx",
    (name) => dependencies[name] ?? require(name),
  );

  expect(getGlassCapabilities()).toMatchObject({
    backend: "opaque",
    fallbackReason: "android-module-unavailable",
  });
  expect(registeredViews).toEqual([]);
  nativeModule = { supportsRecordedBackdrop: true, packingVersion: 1 };
  expect(getGlassCapabilities()).toMatchObject({
    backend: "opaque",
    packingVersion: 1,
    fallbackReason: "packing-version-mismatch",
  });
  nativeModule = { supportsRecordedBackdrop: true, packingVersion: 2 };
  expect(getGlassCapabilities()).toMatchObject({
    backend: "android-render-node",
    packingVersion: 2,
  });
  expect(getGlassCapabilities().backend).toBe("android-render-node");
  expect(registeredViews).toEqual(["GlassBackdropView", "GlassOpticsView"]);
});
