import { expect, test } from "bun:test";
import { createMarmotRetention } from "../src/core/marmot/retention";

test("retention schedules one MDK due time and sweeps when it arrives", async () => {
  let now = 10_000;
  let due: number | null = 20_000;
  let plans = 0;
  const sweeps: number[] = [];
  const retention = createMarmotRetention({
    allowed: () => true,
    now: () => now,
    nextDue: async () => {
      plans++;
      return due;
    },
    sweep: async (at) => {
      sweeps.push(at);
      due = null;
    },
  });
  retention.setActive(true);
  await Bun.sleep(0);
  expect(plans).toBe(1);
  expect(sweeps).toEqual([]);
  now = 20_000;
  retention.changed();
  await Bun.sleep(0);
  await Bun.sleep(0);
  expect(sweeps).toEqual([20_000]);
  expect(plans).toBe(3);
  retention.close();
});

test("retention scheduling stays paused until account authorization is active", async () => {
  let allowed = false;
  let plans = 0;
  const retention = createMarmotRetention({
    allowed: () => allowed,
    nextDue: async () => {
      plans++;
      return null;
    },
    sweep: async () => {},
  });
  retention.setActive(true);
  await Bun.sleep(0);
  expect(plans).toBe(0);
  allowed = true;
  retention.changed();
  await Bun.sleep(0);
  expect(plans).toBe(1);
  retention.close();
});

test("a failed sweep backs off even if more events flag the same overdue deadline", async () => {
  let time = 5000;
  let calls = 0;
  const retention = createMarmotRetention({
    allowed: () => true,
    now: () => time,
    nextDue: async () => 5000,
    sweep: async () => {
      calls++;
      throw new Error("storage unavailable");
    },
  });
  try {
    retention.setActive(true);
    await Bun.sleep(0);
    expect(calls).toBe(1);
    time += 59_999;
    retention.changed();
    await Bun.sleep(0);
    expect(calls).toBe(1);
    time++;
    retention.changed();
    await Bun.sleep(0);
    expect(calls).toBe(2);
  } finally {
    retention.close();
  }
});
