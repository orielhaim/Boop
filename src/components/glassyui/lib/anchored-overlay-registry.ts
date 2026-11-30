import type { ReactNode } from "react";

export type OverlayScope = (content: ReactNode) => ReactNode;
export type AnchoredOverlayEntry = {
  key: string;
  content: ReactNode;
  scope?: OverlayScope;
  onRequestClose?: () => void;
  modal: boolean;
};
export type AnchoredOverlayApi = {
  show: (
    key: string,
    content: ReactNode,
    scope?: OverlayScope,
    onRequestClose?: () => void,
    modal?: boolean,
  ) => void;
  dismiss: (key: string) => void;
  dismissTop: () => void;
  requestClose: () => boolean;
};
export type AnchoredOverlayRegistry = AnchoredOverlayApi & {
  getSnapshot: () => AnchoredOverlayEntry[];
  subscribe: (listener: () => void) => () => void;
};

/** Registry snapshots keep the same identity until an overlay changes. */
export function createAnchoredOverlayRegistry(): AnchoredOverlayRegistry {
  let entries: AnchoredOverlayEntry[] = [];
  const listeners = new Set<() => void>();
  const publish = (next: AnchoredOverlayEntry[]) => {
    if (next === entries) return;
    entries = next;
    for (const listener of listeners) listener();
  };

  return {
    getSnapshot: () => entries,
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    show(key, content, scope, onRequestClose, modal = true) {
      const index = entries.findIndex((entry) => entry.key === key);
      const updated = { key, content, scope, onRequestClose, modal };
      if (index < 0) {
        publish([...entries, updated]);
      } else {
        const next = entries.slice();
        next[index] = updated;
        publish(next);
      }
    },
    dismiss(key) {
      const next = entries.filter((entry) => entry.key !== key);
      if (next.length !== entries.length) publish(next);
    },
    dismissTop() {
      if (entries.length) publish(entries.slice(0, -1));
    },
    requestClose() {
      const top = entries.at(-1);
      if (!top) return false;
      if (top.onRequestClose) top.onRequestClose();
      else publish(entries.slice(0, -1));
      return true;
    },
  };
}
