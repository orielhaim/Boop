import { useIsFocused, useNavigation } from "expo-router";
import { useEffect, useMemo, useSyncExternalStore } from "react";
import { createAccountQuery } from "@/core/marmot/account-query";
import { observeAccountChanges } from "@/core/marmot/native";
import { useChatsEnabled, useLocal } from "@/services/local-context";

export function useMarmotQuery<T>(
  read: (account: string) => Promise<T>,
  topic:
    | "relayHealthChanged"
    | "inviteDeliveryChanged"
    | "pendingExternalTreeInvitesChanged",
  group?: string,
  enabled = true,
) {
  const {
    identity,
    lock,
    features,
    marmotSession,
    marmotChats,
    deviceController,
    isCurrent,
  } = useLocal();
  const owner = identity.publicKey;
  const focused = useIsFocused();
  const navigation = useNavigation();
  const chats = useChatsEnabled();
  const unlocked = useSyncExternalStore(lock.subscribe, () => {
    const { active, locked } = lock.getState();
    return active && !locked;
  });
  const ready =
    useSyncExternalStore(marmotSession.subscribe, marmotSession.status) ===
    "ready";
  const revision = useSyncExternalStore(
    marmotSession.subscribe,
    marmotSession.revision,
  );
  const observing = useSyncExternalStore(
    deviceController.subscribe,
    () => deviceController.getState().connection === "observing",
  );
  const active = enabled && focused && chats && unlocked && ready && observing;
  const query = useMemo(
    () => createAccountQuery(() => read(owner)),
    [owner, read],
  );
  const state = useSyncExternalStore(query.subscribe, query.getState);
  useEffect(() => {
    if (!active) return;
    const allowed = () =>
      isCurrent() &&
      navigation.isFocused() &&
      features.getSnapshot().enabled.chats &&
      deviceController.getState().connection === "observing" &&
      !lock.getState().locked &&
      lock.getState().active &&
      marmotSession.status() === "ready" &&
      marmotSession.revision() === revision;
    return query.open(allowed, (invalidate) =>
      observeAccountChanges(owner, (event) => {
        if (
          event.kind === topic &&
          (event.kind !== "inviteDeliveryChanged" ||
            marmotChats.conversationKey(event.group) === group)
        )
          invalidate();
      }),
    );
  }, [
    active,
    deviceController,
    features,
    navigation,
    group,
    isCurrent,
    lock,
    marmotSession,
    marmotChats,
    owner,
    query,
    revision,
    topic,
  ]);
  return {
    active,
    ...state,
    busy: state.phase !== "idle",
    refresh: query.refresh,
    run: query.run,
  };
}

// Some MDK projections include transient flags that do not cause an event.
// Recheck only the local projection while the relevant screen is visible.
export function useMarmotRefresh(
  {
    active,
    busy,
    refresh,
  }: {
    active: boolean;
    busy: boolean;
    refresh: () => void;
  },
  delay: number | undefined,
) {
  useEffect(() => {
    if (!active || busy || delay === undefined) return;
    const timer = setTimeout(refresh, delay);
    return () => clearTimeout(timer);
  }, [active, busy, delay, refresh]);
}
