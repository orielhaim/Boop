import { useEffect, useRef, useState } from "react";
import { AppState } from "react-native";
import { socialAction } from "@/core/social/mutations";
import { useSocialSession } from "./use-window";

type DwellTarget =
  | { kind: "post"; eventId: string }
  | { kind: "profile"; publicKey: string }
  | { kind: "topic"; topic: string };

const dwellMs = 8_000;

export function useSocialPersonalizationDwell(
  target: DwellTarget | null,
  eligible: boolean,
) {
  const { session } = useSocialSession();
  const [foreground, setForeground] = useState(
    () => AppState.currentState === "active",
  );
  const recorded = useRef(new Set<string>());
  const targetKind = target?.kind;
  const targetValue = target
    ? target.kind === "post"
      ? target.eventId
      : target.kind === "profile"
        ? target.publicKey
        : target.topic
    : undefined;

  useEffect(() => {
    const subscription = AppState.addEventListener("change", (state) =>
      setForeground(state === "active"),
    );
    return () => subscription.remove();
  }, []);

  useEffect(() => {
    if (!targetKind || !targetValue || !session || !eligible || !foreground)
      return;
    const key = `${session.generation}:${targetKind}:${targetValue}`;
    if (recorded.current.has(key)) return;
    const timer = setTimeout(() => {
      recorded.current.add(key);
      const action =
        targetKind === "post"
          ? {
              kind: "personalization_dwell" as const,
              event_id: targetValue,
              foreground_seconds: 8,
            }
          : targetKind === "profile"
            ? {
                kind: "personalization_profile_dwell" as const,
                public_key: targetValue,
                foreground_seconds: 8,
              }
            : {
                kind: "personalization_topic_dwell" as const,
                topic: targetValue,
                foreground_seconds: 8,
              };
      void socialAction(session, action).catch(() => {});
    }, dwellMs);
    return () => clearTimeout(timer);
  }, [eligible, foreground, session, targetKind, targetValue]);
}
