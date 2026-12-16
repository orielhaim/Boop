import { expect, test } from "bun:test";
import { createBackupConditions } from "../src/core/marmot/backup-conditions";

test("backup admission serializes changes and reapplies the same conditions to a restarted runtime", async () => {
  const calls: boolean[][] = [];
  const first = Promise.withResolvers<void>();
  const send = createBackupConditions(async (wifi, charging) => {
    calls.push([wifi, charging]);
    if (calls.length === 1) await first.promise;
  });
  send(1, true, true);
  send(1, true, true);
  send(1, true, false);
  send(1, false, false);
  expect(calls).toEqual([[true, true]]);
  first.resolve();
  await first.promise;
  await Promise.resolve();
  await Promise.resolve();
  expect(calls).toEqual([
    [true, true],
    [false, false],
  ]);
  send(1, false, false);
  send(undefined);
  send(2, false, false);
  expect(calls).toEqual([
    [true, true],
    [false, false],
    [false, false],
  ]);
  send(undefined);
});

test("pending reports for a retired session never reach a new account", async () => {
  const calls: boolean[][] = [];
  const gate = Promise.withResolvers<void>();
  const send = createBackupConditions(async (wifi, charging) => {
    calls.push([wifi, charging]);
    await gate.promise;
  });
  send(1, false, false);
  send(1, true, true);
  send(undefined);
  gate.resolve();
  await gate.promise;
  await Promise.resolve();
  expect(calls).toEqual([[false, false]]);
});
