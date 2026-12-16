import {
  createContext,
  type ReactNode,
  useContext,
  useEffect,
  useState,
  useSyncExternalStore,
} from "react";
import type { MarmotChatList } from "@/core/marmot/native";
import { createInvitationLookup } from "@/core/marmot/invitations";
import { useLocal } from "@/services/local-context";
import { useAccountMarmotWindow } from "./marmot-window";

type ListWindow = ReturnType<
  typeof useAccountMarmotWindow<MarmotChatList, "forward" | "backward">
>;

const ChatLists = createContext<{
  inbox: ListWindow;
  inboxEmpty: boolean;
  archive: ListWindow;
  invitations: ListWindow;
  inviters: ReturnType<typeof createInvitationLookup>;
} | null>(null);

export function MarmotChatLists({
  enabled,
  children,
}: {
  enabled: boolean;
  children: ReactNode;
}) {
  const { privacy, lock, isCurrent, marmotChats, deviceController } =
    useLocal();
  const inbox = useAccountMarmotWindow(marmotChats.openInbox, enabled);
  const archive = useAccountMarmotWindow(marmotChats.openArchive, enabled);
  const invitations = useAccountMarmotWindow(
    marmotChats.openInvitations,
    enabled,
  );
  const active = useSyncExternalStore(lock.subscribe, () => {
    const state = lock.getState();
    return state.active && !state.locked;
  });
  useEffect(() => {
    if (enabled && active) return deviceController.observeHistory();
  }, [deviceController, enabled, active]);
  const [inviters] = useState(() =>
    createInvitationLookup(marmotChats.groupInvitation),
  );
  const requests = invitations.snapshot?.rows;
  useEffect(() => {
    inviters.sync(requests ?? [], enabled && active && isCurrent());
    return inviters.pause;
  }, [active, enabled, inviters, isCurrent, requests]);
  useSyncExternalStore(privacy.subscribe, privacy.revision);
  const snapshot = inbox.snapshot;
  const inboxEmpty = Boolean(
    snapshot &&
    !snapshot.hasMoreAfter &&
    snapshot.rows.every(
      (row) =>
        row.archived ||
        row.invited ||
        (row.kind === "direct" && row.peer && privacy.isBlocked(row.peer)),
    ),
  );
  return (
    <ChatLists.Provider
      value={{ inbox, inboxEmpty, archive, invitations, inviters }}
    >
      {children}
    </ChatLists.Provider>
  );
}

export function useMarmotChatLists() {
  const lists = useContext(ChatLists);
  if (!lists) throw new Error("Chat lists are unavailable");
  return lists;
}
