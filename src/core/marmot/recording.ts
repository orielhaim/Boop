import { localAttachmentUpload } from "./media-send";
import type { MarmotUpload } from "./native";

type Take = {
  audio?: string;
  video?: string;
  videoNote?: boolean;
  duration?: number;
  waveform?: number[];
};

export function voiceClipName(uuid: string) {
  return `boop-voice-${uuid}`;
}

function recordingFile(take: Take): MarmotUpload {
  // Chat Kit remuxes resumed clips to M4A, but writes trimmed takes as PCM WAV.
  const trimmed = take.audio?.endsWith(".wav");
  const file = take.audio
    ? localAttachmentUpload(
        take.audio,
        trimmed ? "voice.wav" : "voice.m4a",
        trimmed ? "audio/wav" : "audio/mp4",
        "file",
      )
    : localAttachmentUpload(
        take.video ?? "",
        take.videoNote ? "video-note.mp4" : "video.mp4",
        "video/mp4",
        "video",
      );
  if (take.audio) file.presentation = "voice";
  else if (take.videoNote) file.presentation = "round";
  if (take.duration && take.duration > 0 && Number.isFinite(take.duration))
    file.duration = String(take.duration);
  const waveform = take.waveform;
  if (waveform?.length) {
    const count = Math.min(waveform.length, 48);
    file.waveform = Array.from({ length: count }, (_, index) => {
      const level =
        waveform[Math.floor((index * waveform.length) / count)] ?? 0;
      return Number.isFinite(level)
        ? Math.round(Math.max(0, Math.min(1, level)) * 31)
        : 0;
    }).join(",");
  }
  return file;
}

const audioClip =
  /^Audio\/(?:boop-voice-[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}\.m4a|voice-\d+-\d+\.m4a|voice-trimmed-\d+-\d+\.wav)$/u;
const videoClip = /^VisionCamera_\d+\.mp4$/u;

// Chat Kit discards cancelled takes, but transfers ownership of sent ones.
// Keep their plaintext alive only while the encrypted queue is staging it.
export async function submitRecording(
  take: Take,
  cacheUri: string,
  stage: (file: MarmotUpload) => Promise<void>,
  discard: (path: string) => void,
) {
  const file = recordingFile(take);
  try {
    await stage(file);
  } finally {
    const root = decodeURIComponent(
      cacheUri.replace(/^file:\/\//u, ""),
    ).replace(/\/?$/u, "/");
    if (root.startsWith("/") && root !== "/" && file.path.startsWith(root)) {
      const relative = file.path.slice(root.length);
      if (
        (file.presentation === "voice" && audioClip.test(relative)) ||
        (file.presentation === "round" && videoClip.test(relative))
      )
        discard(file.path);
    }
  }
}
