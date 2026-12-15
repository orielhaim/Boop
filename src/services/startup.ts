type StartupResult = {
  db: { $client: { closeSync(): void } };
} & (
  | { status: "welcome" }
  | {
      status: "ready";
      isCurrent(): boolean;
      lock: {
        getState(): { enabled: boolean; active: boolean; locked: boolean };
      };
    }
);

/** Own the one in-progress or open database shared by Boot and native intents. */
export function createStartup<Result extends StartupResult>(
  start: () => Promise<Result>,
) {
  let pending: Promise<Result> | undefined;
  let opened: Result | undefined;
  function initialize() {
    pending ??= start().then(
      (result) => {
        opened = result;
        return result;
      },
      (error) => {
        pending = undefined;
        throw error;
      },
    );
    return pending;
  }
  function finish(db: Result["db"]) {
    if (opened?.db !== db) return;
    opened = undefined;
    pending = undefined;
    db.$client.closeSync();
  }
  function acceptsLiveLink() {
    if (opened?.status !== "ready" || !opened.isCurrent()) return false;
    const state = opened.lock.getState();
    return !state.enabled || (state.active && !state.locked);
  }
  return { initialize, finish, acceptsLiveLink };
}
