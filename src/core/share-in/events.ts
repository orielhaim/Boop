import { createStore } from "zustand/vanilla";

// Expo replaces its Android SEND intent in place. No payload or content URI
// goes into Expo Router, navigation history, persisted state or analytics.
export const incomingShareEvent = createStore<string | null>(() => null);
let serial = 0;

export function announceIncomingShare() {
  incomingShareEvent.setState(String(++serial), true);
}

export function finishIncomingShare(event: string) {
  if (incomingShareEvent.getState() === event)
    incomingShareEvent.setState(null, true);
}

export function isIncomingSharePath(path: string) {
  return /^(?:boop|expo-sharing):\/\/expo-sharing\/?$/iu.test(path);
}
