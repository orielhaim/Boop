import { useLayoutEffect, useRef } from "react";
import { AppState } from "react-native";
import { socialAction } from "@/core/social/mutations";
import { useLocal } from "@/services/local-context";
import { useSocialSession } from "./use-window";
import { useIsReplying } from "./reply";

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
  const editing = useIsReplying();
  const { social } = useLocal();
  const recorded = useRef<string>(undefined);
  const targetKind = target?.kind;
  const targetValue = target
    ? target.kind === "post"
      ? target.eventId
      : target.kind === "profile"
        ? target.publicKey
        : target.topic
    : undefined;

  useLayoutEffect(() => {
    if (editing || !targetKind || !targetValue || !session || !eligible) return;
    const key = `${session.generation}:${targetKind}:${targetValue}`;
    if (recorded.current === key) return;
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const record = () => {
      timer = undefined;
      if (
        AppState.currentState !== "active" ||
        social.getState().session !== session
      )
        return;
      recorded.current = key;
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
      void socialAction(session, action, controller.signal).catch(() => {});
    };
    const update = (state: typeof AppState.currentState) => {
      if (state !== "active") {
        clearTimeout(timer);
        timer = undefined;
      } else if (timer === undefined && recorded.current !== key) {
        timer = setTimeout(record, dwellMs);
      }
    };
    const subscription = AppState.addEventListener("change", update);
    update(AppState.currentState);
    return () => {
      subscription.remove();
      clearTimeout(timer);
      controller.abort();
    };
  }, [editing, eligible, session, social, targetKind, targetValue]);
}
