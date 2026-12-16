import { createStore } from "zustand/vanilla";
import { marmotErrorCode } from "./errors";

// Native events invalidate a projection. A user command also returns a fresh
// projection, so it can supersede a read but must never be replayed by one.
export function createAccountQuery<T>(read: () => Promise<T>) {
  type State = {
    value?: T;
    error?: string;
    phase: "idle" | "read" | "command";
  };
  const { getState, setState, subscribe } = createStore<State>(() => ({
    phase: "idle",
  }));
  let active: (() => boolean) | undefined;
  let turn = 0;
  let dirty = false;
  let detach: (() => void) | undefined;

  async function execute(task: () => Promise<T>, phase: "read" | "command") {
    const ticket = ++turn;
    dirty = false;
    setState({ phase, error: undefined });
    while (ticket === turn) {
      let result: Partial<State>;
      try {
        result = { value: await task(), error: undefined };
      } catch (error) {
        result = { error: marmotErrorCode(error) };
      }
      if (ticket !== turn) return;
      if (!active?.()) {
        setState({ phase: "idle" }, true);
        return;
      }
      if (!dirty) {
        setState({ ...result, phase: "idle" });
        return;
      }
      dirty = false;
      task = read;
      setState({ ...result, phase: "read" });
    }
  }
  function refresh() {
    if (!active?.()) return;
    if (getState().phase !== "idle") dirty = true;
    else void execute(read, "read");
  }
  return {
    subscribe,
    getState,
    refresh,
    async run(command: () => Promise<T>) {
      if (!active?.() || getState().phase === "command") return;
      await execute(command, "command");
    },
    open(
      allowed: () => boolean,
      watch: (invalidate: () => void) => () => void,
    ) {
      detach?.();
      active = allowed;
      const close = watch(() => {
        if (detach === stop) refresh();
      });
      function stop() {
        if (detach !== stop) return;
        detach = undefined;
        turn++;
        active = undefined;
        close();
        setState({ phase: "idle" }, true);
      }
      detach = stop;
      refresh();
      return stop;
    },
  };
}
