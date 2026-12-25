import type {
  Assessment,
  AssessmentProvider,
  FileSubject,
  LinkSubject,
} from "./contracts";
import type { PluginRuntime, RegisteredPlugin } from "./runtime";

export const unavailable: Assessment = {
  level: "unknown",
  reasons: ["assessmentUnavailable"],
};
export const mayPreview = (reports: readonly Assessment[]) =>
  reports.every((report) => report.level === "low");
export type FileReader = (
  consume: (file: { path: string }) => Promise<void>,
) => Promise<void>;

type Registration<T> = {
  runtime: PluginRuntime;
  provider: AssessmentProvider<T>;
};
type Session = {
  subscribe(notify: () => void): () => void;
  version(kind: "files" | "links"): number;
  allowed(): boolean;
};

export function createAssessments(
  entries: readonly RegisteredPlugin[],
  session: Session,
) {
  const links = entries.flatMap(({ runtime, capabilities: { links } }) =>
    links ? [{ runtime, provider: links }] : [],
  );
  const files = entries.flatMap(({ runtime, capabilities: { files } }) =>
    files ? [{ runtime, provider: files }] : [],
  );
  function requested<T>({ runtime, provider }: Registration<T>) {
    return runtime.enabled(provider.setting);
  }

  async function inspect<T>(
    kind: "files" | "links",
    providers: Registration<T>[],
    input: T,
    signal: AbortSignal,
    timeout = 10_000,
  ) {
    const selected = providers.filter(requested);
    if (!selected.length) return [];
    const revision = session.version(kind);
    const current = () =>
      !signal.aborted &&
      session.allowed() &&
      session.version(kind) === revision;
    if (!current()) return [unavailable];
    const results = await Promise.all(
      selected.map(async ({ runtime, provider }) => {
        try {
          return await runtime.run(
            signal,
            async (lifetime) => {
              if (!current() || !runtime.enabled(provider.setting))
                return unavailable;
              return provider.assess(input, lifetime);
            },
            timeout,
          );
        } catch {
          return unavailable;
        }
      }),
    );
    return current() ? results : [unavailable];
  }

  // Keep reads serialized and scoped to their callers' live leases. Do not
  // retain names, URLs, paths or predictions in a persistent or global cache.
  let tail = Promise.resolve();
  return {
    ...session,
    hasFiles: () => files.some(requested),
    hasLinks: () => links.some(requested),
    link: (input: LinkSubject, signal: AbortSignal) =>
      inspect("links", links, input, signal, 1_500),
    file(input: FileSubject, signal: AbortSignal, read?: FileReader) {
      if (!files.some(requested)) return Promise.resolve([]);
      const revision = session.version("files");
      const current = () =>
        revision === session.version("files") &&
        !signal.aborted &&
        session.allowed();
      const result = tail.then(async () => {
        if (!current()) return [unavailable];
        if (!read) return inspect("files", files, input, signal);
        let reports: Assessment[] = [unavailable];
        try {
          await read(async ({ path }) => {
            if (current())
              reports = await inspect(
                "files",
                files,
                { name: input.name, type: input.type, path },
                signal,
              );
          });
        } catch {
          return [unavailable];
        }
        return current() ? reports : [unavailable];
      });
      tail = result.then(
        () => undefined,
        () => undefined,
      );
      return result;
    },
  };
}
export type Assessments = ReturnType<typeof createAssessments>;
