import { setStringAsync } from "expo-clipboard";
import { useCallback, useContext, useLayoutEffect, useRef } from "react";
import type {
  AccessibilityActionEvent,
  GestureResponderEvent,
} from "react-native";
import { useTranslation } from "react-i18next";
import {
  assessmentSummary,
  linkHeading,
} from "@/components/plugins/assessment-text";
import { AssessmentDetails } from "@/components/plugins/assessment-details";
import { activateLink, type LinkTarget } from "@/core/messaging/link-actions";
import { LocalContext } from "@/services/local-context";
import { useDialog } from "./dialog";

export function useLinkMenu(owner?: string | number, eligible = true) {
  const local = useContext(LocalContext);
  const dialog = useDialog();
  const { t } = useTranslation("settings");
  const pending = useRef<AbortController | null>(null);
  useLayoutEffect(
    () => () => pending.current?.abort(),
    [dialog, local, owner, eligible],
  );
  const activate = useCallback(
    async (target: LinkTarget, gesture: "press" | "longPress") => {
      pending.current?.abort();
      const controller = new AbortController();
      pending.current = controller;
      const menu = await activateLink(target, gesture, {
        mode: local?.privacy.preferences().linkReview ?? "long-press",
        checks: local?.plugins.assessments,
        signal: controller.signal,
        allowed: () =>
          eligible &&
          (!local ||
            (local.isCurrent() &&
              !local.lock.getState().locked &&
              local.lock.getState().active)),
      });
      if (!menu?.allowed()) return;
      const { url, reports, open, allowed } = menu;
      const summary = assessmentSummary(reports, t);
      const { title, detail } = linkHeading(
        url,
        target.confirmation?.displayHost?.unicode ??
          target.confirmation?.displayHost?.ascii ??
          summary?.host,
      );
      await dialog.show({
        title,
        subject: { icon: "link", detail },
        message:
          summary || !open || target.confirmation ? (
            <AssessmentDetails
              summary={summary}
              notice={
                !open
                  ? t("linkNoOpen")
                  : target.confirmation
                    ? t("linkConfirmDestination")
                    : undefined
              }
            />
          ) : undefined,
        actions: [
          {
            label: t("linkCopy"),
            icon: "copy",
            run: async (signal) => {
              if (signal.aborted || !allowed()) return;
              if (!(await setStringAsync(url)))
                throw new Error("ClipboardUnavailable");
            },
          },
          ...(open
            ? [
                {
                  label: t("linkOpen"),
                  icon: "openExternal" as const,
                  tone:
                    summary?.level === "high"
                      ? ("danger" as const)
                      : ("primary" as const),
                  onSelect: open,
                },
              ]
            : []),
        ],
      });
    },
    [dialog, local, t, eligible],
  );
  const bind = useCallback(
    (target: LinkTarget) => ({
      onPress(event?: GestureResponderEvent) {
        event?.stopPropagation();
        void activate(target, "press");
      },
      onLongPress(event: GestureResponderEvent) {
        event.stopPropagation();
        void activate(target, "longPress");
      },
      accessibilityActions: [{ name: "linkMenu", label: t("linkActions") }],
      onAccessibilityAction(event: AccessibilityActionEvent) {
        if (event.nativeEvent.actionName === "linkMenu") {
          event.stopPropagation();
          void activate(target, "longPress");
        }
      },
    }),
    [activate, t],
  );
  const linkProps = useCallback(
    (target: LinkTarget) => ({
      accessibilityRole: "link" as const,
      ...bind(target),
    }),
    [bind],
  );
  return { bind, linkProps };
}
