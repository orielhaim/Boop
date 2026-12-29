import { createRecovery } from "./recovery";
import { z } from "zod";

const groupId = z.string().regex(/^(?:[a-f0-9]{2}){1,256}$/u);
const successors = z.record(groupId, groupId);

export type ConversationIds = ReturnType<typeof createConversationIds>;

/** MDK alone authenticates and persists stitches. Keep Boop-owned keys
 * stable (including the associated data of sealed caches). The identity
 * sent to a peer is always the current group, never a device-local alias. */
export function createConversationIds() {
  let origins = new Map<string, string>();
  let heads = new Map<string, string>();
  let chains = new Map<string, readonly string[]>();
  const stable = (id: string) => origins.get(id) ?? id;
  const current = (id: string) => heads.get(id) ?? id;

  function replace(
    input: unknown,
    beforeInstall?: (resolve: (id: string) => string) => (() => void) | void,
  ) {
    const edges = new Map(Object.entries(successors.parse(input)));
    const children = new Set(edges.values());
    if (children.size !== edges.size)
      throw new Error("InvalidConversationLineage");
    const nextOrigins = new Map<string, string>();
    const nextHeads = new Map<string, string>();
    const nextChains = new Map<string, readonly string[]>();
    for (const origin of edges.keys()) {
      if (children.has(origin)) continue;
      let head = origin;
      const chain = [origin];
      for (
        let next = edges.get(head);
        next !== undefined;
        next = edges.get(head)
      ) {
        chain.push(next);
        head = next;
      }
      nextChains.set(origin, chain);
      for (const id of chain) {
        if (id !== origin) nextOrigins.set(id, origin);
        if (id !== head) nextHeads.set(id, head);
      }
    }
    // A cycle has no root. Never partially install an invalid snapshot.
    if (nextOrigins.size !== edges.size)
      throw new Error("InvalidConversationLineage");
    if (
      origins.size === nextOrigins.size &&
      [...nextOrigins].every(
        ([id, root]) =>
          stable(id) === root && current(id) === (nextHeads.get(id) ?? id),
      )
    )
      return false;
    const notify = beforeInstall?.((id) => nextOrigins.get(id) ?? id);
    origins = nextOrigins;
    heads = nextHeads;
    chains = nextChains;
    notify?.();
    return true;
  }
  return {
    stable,
    current,
    replace,
    lineage: (id: string) => chains.get(stable(id)) ?? [id],
  };
}

/** A new subscription and each catch-up close any gap in the live events.
 * Only install a complete snapshot from the same protected account session. */
export function watchConversationIds({
  read,
  revision,
  allowed,
  install,
}: {
  read: () => Promise<unknown>;
  revision: () => number;
  allowed: () => boolean;
  install: (value: unknown) => void;
}) {
  let pending = false;
  let running = false;
  let stopped = false;
  const recovery = createRecovery(refresh);
  function refresh() {
    if (stopped || !allowed()) return;
    if (running) {
      pending = true;
      return;
    }
    const epoch = revision();
    pending = false;
    running = true;
    void read()
      .then((value) => {
        if (stopped || !allowed() || epoch !== revision() || pending) return;
        install(value);
        recovery.reset();
      })
      .catch(() => {
        if (!stopped && allowed() && epoch === revision()) recovery.schedule();
      })
      .finally(() => {
        running = false;
        if (pending) refresh();
      });
  }
  return {
    refresh,
    stop() {
      stopped = true;
      recovery.cancel();
    },
  };
}
