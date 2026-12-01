import { expect, test } from "bun:test";
import { createWindowCommands } from "../src/core/social/window-commands";

type Command = { kind: "next" | "previous" | "refresh" | "jump" };

test("runs the latest page demand after an in-flight refresh", async () => {
  const gate = Promise.withResolvers<void>();
  const calls: [Command["kind"], string | undefined][] = [];
  const commands = createWindowCommands(async (command: Command, anchor) => {
    calls.push([command.kind, anchor]);
    if (command.kind === "refresh") await gate.promise;
    return calls.length;
  });
  const refresh = commands.enqueue({ kind: "refresh" });
  const dropped = commands.enqueue({ kind: "next" }, "a");
  const earlier = commands.enqueue({ kind: "previous" }, "b");
  const latest = commands.enqueue({ kind: "previous" }, "c");
  expect(await dropped).toBeUndefined();
  gate.resolve();
  expect(await Promise.all([refresh, earlier, latest])).toEqual([1, 2, 2]);
  expect(calls).toEqual([
    ["refresh", undefined],
    ["previous", "c"],
  ]);
});

test("closing a window retires queued work and late results", async () => {
  const gate = Promise.withResolvers<void>();
  const calls: string[] = [];
  const commands = createWindowCommands(async (command: Command) => {
    calls.push(command.kind);
    await gate.promise;
    return "result";
  });
  const running = commands.enqueue({ kind: "next" });
  const pending = commands.enqueue({ kind: "previous" });
  commands.close();
  expect(await pending).toBeUndefined();
  gate.resolve();
  expect(await running).toBeUndefined();
  expect(calls).toEqual(["next"]);
});
