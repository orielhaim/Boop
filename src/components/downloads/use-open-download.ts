import { useTranslation } from "react-i18next";
import { useAudioActions } from "@/components/audio/actions";
import { useFileApproval, type Review } from "@/components/media/file-review";
import { useDialog } from "@/components/ui/dialog";
import { audioFile } from "@/core/audio/types";
import { sourceId, type DownloadSource } from "@/core/downloads/types";
import { openLocalAttachment } from "@/core/media/open-local-attachment";
import { openDownloadedVideo } from "@/core/video/open";
import { videoFile } from "@/core/video/types";
import { useLocal } from "@/services/local-context";

export function useOpenDownload(source: DownloadSource, review: Review) {
  const { downloads, lock, isCurrent } = useLocal();
  const approve = useFileApproval();
  const audio = useAudioActions();
  const dialog = useDialog();
  const { t } = useTranslation("downloads");

  async function open() {
    const id = sourceId(source);
    if (audioFile(source.name, source.type)) {
      await audio.open({
        kind: "attachment",
        source,
        title: source.name,
        voice: source.kind === "marmot" && !!source.voice,
      });
    } else if (videoFile(source.name, source.type)) {
      if (!(await openDownloadedVideo(id, { allowProgressive: true })))
        throw new Error("OpenFailed");
    } else {
      const foreground = lock.foregroundGuard();
      await downloads.open(id, async (file) => {
        if (source.kind === "marmot") {
          if (
            !file.verification ||
            !(await approve(file, new AbortController().signal))
          )
            return;
          if (
            !foreground() ||
            !isCurrent() ||
            downloads.get(id)?.state !== "completed" ||
            downloads.get(id)?.intent
          )
            return;
        }
        await openLocalAttachment(file, source.kind === "provider");
      });
    }
  }
  return () =>
    review.review(() => {
      void open().catch(() => {
        void downloads.reconcile();
        void dialog.show({ title: t("openFailed"), tone: "error" });
      });
    });
}
