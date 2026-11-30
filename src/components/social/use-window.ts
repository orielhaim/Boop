import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import {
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
import { useLocal } from "@/services/local-context";

export function useSocialSession() {
  const { social } = useLocal();
  return useSyncExternalStore(social.subscribe, social.getState);
}

export function useSocialRelays(): SocialRelayConfig[] {
  const { relays } = useLocal();
  const configuration = useSyncExternalStore(
    relays.subscribe,
    relays.configuration,
  );
  return useMemo(
    () => socialRelayConfiguration(configuration),
    [configuration],
  );
}

export function useSocialConnectivity() {
  const { relays } = useLocal();
  return useSyncExternalStore(relays.subscribe, relays.getStatus);
}

type Source = { feed: SocialFeedSource } | { thread: SocialTarget };
type Lease = {
  session: SocialSessionHandle;
  source: Source;
  abort: AbortController;
  window?: SocialWindow;
  leave: () => Promise<void>;
  priority: number;
};
type View = { lease: Lease; snapshot: SocialSnapshot };

const retained = new Set<Lease>();
const retainedLimit = 6;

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
  const { session, status } = useSocialSession();
  const { social } = useLocal();
  const [view, setView] = useState<View>();
  const [failed, setFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const retry = useCallback(() => setAttempt((value) => value + 1), []);
  const mounted = useRef<Lease>(undefined);
  const recovered = useRef<SocialSessionHandle | undefined>(undefined);
  const latest = useRef<View>(undefined);
  const activityQueue = useRef(Promise.resolve());
  const commandWork = useRef<Promise<unknown> | undefined>(undefined);
  const visible = useRef<string[]>([]);
  const activate = useRef<(ids: string[]) => void>(undefined);
  const activeRef = useRef(active);
  useEffect(() => {
    activeRef.current = active;
    if (mounted.current)
      mounted.current.priority = active ? 2 : keepWarm ? 1 : 0;
  }, [active, keepWarm]);
  const shouldOpen = active || keepWarm;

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
        retained.delete(lease);
        if (mounted.current === lease) {
          mounted.current = undefined;
          latest.current = undefined;
          setView(undefined);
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
        const next = { lease, snapshot: window.initial };
        latest.current = next;
        setView(next);
      } catch {
        if (!abort.signal.aborted) {
          setFailed(true);
          await lease.leave();
        }
      }
    })();
  }, [active, attempt, keepWarm, session, shouldOpen, source]);

  useEffect(
    () => () => {
      const lease = mounted.current;
      if (lease) void lease.leave();
    },
    [attempt, session, source],
  );

  const current =
    view?.lease.session === session && view?.lease.source === source
      ? view
      : undefined;
  const lease = current?.lease;

  useEffect(() => {
    if (!lease?.window || !active) return;
    const { window } = lease;
    const stop = new AbortController();
    function setActivity(ids: string[]) {
      activityQueue.current = activityQueue.current
        .then(async () => {
          if (
            !stop.signal.aborted &&
            !lease?.abort.signal.aborted &&
            ids === visible.current
          ) {
            await window.activity("focused", ids);
          }
        })
        .catch(() => {});
    }
    activate.current = setActivity;
    setActivity(visible.current);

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
          const next = { lease, snapshot };
          latest.current = next;
          setView(next);
        }
      } catch (error) {
        if (stop.signal.aborted || lease.abort.signal.aborted) return;
        if (social.getState().session !== lease.session) return;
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
      }
    })();

    return () => {
      stop.abort();
      activate.current = undefined;
      activityQueue.current = activityQueue.current
        .then(async () => {
          if (!lease.abort.signal.aborted) await window.activity("suspended");
        })
        .catch(() => {});
    };
  }, [active, lease, retry, social]);

  const reportVisible = useCallback((ids: string[]) => {
    if (
      ids.length === visible.current.length &&
      ids.every((id, index) => id === visible.current[index])
    )
      return;
    visible.current = ids.slice(0, 40);
    activate.current?.(visible.current);
  }, []);

  const command = useCallback(
    async (command: SocialCommand, anchor?: string) => {
      const entry = latest.current;
      const window = entry?.lease.window;
      if (!entry || !window || !activeRef.current || commandWork.current)
        return;
      const abort = entry.lease.abort;
      const run = (async () => {
        let { revision } = entry.snapshot;
        if (
          anchor &&
          anchor !== entry.snapshot.info.anchor &&
          entry.snapshot.posts.some(({ id }) => id === anchor)
        ) {
          try {
            const result = await window.command(
              { kind: "anchor", target: anchor },
              revision,
            );
            revision = result.revision;
          } catch (error) {
            if (!(
              error instanceof SocialBridgeError &&
              error.code === "SocialInvalidConfiguration"
            ))
              throw error;
          }
        }
        if (!abort.signal.aborted && activeRef.current) {
          return window.command(command, revision);
        }
      })();
      commandWork.current = run;
      try {
        const result = await run;
        return abort.signal.aborted ? undefined : result;
      } finally {
        if (commandWork.current === run) commandWork.current = undefined;
      }
    },
    [],
  );

  return {
    snapshot: current?.snapshot,
    command,
    reportVisible,
    failed,
    retry,
    status,
  };
}
