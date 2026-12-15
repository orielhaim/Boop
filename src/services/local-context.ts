import {
  createContext,
  useContext,
  useMemo,
  useSyncExternalStore,
} from "react";
import { featureNavigation } from "@/core/features/navigation";
import type { FeatureId } from "@/core/features/preferences";
import type { initializeLocal } from "./local";

export type LocalServices = Extract<
  Awaited<ReturnType<typeof initializeLocal>>,
  { status: "ready" }
>;

// Keep the provider identity stable when Fast Refresh reloads service setup.
export const LocalContext = createContext<LocalServices | null>(null);

export function useLocal() {
  const local = useContext(LocalContext);
  if (!local) throw new Error("Local services are unavailable");
  return local;
}

export function useChatsEnabled() {
  return useFeatureEnabled("chats");
}

export function useFeatureEnabled(id: FeatureId) {
  const { features } = useLocal();
  return useSyncExternalStore(
    features.subscribe,
    () => features.getSnapshot().enabled[id],
  );
}

export function useFeatureConfiguration() {
  const { features } = useLocal();
  return useSyncExternalStore(features.subscribe, features.getSnapshot);
}

export function useFeatureNavigation() {
  const configuration = useFeatureConfiguration();
  return useMemo(() => featureNavigation(configuration), [configuration]);
}

export function useChatPresentation() {
  const { chatPreferences } = useLocal();
  return useSyncExternalStore(
    chatPreferences.subscribePresentation,
    chatPreferences.presentation,
  );
}

export function useTranslationPreferences() {
  const { translationPreferences } = useLocal();
  return useSyncExternalStore(
    translationPreferences.subscribe,
    translationPreferences.getState,
  );
}
