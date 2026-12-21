import {
  createContext,
  createRef,
  type ReactNode,
  type RefObject,
  type ComponentRef,
} from "react";
import type { View } from "react-native";
export type WindowView = RefObject<ComponentRef<typeof View> | null>;

export interface DropdownOverlay {
  owner: string;
  /** False during absorption so a new touch can reverse the session. */
  open: boolean;
  content: ReactNode;
  back: () => void;
  revoke: () => void;
}

/** One live overlay per native window. An old exit must never remove a replacement. */
export function createDropdownHost() {
  const stage = createRef<ComponentRef<typeof View>>();
  let current: DropdownOverlay | null = null;
  const listeners = new Set<() => void>();
  const publish = (next: DropdownOverlay | null) => {
    current = next;
    for (const listener of listeners) listener();
  };
  return {
    stage,
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    read: () => current,
    present(next: DropdownOverlay) {
      const old = current;
      publish(next);
      if (old && old.owner !== next.owner) old.revoke();
    },
    remove(owner: string) {
      if (current?.owner === owner) publish(null);
    },
    revoke() {
      const old = current;
      if (!old) return;
      publish(null);
      old.revoke();
    },
    back() {
      if (!current) return false;
      current.back();
      return true;
    },
  };
}

export const DropdownHostContext = createContext<ReturnType<
  typeof createDropdownHost
> | null>(null);
