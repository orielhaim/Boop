import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import {
  getSocialRelayConnectionStatuses,
  openSocialFeed,
  openSocialThread,
  SocialBridgeError,
  type SocialCommand,
  type SocialFeedSource,
  type SocialRelayConfig,
  type SocialSessionHandle,
  type SocialSnapshot,
  type SocialTarget,
  type SocialWindow,
} from "@/core/social/native";
import { applySocialUpdate } from "@/core/social/projection";
import { socialRelayConfiguration } from "@/core/social/runtime";
import { createWindowCommands } from "@/core/social/window-commands";
import { useLocal } from "@/services/local-context";

export function useSocialSession() {
  const { social } = useLocal();
  return useSyncExternalStore(social.subscribe, social.getState);
}

export function useSocialPresentation() {
  const state = useSocialSession();
  return state.status === "paused" ? state.presentation : state.session;
}

export function useSocialRelays(): SocialRelayConfig[] {
  const { accountRelays } = useLocal();
  const { eligible } = useSyncExternalStore(
    accountRelays.subscribe,
    accountRelays.snapshot,
  );
  return useMemo(() => socialRelayConfiguration(eligible), [eligible]);
}

const emptyRelayConnections: ReadonlyMap<string, boolean> = new Map();

export function useSocialRelayConnections(
  active: boolean,
): ReadonlyMap<string, boolean> {
  const { session } = useSocialSession();
  const relays = useSocialRelays();
  const relayKey = relays.length ? JSON.stringify(relays) : "";
  const [snapshot, setSnapshot] = useState<{
    session: SocialSessionHandle;
    relayKey: string;
    connections: ReadonlyMap<string, boolean>;
  }>();

  useEffect(() => {
    if (!active || !session || !relayKey) return;
    let stopped = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const refresh = async () => {
      try {
        const rows = await getSocialRelayConnectionStatuses(session);
        if (!stopped)
          setSnapshot({
            session,
            relayKey,
            connections: new Map(
              rows.map(({ url, connected }) => [url, connected]),
            ),
          });
      } catch {
        if (!stopped) setSnapshot(undefined);
      }
      if (!stopped) timer = setTimeout(() => void refresh(), 2_000);
    };
    void refresh();
    return () => {
      stopped = true;
      clearTimeout(timer);
    };
  }, [active, relayKey, session]);

  return active &&
    snapshot &&
    snapshot.session === session &&
    snapshot.relayKey === relayKey
    ? snapshot.connections
    : emptyRelayConnections;
}

type Source = { feed: SocialFeedSource } | { thread: SocialTarget };
type Lease = {
  session: SocialSessionHandle;
  source: Source;
  abort: AbortController;
  window?: SocialWindow;
  leave: () => Promise<void>;
  priority: number;
  commands?: ReturnType<
    typeof createWindowCommands<
      SocialCommand,
      Awaited<ReturnType<SocialWindow["command"]>> | undefined
    >
  >;
};
type SettledSync = Exclude<
  SocialSnapshot["info"]["sync"],
  "syncing" | "suspended"
>;
type View = {
  lease: Lease;
  snapshot: SocialSnapshot;
  settledSync?: SettledSync;
};

function settleView(
  lease: Lease,
  snapshot: SocialSnapshot,
  previous?: View,
): View {
  const sync = snapshot.info.sync;
  return {
    lease,
    snapshot,
    settledSync:
      sync === "syncing" || sync === "suspended" ? previous?.settledSync : sync,
  };
}

const retained = new Set<Lease>();
const retainedLimit = 6;
const visibilityReportInterval = 100;
const preparationDeadline = 5_000;

export function useSocialWindow(
  source: Source,
  {
    active,
    keepWarm = false,
  }: {
    active: boolean;
    keepWarm?: boolean;
  },
) {
  const state = useSocialSession();
  const { session, status } = state;
  const presentation = status === "paused" ? state.presentation : session;
  const { social } = useLocal();
  const [view, setView] = useState<View>();
  const [failed, setFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const retry = useCallback(() => setAttempt((value) => value + 1), []);
  const mounted = useRef<Lease>(undefined);
  const prepared = useRef(new WeakSet<Lease>());
  const recovered = useRef<SocialSessionHandle | undefined>(undefined);
  const latest = useRef<View>(undefined);
  const preserved = useRef<View>(undefined);
  useLayoutEffect(() => {
    preserved.current = view;
  }, [view]);
  const activityQueue = useRef(Promise.resolve());
  const visible = useRef<string[]>([]);
  const visibleRows = useRef(new Set<string>());
  const visibilityReport = useRef<ReturnType<typeof setTimeout>>(undefined);
  const activate = useRef<(ids: string[]) => void>(undefined);
  const activeRef = useRef(active);
  useLayoutEffect(() => {
    activeRef.current = active;
    if (mounted.current)
      mounted.current.priority = active ? 2 : keepWarm ? 1 : 0;
    if (!active) mounted.current?.commands?.suspend();
    return () => {
      activeRef.current = false;
    };
  }, [active, keepWarm]);
  const shouldOpen = active || keepWarm;
  // Lease lifetime follows native authorization. Painted rows may outlive
  // the lease, but never their source, lock boundary or account generation.
  if (
    view &&
    (view.lease.session !== presentation || view.lease.source !== source)
  )
    setView(undefined);

  useEffect(() => {
    if (!session || !shouldOpen || mounted.current) return;
    setFailed(false);
    const abort = new AbortController();
    const lease: Lease = {
      session,
      source,
      abort,
      priority: activeRef.current ? 2 : keepWarm ? 1 : 0,
      async leave() {
        if (abort.signal.aborted) return;
        abort.abort();
        lease.commands?.close();
        retained.delete(lease);
        if (mounted.current === lease) {
          mounted.current = undefined;
          latest.current = undefined;
        }
        await lease.window?.close().catch(() => {});
      },
    };
    mounted.current = lease;
    const existing = [...retained].filter((entry) => entry.session === session);
    const released =
      existing.length >= retainedLimit
        ? existing.sort((a, b) => a.priority - b.priority)[0]?.leave()
        : undefined;
    retained.add(lease);
    void (async () => {
      try {
        await released;
        if (abort.signal.aborted) return;
        const window =
          "feed" in source
            ? await openSocialFeed(session, source.feed, abort.signal)
            : await openSocialThread(session, source.thread, abort.signal);
        lease.window = window;
        if (abort.signal.aborted) {
          await window.close().catch(() => {});
          return;
        }
        const prior = preserved.current;
        const previous =
          prior?.lease.source === source && prior.lease.session === session
            ? prior
            : undefined;
        let initial = window.initial;
        const order = previous?.snapshot.info.thread?.order;
        if (order && order !== initial.info.thread?.order) {
          await window.command(
            { kind: "order_replies", target: order },
            initial.revision,
          );
          if (abort.signal.aborted) return;
          initial = await window.snapshot();
          if (abort.signal.aborted) return;
        }
        const next = settleView(lease, initial, previous);
        let commandRevision = next.snapshot.revision;
        const admitted = () =>
          !abort.signal.aborted &&
          activeRef.current &&
          mounted.current === lease &&
          social.getState().session === session;
        lease.commands = createWindowCommands(async (intent, anchor) => {
          const entry = latest.current;
          if (!admitted() || entry?.lease !== lease) return;
          let { revision } = entry.snapshot;
          if (BigInt(commandRevision.sequence) > BigInt(revision.sequence))
            revision = commandRevision;
          if (
            anchor &&
            anchor !== entry.snapshot.info.anchor &&
            entry.snapshot.posts.some(({ id }) => id === anchor)
          ) {
            try {
              revision = (
                await window.command(
                  { kind: "anchor", target: anchor },
                  revision,
                )
              ).revision;
            } catch (error) {
              if (!(
                error instanceof SocialBridgeError &&
                error.code === "SocialInvalidConfiguration"
              ))
                throw error;
            }
          }
          if (!admitted()) return;
          const result = await window.command(intent, revision);
          commandRevision = result.revision;
          return admitted() ? result : undefined;
        });
        latest.current = next;
        setView(next);
      } catch {
        if (!abort.signal.aborted) {
          setFailed(true);
          await lease.leave();
        }
      }
    })();
  }, [active, attempt, keepWarm, session, shouldOpen, social, source]);

  useEffect(
    () => () => {
      const lease = mounted.current;
      if (lease) void lease.leave();
    },
    [attempt, session, source],
  );

  const current =
    view?.lease.session === presentation && view?.lease.source === source
      ? view
      : undefined;
  const lease =
    current?.lease.session === session && !current.lease.abort.signal.aborted
      ? current.lease
      : undefined;

  useEffect(() => {
    if (!lease?.window) return;
    const preparing =
      !active &&
      keepWarm &&
      !prepared.current.has(lease) &&
      !latest.current?.snapshot.posts.length;
    if (!active && !preparing) return;
    if (preparing) prepared.current.add(lease);
    const { window } = lease;
    const stop = new AbortController();
    function suspend() {
      if (stop.signal.aborted) return;
      stop.abort();
      activityQueue.current = activityQueue.current
        .then(async () => {
          if (!lease?.abort.signal.aborted) await window.activity("suspended");
        })
        .catch(() => {});
    }
    function setActivity(ids: string[]) {
      activityQueue.current = activityQueue.current
        .then(async () => {
          if (
            !stop.signal.aborted &&
            !lease?.abort.signal.aborted &&
            social.getState().session === lease?.session &&
            (preparing || ids === visible.current)
          ) {
            await window.activity(
              preparing ? "preparing" : "focused",
              preparing ? [] : ids,
            );
          }
        })
        .catch(() => {});
    }
    if (active) activate.current = setActivity;
    setActivity(visible.current);
    const deadline = preparing
      ? setTimeout(suspend, preparationDeadline)
      : undefined;

    void (async () => {
      try {
        let snapshot = latest.current?.snapshot ?? window.initial;
        while (!stop.signal.aborted) {
          const update = await window.observe(snapshot.revision, stop.signal);
          if (stop.signal.aborted) break;
          snapshot =
            applySocialUpdate(snapshot, update) ?? (await window.snapshot());
          if (
            stop.signal.aborted ||
            lease.abort.signal.aborted ||
            social.getState().session !== lease.session
          )
            break;
          const next = settleView(lease, snapshot, latest.current);
          latest.current = next;
          setView(next);
          if (
            preparing &&
            (snapshot.info.sync === "current" ||
              snapshot.info.sync === "local" ||
              snapshot.info.sync === "offline")
          )
            break;
        }
      } catch (error) {
        if (stop.signal.aborted || lease.abort.signal.aborted) return;
        if (social.getState().session !== lease.session) return;
        if (preparing) return;
        const revoked =
          error instanceof SocialBridgeError &&
          ["SocialCancelled", "SocialClosed", "SocialWindowClosed"].includes(
            error.code,
          );
        if (revoked && recovered.current !== lease.session) {
          recovered.current = lease.session;
          retry();
        } else {
          setFailed(true);
          await lease.leave();
        }
      } finally {
        clearTimeout(deadline);
        if (preparing) suspend();
      }
    })();

    return () => {
      clearTimeout(deadline);
      suspend();
      activate.current = undefined;
      clearTimeout(visibilityReport.current);
      visibilityReport.current = undefined;
      visible.current = [];
    };
  }, [active, keepWarm, lease, retry, social]);

  const reportVisible = useCallback((id: string, isVisible: boolean) => {
    if (isVisible) visibleRows.current.add(id);
    else visibleRows.current.delete(id);
    if (!activeRef.current || visibilityReport.current !== undefined) return;
    visibilityReport.current = setTimeout(() => {
      visibilityReport.current = undefined;
      const ids = [...visibleRows.current].slice(0, 40).sort();
      if (
        ids.length === visible.current.length &&
        ids.every((id, index) => id === visible.current[index])
      )
        return;
      visible.current = ids;
      activate.current?.(ids);
    }, visibilityReportInterval);
  }, []);

  useEffect(() => () => clearTimeout(visibilityReport.current), []);

  const command = useCallback(
    async (intent: SocialCommand, anchor?: string) => {
      if (!activeRef.current) return;
      return mounted.current?.commands?.enqueue(intent, anchor);
    },
    [],
  );

  return {
    presentation,
    snapshot: current?.snapshot,
    settledSync: current?.settledSync,
    command,
    reportVisible,
    failed,
    retry,
    status,
  };
}
