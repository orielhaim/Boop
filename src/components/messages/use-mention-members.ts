import { useCallback, useMemo } from "react";
import { useLocal } from "@/services/local-context";
import { useContactDirectory } from "@/db/contacts";
import { useMarmotWindow } from "./marmot-window";

export function useMentionMembers(group: string, enabled: boolean) {
  const { byKey } = useContactDirectory(enabled);
  const { marmotChats } = useLocal();
  const watch = useCallback(
    () => marmotChats.openGroupRoster(group),
    [group, marmotChats],
  );
  const { snapshot, error, retry } = useMarmotWindow(watch, enabled);
  const roster =
    snapshot?.details.membership === "member"
      ? snapshot.details.members
      : undefined;
  const members = useMemo(() => {
    return roster?.map((member) => ({
      ...member,
      label: byKey.get(member.id)?.name || member.name || member.npub,
    }));
  }, [byKey, roster]);
  return { members, failed: Boolean(error), retry };
}
