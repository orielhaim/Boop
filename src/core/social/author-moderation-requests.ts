import { createStore } from "zustand/vanilla";

type MuteState =
  | { status: "loading" | "failed" }
  | { status: "ready" | "saving"; muted: boolean };

// One owner per profile and native session. Blur cancels both the initial
// lookup and any mutation, and refocus reads the authoritative mute list.
export function createAuthorModeration(
  read: (signal: AbortSignal) => Promise<boolean>,
  write: (muted: boolean, signal: AbortSignal) => Promise<unknown>,
) {
  const state = createStore<MuteState>(() => ({ status: "loading" }));
  let owner: AbortController | undefined;
  async function refresh(signal: AbortSignal) {
    state.setState({ status: "loading" }, true);
    try {
      const muted = await read(signal);
      if (!signal.aborted) state.setState({ status: "ready", muted }, true);
    } catch {
      if (!signal.aborted) state.setState({ status: "failed" }, true);
    }
  }

  return {
    subscribe: state.subscribe,
    snapshot: state.getState,
    active: () => !!owner && !owner.signal.aborted,
    start() {
      owner?.abort();
      const job = new AbortController();
      owner = job;
      void refresh(job.signal);
      return () => job.abort();
    },
    async select() {
      const signal = owner?.signal;
      const current = state.getState();
      if (!signal || signal.aborted) return;
      if (current.status === "failed") return refresh(signal);
      if (current.status !== "ready") return;
      const muted = !current.muted;
      state.setState({ status: "saving", muted: current.muted }, true);
      try {
        await write(muted, signal);
        if (!signal.aborted) state.setState({ status: "ready", muted }, true);
      } catch (error) {
        if (signal.aborted) return;
        // A failed reply does not prove the native write was rolled back.
        void refresh(signal);
        throw error;
      }
    },
  };
}
