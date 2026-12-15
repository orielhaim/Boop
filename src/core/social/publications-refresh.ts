import type { SocialPublication } from "./mutations";

const activePublicationStates = new Set<SocialPublication["state"]>([
  "queued",
  "signing",
  "signed",
  "publishing",
  "retry_pending",
]);

const activeRelayStates = new Set<SocialPublication["relays"][number]["state"]>(
  ["pending", "publishing", "retry_pending"],
);

export function hasPendingPublications(
  publications: readonly SocialPublication[],
) {
  return publications.some(
    (publication) =>
      activePublicationStates.has(publication.state) ||
      publication.local_cache_pending ||
      publication.relays.some(
        (relay) =>
          activeRelayStates.has(relay.state) || relay.next_attempt_at !== null,
      ),
  );
}

export function createPublicationRefresh({
  read,
  publish,
  loading,
  failure,
  pollIntervalMs = 5_000,
}: {
  read: (signal: AbortSignal) => Promise<SocialPublication[]>;
  publish: (publications: SocialPublication[]) => void;
  loading: (value: boolean) => void;
  failure: (value: boolean) => void;
  pollIntervalMs?: number;
}) {
  let enabled = false;
  let suspended = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let pending = false;
  let request:
    | {
        controller: AbortController;
        promise: Promise<SocialPublication[] | undefined>;
      }
    | undefined;

  const clearTimer = () => {
    clearTimeout(timer);
    timer = undefined;
  };

  function schedule() {
    clearTimer();
    if (!enabled || suspended || !pending) return;
    timer = setTimeout(() => {
      timer = undefined;
      void refresh({ quiet: true });
    }, pollIntervalMs);
  }

  function refresh({ quiet = false }: { quiet?: boolean } = {}) {
    if (!enabled || suspended) return Promise.resolve(undefined);
    if (request) return request.promise;

    const controller = new AbortController();
    clearTimer();
    failure(false);
    if (!quiet) loading(true);

    const { signal } = controller;
    const promise = Promise.resolve()
      .then(() => (signal.aborted ? undefined : read(signal)))
      .then((publications) => {
        if (signal.aborted || !publications) return;
        pending = hasPendingPublications(publications);
        publish(publications);
        schedule();
        return publications;
      })
      .catch(() => {
        if (!signal.aborted) {
          failure(true);
          schedule();
        }
        return undefined;
      })
      .finally(() => {
        if (request?.controller !== controller) return;
        request = undefined;
        if (!quiet) loading(false);
      });
    request = { controller, promise };
    return promise;
  }

  return {
    start() {
      if (enabled) return refresh();
      enabled = true;
      suspended = false;
      return refresh();
    },
    refresh,
    pause() {
      if (!enabled || suspended) return;
      suspended = true;
      clearTimer();
      const currentRequest = request;
      request = undefined;
      currentRequest?.controller.abort();
      loading(false);
    },
    resume(refreshNow: boolean) {
      if (!enabled || !suspended) return Promise.resolve(undefined);
      suspended = false;
      if (refreshNow) return refresh({ quiet: true });
      schedule();
      return Promise.resolve(undefined);
    },
    stop() {
      if (!enabled) return;
      enabled = false;
      suspended = true;
      clearTimer();
      const currentRequest = request;
      request = undefined;
      currentRequest?.controller.abort();
      pending = false;
    },
  };
}
