import {
  createContext,
  type ReactNode,
  useContext,
  useSyncExternalStore,
} from "react";
import { marmot, type MarmotChatList } from "@/core/marmot/native";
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
} | null>(null);

const openInbox = () => marmot.openChatList("chats");
const openArchive = () => marmot.openChatList("archived");
const openInvitations = () =>
  marmot.openChatList("chats", { invitations: true });

export function MarmotChatLists({
  enabled,
  children,
}: {
  enabled: boolean;
  children: ReactNode;
}) {
  const inbox = useAccountMarmotWindow(openInbox, enabled);
  const archive = useAccountMarmotWindow(openArchive, enabled);
  const invitations = useAccountMarmotWindow(openInvitations, enabled);
  const { privacy } = useLocal();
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
    <ChatLists.Provider value={{ inbox, inboxEmpty, archive, invitations }}>
      {children}
    </ChatLists.Provider>
  );
}

export function useMarmotChatLists() {
  const lists = useContext(ChatLists);
  if (!lists) throw new Error("Chat lists are unavailable");
  return lists;
}
