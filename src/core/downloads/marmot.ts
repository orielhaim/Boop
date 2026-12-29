import type { MarmotMedia } from "@/core/marmot/native";
import type { DownloadTransport } from "./transport";
import type { MarmotDownload } from "./types";

export function marmotDownloads(
  marmot: MarmotMedia,
): DownloadTransport<MarmotDownload> {
  return {
    async transfer({ target }, progress, signal) {
      const state = await marmot.downloadAttachment(
        ...target,
        (received, total, state) => progress({ received, total, state }),
        signal,
      );
      if (state === "ready" && !signal.aborted) {
        const local = await marmot
          .retainedAttachment(...target)
          .catch(() => null);
        if (local !== null)
          progress({
            state,
            received: local.bytes,
            total: local.bytes,
            asset: local,
          });
      }
      return state;
    },
    status: ({ target }) => marmot.attachmentTransferState(...target),
    async control({ target }, action) {
      // MarmotKit cancellation retains the resumable ciphertext checkpoint.
      // Pause keeps the job eligible for Resume. Remove also deletes local media.
      const changed = await marmot.controlAttachment(
        ...target,
        action === "remove" ? "remove" : "cancel",
      );
      if (
        !changed &&
        action === "remove" &&
        (await marmot.attachmentTransferState(...target)) === "ready"
      )
        throw new Error("DownloadRemoveFailed");
    },
    async open({ target }, consume) {
      const file = await marmot.openAttachment(...target);
      if (!file) throw new Error("MediaUnavailable");
      try {
        await consume(file);
      } finally {
        await marmot.releaseAttachment(file.lease);
      }
    },
  };
}
