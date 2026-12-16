import { createRecovery } from "./recovery";

type Conditions = { runtime: number; wifi: boolean; charging: boolean };

function same(first: Conditions | undefined, second: Conditions) {
  return (
    first?.runtime === second.runtime &&
    first.wifi === second.wifi &&
    first.charging === second.charging
  );
}

// A runtime starts closed. Serialize reports so a slow positive report can
// never overtake a later lock, unplug or network transition.
export function createBackupConditions(
  report: (wifi: boolean, charging: boolean) => Promise<void>,
) {
  let desired: Conditions | undefined;
  let applied: Conditions | undefined;
  let sending = false;
  const recovery = createRecovery(() => void flush());

  async function flush() {
    if (sending) return;
    sending = true;
    try {
      while (desired && !same(applied, desired)) {
        const next: Conditions = desired;
        try {
          await report(next.wifi, next.charging);
          applied = next;
          recovery.reset();
        } catch {
          applied = undefined;
          if (desired === next) {
            recovery.schedule();
            break;
          }
        }
      }
    } finally {
      sending = false;
    }
  }

  return (runtime: number | undefined, wifi = false, charging = false) => {
    if (runtime === undefined) {
      desired = undefined;
      applied = undefined;
      recovery.reset();
      return;
    }
    const next = { runtime, wifi, charging };
    if (same(desired, next)) return;
    desired = next;
    recovery.reset();
    void flush();
  };
}
