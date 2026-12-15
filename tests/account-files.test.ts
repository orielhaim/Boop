import { expect, test } from "bun:test";
import { join } from "node:path";

test("account recovery only sweeps files belonging to the active account", () => {
  // Keep the native module doubles out of every other test's module registry.
  const result = Bun.spawnSync([
    process.execPath,
    join(import.meta.dir, "fixtures/account-files.ts"),
  ]);
  expect(result.stderr.toString()).toBe("");
  expect(result.exitCode).toBe(0);
});
