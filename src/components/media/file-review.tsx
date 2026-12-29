import { useIsFocused } from "expo-router";
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { useTranslation } from "react-i18next";
import { Pressable } from "react-native";
import { StyleSheet } from "react-native-unistyles";
import {
  assessmentSummary,
  displayUntrusted,
} from "@/components/plugins/assessment-text";
import { AssessmentDetails } from "@/components/plugins/assessment-details";
import { useDialog } from "@/components/ui/dialog";
import { Icon, Ink } from "@/components/ui/kit";
import { sourceId, type DownloadSource } from "@/core/downloads/types";
import {
  verifiedAsset,
  type AttachmentPresentation,
  type AttachmentTarget,
} from "@/core/marmot/attachment-presentation";
import { requiresFileWarning } from "@/core/marmot/attachment-verification";
import { openLocalAttachment } from "@/core/media/open-local-attachment";
import type { FileRegistration, PreviewGate } from "@/core/media/file-registry";
import type { FileReader } from "@/core/plugins/assessments";
import type { FileSubject, Assessment } from "@/core/plugins/contracts";
import { useLocal } from "@/services/local-context";
import { useTheme } from "@/theme";

type FileMetadata = Pick<FileSubject, "name" | "type">;

function useFilePrompt() {
  const dialog = useDialog();
  const { t } = useTranslation("settings");
  const { t: common } = useTranslation("common");
  return useCallback(
    async (name: string, reports: readonly Assessment[], canOpen: boolean) => {
      const choice = await dialog.show({
        title: name ? displayUntrusted(name) : t("fileCheck"),
        subject: { icon: "file" },
        message: <AssessmentDetails summary={assessmentSummary(reports, t)} />,
        actions: [
          {
            label: common(canOpen ? "cancel" : "done"),
            tone: canOpen ? "cancel" : "neutral",
          },
          ...(canOpen
            ? [{ label: t("fileOpenAnyway"), tone: "danger" as const }]
            : []),
        ],
      });
      return canOpen && choice === 1;
    },
    [common, dialog, t],
  );
}

export function useFileApproval(): PreviewGate {
  const { files } = useLocal();
  const prompt = useFilePrompt();
  const dialog = useDialog();
  const { t } = useTranslation("settings");
  return useCallback(
    async (file, signal) => {
      const permitted = await files.mayPreview(file, signal, (reports) =>
        prompt(file.name, reports, true),
      );
      if (!permitted || signal.aborted) return false;
      if (!file.verification || !requiresFileWarning(file)) return true;
      const check = file.verification;
      const choice = await dialog.show({
        title: t("fileVerifiedWarningTitle"),
        message: [
          t("fileVerifiedWarning", { name: displayUntrusted(file.name) }),
          t("fileVerifiedTypes", {
            declared: displayUntrusted(check.declaredMediaType || "—"),
            verified: check.kind,
          }),
          check.openClass === "runs_code" ? t("fileRunsCode") : undefined,
        ]
          .filter(Boolean)
          .join("\n\n"),
        subject: { icon: "warning" },
        actions: [
          { label: t("fileCancelOpen"), tone: "cancel" },
          { label: t("fileOpenAnyway"), tone: "danger" },
        ],
      });
      return choice === 1 && !signal.aborted && files.allowed();
    },
    [dialog, files, prompt, t],
  );
}

/** A deliberate open owns a fresh verified lease. A passive tile check may
 * still be pending or have stopped when the list's visibility changed. */
export function useOpenDocument(presentation: AttachmentPresentation) {
  const approve = useFileApproval();
  const focused = useIsFocused();
  const pending = useRef<AbortController>(undefined);
  useEffect(() => () => pending.current?.abort(), [focused, presentation]);
  return useCallback(
    async (target: AttachmentTarget) => {
      if (!focused || pending.current || !presentation.authorize(target))
        return;
      const controller = new AbortController();
      pending.current = controller;
      try {
        await presentation.useLocalFile(target, async (lease, revoked) => {
          const signal = AbortSignal.any([controller.signal, revoked]);
          if (
            !(await approve(lease, signal)) ||
            signal.aborted ||
            !presentation.authorize(target)
          )
            return;
          await openLocalAttachment(lease, false, signal);
        });
      } finally {
        if (pending.current === controller) pending.current = undefined;
      }
    },
    [approve, focused, presentation],
  );
}

function useReview(name: string, registration: FileRegistration | undefined) {
  const { files } = useLocal();
  const prompt = useFilePrompt();
  const state = useSyncExternalStore(
    registration?.subscribe ?? files.subscribe,
    registration?.snapshot ?? files.inactive,
  );
  // A manual reveal is scoped to this exact verified lease and policy. It
  // cannot carry over to a recycled cell, a replacement file or a new check.
  const [revealed, setRevealed] = useState<typeof state>();
  const preview = state.preview || state === revealed;
  const reveal = useCallback(() => {
    if (state.local && registration?.snapshot() === state && files.allowed())
      setRevealed(state);
  }, [files, registration, state]);
  const warning =
    state.status === "checked" &&
    !state.preview &&
    (state.local ||
      state.reports.some(
        (report) => report.level === "high" || report.level === "caution",
      ));
  const review = useCallback(
    (open?: () => void) => {
      if (
        !registration ||
        !files.allowed() ||
        registration.snapshot() !== state
      )
        return;
      if (state.preview && open) return open();
      if (state.status !== "checked") return;
      void prompt(name, state.reports, !!open).then((approved) => {
        if (approved && files.allowed() && registration.snapshot() === state)
          open?.();
      });
    },
    [files, name, prompt, registration, state],
  );
  return useMemo(
    () => ({ state, warning, review, preview, reveal }),
    [state, warning, review, preview, reveal],
  );
}

export function useOfferedFile(source: DownloadSource, active = true) {
  const { files } = useLocal();
  const focused = useIsFocused();
  const id = sourceId(source);
  const name = source.declaredName ?? source.name;
  const type = source.inferredType ? "" : source.type;
  const observation = useMemo(
    () => (active && focused ? files.offer(id, { name, type }) : undefined),
    [active, files, focused, id, name, type],
  );
  return useReview(name, observation);
}

export function useLeasedFile(
  { name, type }: FileMetadata,
  active: boolean,
  read?: FileReader,
) {
  const { files } = useLocal();
  const focused = useIsFocused();
  const observation = useMemo(
    () => (active && focused ? files.present({ name, type }, read) : undefined),
    [active, files, focused, name, read, type],
  );
  return useReview(name, observation);
}

export function useAttachmentFile(
  presentation: AttachmentPresentation,
  target: AttachmentTarget | undefined,
  metadata: FileMetadata,
  state: ReturnType<AttachmentPresentation["state"]>,
  visible: boolean,
) {
  const [group, message, event, index] = target ?? [];
  const read = useMemo<FileReader | undefined>(() => {
    if (
      group === undefined ||
      message === undefined ||
      event === undefined ||
      index === undefined
    )
      return;
    const tuple: AttachmentTarget = [group, message, event, index];
    if (state.kind === "local")
      return async (consume) => {
        if (presentation.authorize(tuple)) await consume(state.lease);
      };
    if (state.kind === "cached" && !metadata.type.startsWith("image/"))
      return (consume) => presentation.useLocalFile(tuple, consume);
  }, [event, group, index, message, metadata.type, presentation, state]);
  const settled =
    state.kind !== "checking" &&
    state.kind !== "preparing" &&
    (state.kind !== "cached" || !!read);
  const verified = verifiedAsset(state);
  return useLeasedFile(
    verified ?? metadata,
    visible && !!target && settled,
    read,
  );
}

export type Review = ReturnType<typeof useReview>;

export function FileNotice({
  review,
  open,
  compact = false,
}: {
  review: Review;
  open?: () => void;
  compact?: boolean;
}) {
  const { t } = useTranslation("settings");
  const { colors } = useTheme();
  const { warning, state } = review;
  if (state.status === "off") return null;
  const pending = state.status === "checking";
  const label = t(
    pending
      ? "fileChecking"
      : warning
        ? open
          ? "filePreviewHidden"
          : "fileReview"
        : "fileCheck",
  );
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={label}
      accessibilityState={{ busy: pending, disabled: pending }}
      disabled={pending}
      onPress={(event) => {
        event.stopPropagation();
        review.review(open);
      }}
      hitSlop={6}
      style={[styles.notice, (!compact || warning) && styles.pill]}
    >
      <Icon
        name={warning ? "warning" : "file"}
        size={compact ? 19 : 16}
        color={warning ? colors.danger : colors.muted}
      />
      {!compact && (
        <Ink kind="caption" style={styles.label}>
          {label}
        </Ink>
      )}
    </Pressable>
  );
}

const styles = StyleSheet.create(({ space, colors, radius }) => ({
  notice: {
    flexDirection: "row",
    gap: space.xs,
    alignItems: "center",
    alignSelf: "center",
    minHeight: 32,
    paddingHorizontal: space.xs,
  },
  pill: {
    backgroundColor: colors.raised,
    borderRadius: radius.control,
    paddingHorizontal: space.sm,
  },
  label: { flexShrink: 1 },
}));
