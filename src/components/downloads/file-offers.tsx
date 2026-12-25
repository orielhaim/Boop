import { router } from "expo-router";
import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { useTranslation } from "react-i18next";
import { View } from "react-native";
import { StyleSheet } from "react-native-unistyles";
import { FileNotice, useOfferedFile } from "@/components/media/file-review";
import { displayUntrusted } from "@/components/plugins/assessment-text";
import { Action, IconButton, Ink } from "@/components/ui/kit";
import { ListRow } from "@/components/ui/list-group";
import { useDialog } from "@/components/ui/dialog";
import { sourceId, type DownloadSource } from "@/core/downloads/types";
import type { EmbedProps } from "@/core/plugins/contracts";
import { openDownloadedVideo } from "@/core/video/open";
import { formatBytes } from "@/i18n/format";
import { useLocal } from "@/services/local-context";
import { DownloadProgressRing } from "./progress-ring";
import { useOpenDownload } from "./use-open-download";

const filePage = 12;

// A provider supplies file descriptions only. Boop owns their registration,
// authorization, download, progress, playback and disclosure UI.
export function FileOffers({
  sources,
  eligible,
  authorize,
}: {
  sources: readonly DownloadSource[];
  eligible: boolean;
  authorize: EmbedProps["authorize"];
}) {
  const { downloads } = useLocal();
  const dialog = useDialog();
  const { t } = useTranslation("settings");
  const mounted = useRef<AbortController | null>(null);
  const [page, setPage] = useState<number | null>(null);
  const [selected, setSelected] = useState<ReadonlySet<string>>(
    () => new Set(),
  );
  useEffect(() => {
    const controller = new AbortController();
    mounted.current = controller;
    return () => controller.abort();
  }, [authorize, eligible, sources]);
  async function start(files: readonly DownloadSource[], play = false) {
    const signal = mounted.current?.signal;
    if (!eligible || !signal || signal.aborted) return;
    try {
      await authorize(signal, async () => {
        for (const file of files)
          if (!play || !downloads.get(sourceId(file))) downloads.enqueue(file);
      });
      if (signal.aborted) return;
      if (play) {
        if (
          !(await openDownloadedVideo(sourceId(files[0]), {
            allowProgressive: true,
          }))
        )
          throw new Error("OpenFailed");
      } else setSelected(new Set());
    } catch {
      if (!signal.aborted)
        void dialog.show({ title: t("pluginActionFailed"), tone: "error" });
    }
  }
  return (
    <>
      <Action
        size="sm"
        variant="ghost"
        onPress={() => setPage((value) => (value === null ? 0 : null))}
      >
        {page === null ? t("offerShowFiles") : t("offerHideFiles")}
      </Action>
      {page !== null &&
        sources.slice(page * filePage, (page + 1) * filePage).map((file) => (
          <OfferedFileRow
            key={sourceId(file)}
            source={file}
            eligible={eligible}
            selected={selected.has(sourceId(file))}
            onToggle={() =>
              setSelected((previous) => {
                const next = new Set(previous);
                if (next.has(sourceId(file))) next.delete(sourceId(file));
                else next.add(sourceId(file));
                return next;
              })
            }
            onDownload={() => void start([file])}
            onPlay={() => void start([file], true)}
          />
        ))}
      {page !== null && page > 0 && (
        <Action size="sm" variant="ghost" onPress={() => setPage(page - 1)}>
          {t("offerPreviousFiles")}
        </Action>
      )}
      {page !== null && (page + 1) * filePage < sources.length && (
        <Action size="sm" variant="ghost" onPress={() => setPage(page + 1)}>
          {t("offerMoreFiles")}
        </Action>
      )}
      {page !== null && selected.size > 0 && (
        <Action
          size="sm"
          disabled={!eligible}
          onPress={() =>
            void start(sources.filter((file) => selected.has(sourceId(file))))
          }
        >
          {t("offerDownloadSelected", { count: selected.size })}
        </Action>
      )}
    </>
  );
}

function OfferedFileRow({
  source,
  selected,
  eligible,
  onToggle,
  onDownload,
  onPlay,
}: {
  source: DownloadSource;
  selected: boolean;
  eligible: boolean;
  onToggle(): void;
  onDownload(): void;
  onPlay(): void;
}) {
  const { downloads } = useLocal();
  const { t, i18n } = useTranslation("downloads");
  const review = useOfferedFile(source, eligible);
  const open = useOpenDownload(source, review);
  const id = sourceId(source);
  const job = useSyncExternalStore(downloads.subscribe, () =>
    downloads.get(id),
  );
  const running =
    job &&
    (job.state === "active" ||
      job.state === "waiting" ||
      job.state === "queued");
  const fraction = job && source.total ? job.received / source.total : 0;
  const percent = Math.floor(Math.max(0, Math.min(1, fraction)) * 100);
  const percentLabel = running
    ? (percent / 100).toLocaleString(i18n.language, { style: "percent" })
    : "";
  const select = job?.state !== "completed" && !running;
  const stream =
    job?.state !== "completed" && !job?.intent && downloads.canStream(source);
  return (
    <ListRow
      title={displayUntrusted(source.name)}
      detail={
        source.total === null
          ? undefined
          : formatBytes(source.total, i18n.language)
      }
      selected={select ? selected : undefined}
      selectionRole="checkbox"
      onPress={select && eligible ? onToggle : undefined}
      showChevron={false}
      trailing={
        <View style={styles.fileActions}>
          {eligible && <FileNotice review={review} compact />}
          {stream && (
            <Action
              size="sm"
              variant="ghost"
              disabled={!eligible}
              onPress={() => review.review(onPlay)}
            >
              {t(
                !job
                  ? "playAndDownload"
                  : job.state === "paused"
                    ? "resumeAndPlay"
                    : job.state === "failed"
                      ? "retryAndPlay"
                      : "play",
              )}
            </Action>
          )}
          {running ? (
            <View
              accessible
              accessibilityRole="progressbar"
              accessibilityLabel={source.name}
              accessibilityValue={{ min: 0, max: 100, now: percent }}
            >
              <DownloadProgressRing
                size={46}
                fraction={fraction}
                indeterminate={!job.received}
                spinning={job.state === "active"}
              >
                <Ink
                  kind="badge"
                  adjustsFontSizeToFit
                  numberOfLines={1}
                  style={styles.percent}
                >
                  {percentLabel}
                </Ink>
              </DownloadProgressRing>
            </View>
          ) : !job || job.state === "cancelled" ? (
            <IconButton
              icon="download"
              iconSize={18}
              label={t("startDownload")}
              tone="plain"
              disabled={!eligible}
              onPress={onDownload}
            />
          ) : (
            <Action
              size="sm"
              variant="ghost"
              disabled={!eligible}
              onPress={() => {
                if (job.state === "completed") {
                  open();
                } else {
                  router.push("/downloads");
                }
              }}
            >
              {job.state === "completed"
                ? t("open")
                : job.state === "paused"
                  ? t("paused")
                  : t("failed")}
            </Action>
          )}
        </View>
      }
    />
  );
}

const styles = StyleSheet.create(({ space }) => ({
  fileActions: {
    flexDirection: "row",
    alignItems: "center",
    flexWrap: "wrap",
    gap: space.xs,
    maxWidth: "64%",
  },
  percent: { fontVariant: ["tabular-nums"] },
}));
