const maxTimeout = 2_147_483_647;
const retryDelay = 60_000;
const minimumGap = 1000;

// MDK computes durable expiry and unread deferrals. The host owns a single
// wake-up, even if a sync and several native windows invalidate it at once.
export function createMarmotRetention({
  allowed,
  nextDue,
  sweep,
  now = Date.now,
}: {
  allowed: () => boolean;
  nextDue: () => Promise<number | null>;
  sweep: (at: number) => Promise<void>;
  now?: () => number;
}) {
  let enabled = false;
  let closed = false;
  let running = false;
  let dirty = false;
  let generation = 0;
  let earliestSweep = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const active = () => !closed && enabled && allowed();

  function wake(delay: number, fallback = false) {
    clearTimeout(timer);
    timer = setTimeout(
      () => void plan(fallback),
      Math.max(1, Math.min(delay, maxTimeout)),
    );
  }

  async function plan(fallback = false) {
    if (!active()) return;
    if (running) {
      dirty = true;
      return;
    }
    clearTimeout(timer);
    const epoch = generation;
    const current = () => epoch === generation && active();
    running = true;
    dirty = false;
    try {
      let due: number | null;
      try {
        due = fallback ? now() : await nextDue();
      } catch {
        // If even the deadline query fails, give the engine a bounded
        // opportunity to sweep. Another change can still replan sooner.
        if (current()) wake(retryDelay, true);
        return;
      }
      if (!current() || due === null) return;
      const time = now();
      const delay = Math.max(due, earliestSweep) - time;
      if (delay > 0) {
        wake(delay);
        return;
      }
      try {
        await sweep(time);
        earliestSweep = now() + minimumGap;
      } catch {
        earliestSweep = now() + retryDelay;
      }
      dirty = true;
    } finally {
      running = false;
      if (dirty && active()) void plan();
    }
  }

  function changed() {
    if (active()) void plan();
  }
  return {
    changed,
    setActive(next: boolean) {
      if (closed || enabled === next) return;
      generation++;
      enabled = next;
      clearTimeout(timer);
      changed();
    },
    close() {
      closed = true;
      generation++;
      clearTimeout(timer);
    },
  };
}
