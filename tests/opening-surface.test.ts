import { expect, test } from "bun:test";
import { themes } from "../src/theme/tokens";

test("the native splash hands off to the same light and dark surfaces as Welcome", async () => {
  const { expo } = await Bun.file(
    new URL("../app.json", import.meta.url),
  ).json();
  const [, splash] = expo.plugins.find(
    (entry: unknown) =>
      Array.isArray(entry) && entry[0] === "expo-splash-screen",
  );
  expect(splash.backgroundColor).toBe(themes.light.colors.background);
  expect(splash.dark.backgroundColor).toBe(themes.dark.colors.background);
});
