import {
  requiresFileWarning,
  type AttachmentVerification,
} from "../marmot/attachment-verification";
import type { DownloadManager } from "@/core/downloads/manager";
import {
  mayPreview,
  unavailable,
  type Assessments,
  type FileReader,
} from "@/core/plugins/assessments";
import type { Assessment, FileSubject } from "@/core/plugins/contracts";

export type FileReview = {
  status: "off" | "checking" | "checked";
  preview: boolean;
  local: boolean;
  reports: readonly Assessment[];
};
const off: FileReview = {
  status: "off",
  local: false,
  preview: true,
  reports: [],
};
const checking: FileReview = {
  status: "checking",
  local: false,
  preview: false,
  reports: [],
};

type Downloads = Pick<
  DownloadManager,
  "subscribe" | "get" | "open" | "holdForPlayback"
>;
type LocalCopy = { revision: unknown; read: FileReader };
export type PreviewGate = (
  file: Required<FileSubject> & { verification?: AttachmentVerification },
  signal: AbortSignal,
) => Promise<boolean>;

// A registration lives only while the file is being offered to the user.
// A remote offer can be checked without creating a job. Once a verified copy
// appears the same registration switches to a short, revocable local read.
export function createFileRegistry(checks: Assessments, downloads: Downloads) {
  function register(
    { name, type }: FileSubject,
    local: () => LocalCopy | undefined,
    watch?: Downloads["subscribe"],
  ) {
    const listeners = new Set<() => void>();
    let result = checks.hasFiles() ? checking : off;
    let task: AbortController | undefined;
    let unwatch: (() => void) | undefined;
    let stop: (() => void) | undefined;
    let version: unknown;
    let policy = -1;

    function publish(value: FileReview) {
      if (result === value) return;
      result = value;
      for (const listener of listeners) listener();
    }
    function refresh() {
      const next = checks.version("files");
      if (next !== policy) {
        if (!checks.hasFiles()) {
          policy = next;
          version = undefined;
          task?.abort();
          unwatch?.();
          unwatch = undefined;
          return publish(off);
        }
        unwatch ??= watch?.(refresh);
      }
      if (!checks.hasFiles()) return;
      const copy = local();
      if (policy === next && version === copy?.revision) return;
      version = copy?.revision;
      policy = next;
      task?.abort();
      publish(checking);
      if (!checks.allowed()) return;
      const controller = (task = new AbortController());
      const checked = (reports: readonly Assessment[]) => {
        if (
          controller.signal.aborted ||
          policy !== checks.version("files") ||
          !checks.allowed()
        )
          return;
        if (local()?.revision !== version) return refresh();
        publish({
          status: "checked",
          local: !!copy,
          preview: !!copy && mayPreview(reports),
          reports,
        });
      };
      void checks
        .file({ name, type }, controller.signal, copy?.read)
        .then(checked, () => checked([unavailable]));
    }
    return {
      snapshot: () =>
        policy === checks.version("files")
          ? result
          : checks.hasFiles()
            ? checking
            : off,
      subscribe(listener: () => void) {
        listeners.add(listener);
        if (listeners.size === 1) {
          stop = checks.subscribe(refresh);
          refresh();
        }
        return () => {
          listeners.delete(listener);
          if (listeners.size) return;
          stop?.();
          unwatch?.();
          unwatch = undefined;
          task?.abort();
          policy = -1;
          version = undefined;
          result = checking;
        };
      },
    };
  }

  return {
    // The producer supplies the normal download source. Identity, payload,
    // author and transport details are never forwarded to file assessors.
    offer,
    // Media owners retain their own admission checks and lease lifetime.
    present(subject: Pick<FileSubject, "name" | "type">, read?: FileReader) {
      return register(subject, () =>
        read ? { revision: read, read } : undefined,
      );
    },
    allowed: checks.allowed,
    async mayPreview(
      file: Parameters<PreviewGate>[0],
      signal: AbortSignal,
      confirm?: (reports: readonly Assessment[]) => Promise<boolean>,
    ) {
      if (!confirm && requiresFileWarning(file)) return false;
      const { name, type, path } = file;
      const policy = checks.version("files");
      const current = () =>
        !signal.aborted &&
        checks.allowed() &&
        policy === checks.version("files");
      if (!current()) return false;
      if (!checks.hasFiles()) return true;
      const reports = await checks.file({ name, type, path }, signal);
      if (!current()) return false;
      if (mayPreview(reports)) return true;
      return !!confirm && (await confirm(reports)) && current();
    },
    inactive: () => (checks.hasFiles() ? checking : off),
    subscribe: checks.subscribe,
  };

  function offer(id: string, source: Pick<FileSubject, "name" | "type">) {
    return register(
      source,
      () => {
        const job = downloads.get(id);
        if (job?.state !== "completed" || job.intent) return;
        return {
          revision: job,
          async read(consume) {
            if (downloads.get(id) !== job) return;
            const done = Promise.withResolvers<void>();
            let revoked = false;
            const release = downloads.holdForPlayback(job, () => {
              revoked = true;
              return done.promise;
            });
            if (!release) return;
            try {
              await downloads.open(id, async (file) => {
                if (!revoked && downloads.get(id) === job) await consume(file);
              });
              if (revoked || downloads.get(id) !== job)
                throw new Error("FileRevoked");
            } finally {
              release();
              done.resolve();
            }
          },
        };
      },
      downloads.subscribe,
    );
  }
}
export type FileRegistration = ReturnType<
  ReturnType<typeof createFileRegistry>["offer"]
>;
