import { useCallback, useSyncExternalStore } from "react";
import { useLocal } from "@/services/local-context";

export function useCallHistory(peer?: string) {
  const { callHistory } = useLocal();
  return useSyncExternalStore(
    useCallback(
      (notify) => callHistory.subscribe(peer, notify),
      [callHistory, peer],
    ),
    () => callHistory.snapshot(peer),
  );
}
