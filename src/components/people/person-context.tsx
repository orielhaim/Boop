import { useCallHistory } from "@/components/calls/use-call-history";
import { router } from "expo-router";
import {
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { useTranslation } from "react-i18next";
import { ActivityIndicator } from "react-native";
import { conversationRoute } from "@/components/messages/marmot-inbox";
import { useMarmotWindow } from "@/components/messages/marmot-window";
import { Action } from "@/components/ui/kit";
import { ListGroup, ListRow } from "@/components/ui/list-group";
import { QuietState } from "@/components/ui/messenger-ui";
import { marmot, type MarmotChatList } from "@/core/marmot/native";
import { createSharedGroupLookup } from "@/core/marmot/shared-groups";
import { namespaces } from "@/i18n";
import { useLocal } from "@/services/local-context";

export function PersonCallHistory({ publicKey }: { publicKey: string }) {
  const { t, i18n } = useTranslation(namespaces);
  const calls = useCallHistory(publicKey);
  if (!calls.length) return null;
  const format = new Intl.DateTimeFormat(i18n.resolvedLanguage, {
    dateStyle: "medium",
    timeStyle: "short",
  });
  return (
    <ListGroup title={t("calls:recents")}>
      {calls.map((call) => (
        <ListRow
          key={call.id}
          icon={call.outcome === "missed" ? "missed" : call.direction}
          title={t(
            call.direction === "incoming" ? "calls:incoming" : "calls:call",
          )}
          detail={format.format(call.startedAt)}
        />
      ))}
    </ListGroup>
  );
}

const openInbox = () => marmot.openChatList("chats");
const openArchive = () => marmot.openChatList("archived");
type GroupRow = MarmotChatList["rows"][number];

export function PersonGroups({
  publicKey,
  active,
}: {
  publicKey: string;
  active: boolean;
}) {
  const { t } = useTranslation(namespaces);
  const { identity, lock, marmotSession, privacy } = useLocal();
  const session = useSyncExternalStore(
    marmotSession.subscribe,
    marmotSession.revision,
  );
  const inbox = useMarmotWindow(openInbox, active);
  const archive = useMarmotWindow(openArchive, active);
  const lookup = useMemo(
    () =>
      createSharedGroupLookup(
        identity.publicKey,
        publicKey,
        marmot.groupMemberIds,
      ),
    [identity.publicKey, publicKey],
  );
  const inboxSnapshot = inbox.snapshot;
  const archiveSnapshot = archive.snapshot;
  const [result, setResult] = useState<{
    session: number;
    groups: GroupRow[];
  }>();
  const [failed, setFailed] = useState(false);
  const [retry, setRetry] = useState(0);
  const paging = useRef(false);
  const [loadingMore, setLoadingMore] = useState(false);

  useEffect(() => {
    if (!active || !inboxSnapshot || !archiveSnapshot) return;
    let cancelled = false;
    const isCurrent = () => {
      const state = lock.getState();
      return (
        !cancelled &&
        state.active &&
        !state.locked &&
        !privacy.isBlocked(publicKey) &&
        marmotSession.revision() === session
      );
    };
    void lookup([...inboxSnapshot.rows, ...archiveSnapshot.rows], isCurrent)
      .then((groups) => {
        if (!groups || !isCurrent()) return;
        setResult((previous) =>
          previous?.session === session &&
          previous.groups.length === groups.length &&
          groups.every((group, i) => group === previous.groups[i])
            ? previous
            : { session, groups },
        );
        setFailed(false);
      })
      .catch(() => {
        if (isCurrent()) setFailed(true);
      });
    return () => {
      cancelled = true;
    };
  }, [
    archiveSnapshot,
    active,
    session,
    lookup,
    inboxSnapshot,
    lock,
    marmotSession,
    privacy,
    publicKey,
    retry,
  ]);

  const groups = result?.session === session ? result.groups : undefined;
  const hasMore = inboxSnapshot?.hasMoreAfter || archiveSnapshot?.hasMoreAfter;

  async function loadMore() {
    if (paging.current) return;
    paging.current = true;
    setLoadingMore(true);
    try {
      await Promise.all([
        inboxSnapshot?.hasMoreAfter ? inbox.window?.page("forward") : undefined,
        archiveSnapshot?.hasMoreAfter
          ? archive.window?.page("forward")
          : undefined,
      ]);
    } catch {
      setFailed(true);
    } finally {
      paging.current = false;
      setLoadingMore(false);
    }
  }

  if (active && (failed || inbox.error || archive.error)) {
    return (
      <>
        <QuietState icon="people" title={t("common:unavailable")} />
        <Action
          onPress={() => {
            setFailed(false);
            if (inbox.error) inbox.retry();
            if (archive.error) archive.retry();
            setRetry((current) => current + 1);
          }}
        >
          {t("common:retry")}
        </Action>
      </>
    );
  }
  if (!groups)
    return active ? (
      <ActivityIndicator accessibilityLabel={t("common:checking")} />
    ) : null;
  return (
    <>
      {groups.length > 0 ? (
        <ListGroup>
          {groups.map((group) => (
            <ListRow
              key={group.id}
              icon="people"
              title={group.title || t("messages:marmot.group")}
              onPress={() =>
                router.push(conversationRoute(group.id, "details"))
              }
            />
          ))}
        </ListGroup>
      ) : !hasMore ? (
        <QuietState icon="people" title={t("messenger:noSharedGroups")} />
      ) : null}
      {hasMore && (
        <Action disabled={loadingMore} onPress={() => void loadMore()}>
          {t("messages:marmot.loadMore")}
        </Action>
      )}
    </>
  );
}
