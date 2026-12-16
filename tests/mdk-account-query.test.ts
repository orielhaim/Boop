import { describe, expect, test } from "bun:test";
import { createAccountQuery } from "../src/core/marmot/account-query";
import { invitationReport } from "../src/core/marmot/invite-delivery";

describe("MDK focused reads", () => {
  test("subscribes before the first read, merges concurrent events, and never repeats a user action", async () => {
    const initial = Promise.withResolvers<string>();
    const action = Promise.withResolvers<string>();
    let notify = () => {};
    let watching = false;
    let reads = 0,
      commands = 0;
    const query = createAccountQuery(() => {
      expect(watching).toBe(true);
      return ++reads === 1 ? initial.promise : Promise.resolve("read " + reads);
    });
    const close = query.open(
      () => true,
      (invalidate) => {
        notify = invalidate;
        watching = true;
        return () => {
          watching = false;
        };
      },
    );
    notify();
    notify();
    expect(reads).toBe(1);
    initial.resolve("initial");
    await initial.promise;
    await Promise.resolve();
    expect(query.getState().value).toBe("read 2");
    const run = () =>
      query.run(() => {
        commands++;
        return action.promise;
      });
    const pending = run();
    await run();
    notify();
    notify();
    action.resolve("command");
    await pending;
    expect(query.getState().value).toBe("read 3");
    expect(commands).toBe(1);
    close();
    notify();
    await run();
    expect(reads).toBe(3);
    expect(commands).toBe(1);
    expect(query.getState()).toEqual({ phase: "idle" });
  });

  test("a user confirmation supersedes a background read and ignores its late result", async () => {
    const previous = Promise.withResolvers<string>();
    const query = createAccountQuery(() => previous.promise);
    const close = query.open(
      () => true,
      () => () => {},
    );
    expect(query.getState().phase).toBe("read");
    await query.run(async () => "confirmed");
    previous.resolve("stale");
    await previous.promise;
    expect(query.getState().value).toBe("confirmed");
    expect(query.getState().phase).toBe("idle");
    close();
  });

  test("expired focus and authorization cannot publish a result or execute a command", async () => {
    const late = Promise.withResolvers<number>();
    let allowed = true;
    const query = createAccountQuery(() => late.promise);
    const close = query.open(
      () => allowed,
      () => () => {},
    );
    allowed = false;
    late.resolve(9);
    await late.promise;
    let ran = false;
    await query.run(async () => {
      ran = true;
      return 4;
    });
    expect(ran).toBe(false);
    expect(query.getState().value).toBeUndefined();
    close();
    allowed = true;
    const stop = query.open(
      () => allowed,
      () => () => {},
    );
    await Promise.resolve();
    expect(query.getState().value).toBe(9);
    const command = Promise.withResolvers<number>();
    const work = query.run(() => command.promise);
    stop();
    const retire = query.open(
      () => allowed,
      () => () => {},
    );
    command.resolve(10);
    await work;
    expect(query.getState().value).toBe(9);
    retire();
  });
});

describe("MDK invitations", () => {
  const account = "ab".repeat(32);
  const delivery = {
    account,
    status: "relay_accepted",
    reason: null,
    devices: 2,
    accepted: 1,
    createdMs: 1000,
  } as const;
  const plan = {
    account,
    createdMs: 2000,
    status: "group_catching_up",
    reason: null,
  } as const;
  const report = {
    active: true,
    pending: [plan],
    deliveries: [delivery],
    expired: [],
  };
  test("a later pending batch replaces a previous acknowledgement for the same person", () => {
    expect(invitationReport.parse(report).rows).toEqual([plan]);
    const current = { ...delivery, createdMs: 3000 };
    expect(
      invitationReport.parse({ ...report, deliveries: [current] }).rows,
    ).toEqual([current]);
  });
  test("rejects contradictory receipt counts without guessing recipient delivery", () => {
    for (const accepted of [0, 3, -1])
      expect(
        invitationReport.safeParse({
          ...report,
          deliveries: [{ ...delivery, accepted }],
        }).success,
      ).toBe(false);
    const sending = {
      ...delivery,
      status: "sending",
      accepted: 0,
      reason: "proof_of_work_required",
    } as const;
    const expired = { id: "notice", account, own: true, expiredAt: 5 };
    expect(
      invitationReport.parse({
        active: false,
        pending: [],
        deliveries: [sending],
        expired: [expired],
      }),
    ).toEqual({ active: false, rows: [sending], expired: [expired] });
  });
});
