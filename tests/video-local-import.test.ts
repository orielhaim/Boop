import { expect, mock, test } from "bun:test";

type StoredFile = { bytes: Uint8Array; name: string; type: string };
const files = new Map<string, StoredFile>();
let uuid = 0;
let inspect: () => Promise<{
  dimensions: { width: number; height: number };
}> = async () => ({ dimensions: { width: 640, height: 360 } });
let current = true;
let opened: { source: unknown; dispose?: () => void }[] = [];
const bytes = new Uint8Array(256 * 1024).fill(7);

function pathOf(part: string | Entry | { uri: string }) {
  return typeof part === "string"
    ? part
    : "path" in part
      ? part.path
      : part.uri;
}
class Entry {
  readonly path: string;
  constructor(...parts: (string | Entry | { uri: string })[]) {
    const [base, ...rest] = parts.map(pathOf);
    this.path = rest.length
      ? `${base!.replace(/\/+$/u, "")}/${rest.join("/")}`
      : base!;
  }
  get uri() {
    return this.path;
  }
  get name() {
    return this.path.split("/").at(-1) ?? "";
  }
  get exists() {
    return files.has(this.path);
  }
  get size() {
    return files.get(this.path)?.bytes.length ?? 0;
  }
  get type() {
    return files.get(this.path)?.type ?? "";
  }
  delete() {
    files.delete(this.path);
  }
  async copy(destination: Entry) {
    const source = files.get(this.path);
    if (!source) throw new Error("Missing source");
    files.set(destination.path, {
      bytes: source.bytes.slice(),
      name: destination.name,
      type: source.type,
    });
  }
  open() {
    const content = files.get(this.path)?.bytes;
    if (!content) throw new Error("Missing file");
    let offset = 0;
    return {
      set offset(value: number) {
        offset = value;
      },
      readBytes(size: number) {
        return Promise.resolve(content.slice(offset, offset + size));
      },
      close() {},
    };
  }
}
class File extends Entry {}
class Directory extends Entry {
  create() {}
  get exists() {
    return [...files.keys()].some((path) => path.startsWith(`${this.path}/`));
  }
  delete() {
    for (const path of files.keys())
      if (path.startsWith(`${this.path}/`)) files.delete(path);
  }
}

mock.module("expo-file-system", () => ({
  Directory,
  File,
  Paths: {
    cache: { uri: "file:///cache" },
    get availableDiskSpace() {
      return files.has("file:///cache/video-imports/stale.mp4") ? 0 : 2 ** 31;
    },
  },
}));
mock.module("expo-crypto", () => ({
  randomUUID: () =>
    `00000000-0000-4000-8000-${String(++uuid).padStart(12, "0")}`,
}));
mock.module("@/core/marmot/native", () => ({
  marmot: { inspectMediaFile: () => inspect() },
}));
mock.module("@/core/media/open-local-attachment", () => ({
  localMediaUri: (path: string) => path,
}));
mock.module("@/services/local", () => ({
  initializeLocal: async () => ({
    status: "ready",
    isCurrent: () => current,
    files: { mayPreview: async () => true },
    lock: { getState: () => ({ active: true, locked: false }) },
    video: {
      async open(source: unknown, options: { dispose?: () => void }) {
        opened.push({ source, dispose: options.dispose });
        if (throwOnOpen) throw new Error("Playback claim failed");
        options.dispose?.();
        return true;
      },
    },
  }),
}));
let throwOnOpen = false;

const { openLocalVideo } = await import("../src/core/video/open");
const { prepareVideoImportDirectory, videoImportDirectory } =
  await import("../src/core/video/import-cache");
const inputUri = "content://provider/movie.mp4";

function reset() {
  files.clear();
  files.set(inputUri, {
    bytes: bytes.slice(),
    name: "movie.mp4",
    type: "video/mp4",
  });
  uuid = 0;
  current = true;
  throwOnOpen = false;
  inspect = async () => ({ dimensions: { width: 640, height: 360 } });
  opened = [];
}

test("account construction gets the cache directory without deleting it; first import cleans stale copies once", async () => {
  reset();
  files.set("file:///cache/video-imports/stale.mp4", {
    bytes: bytes.slice(),
    name: "stale.mp4",
    type: "video/mp4",
  });
  const directory = videoImportDirectory();
  expect(files.has("file:///cache/video-imports/stale.mp4")).toBe(true);
  expect(await openLocalVideo(inputUri, "movie.mp4", "video/mp4")).toBe(true);
  expect(files.has("file:///cache/video-imports/stale.mp4")).toBe(false);

  files.set("file:///cache/video-imports/active.mp4", {
    bytes: bytes.slice(),
    name: "active.mp4",
    type: "video/mp4",
  });
  expect(prepareVideoImportDirectory()).toBe(directory);
  expect(files.has("file:///cache/video-imports/active.mp4")).toBe(true);
});

test("declining a video review removes its private copy before decoding or playback", async () => {
  reset();
  let inspected = false;
  inspect = async () => {
    inspected = true;
    return { dimensions: { width: 640, height: 360 } };
  };
  let checked = "";
  expect(
    await openLocalVideo(inputUri, "movie.mp4", "video/mp4", {
      review: async (file) => {
        checked = file.path;
        expect(file).toMatchObject({ name: "movie.mp4", type: "video/mp4" });
        return false;
      },
    }),
  ).toBeNull();
  expect(checked).toStartWith("/cache/video-imports/");
  expect(inspected).toBe(false);
  expect(opened).toHaveLength(0);
  expect(files.has(inputUri)).toBe(true);
  expect(files.has("file://" + checked)).toBe(false);
});

test("imports with the same resume hints keep device-local identity but use different private session paths", async () => {
  reset();
  expect(await openLocalVideo(inputUri, "movie.mp4", "video/mp4")).toBe(true);
  expect(await openLocalVideo(inputUri, "movie.mp4", "video/mp4")).toBe(true);
  const sources = opened.map(
    ({ source }) =>
      source as {
        kind: string;
        id: string;
        file: { path: string };
      },
  );
  expect(sources[0]?.kind).toBe("local");
  expect(sources[0]?.id).toBe(sources[1]?.id);
  expect(sources[0]?.id).not.toContain("provider");
  expect(sources[0]?.file.path).not.toBe(sources[1]?.file.path);

  const otherUri = "content://provider/renamed.mp4";
  files.set(otherUri, {
    bytes: bytes.slice(),
    name: "renamed.mp4",
    type: "video/mp4",
  });
  expect(await openLocalVideo(otherUri, "renamed.mp4", "video/mp4")).toBe(true);
  const other = opened.at(-1)?.source as { id: string };
  expect(other.id).not.toBe(sources[0]?.id);
});

test("retirement while media inspection is pending deletes the not-yet-transferred copy", async () => {
  reset();
  let finishInspection!: (value: {
    dimensions: { width: number; height: number };
  }) => void;
  let inspectionStarted = false;
  inspect = () =>
    new Promise((resolve) => {
      inspectionStarted = true;
      finishInspection = resolve;
    });
  const pending = openLocalVideo(inputUri, "movie.mp4", "video/mp4");
  for (let index = 0; index < 5 && !inspectionStarted; index++)
    await Promise.resolve();
  expect(inspectionStarted).toBe(true);
  current = false;
  finishInspection({ dimensions: { width: 640, height: 360 } });
  expect(await pending).toBe(false);
  expect(
    [...files.keys()].filter((path) =>
      path.startsWith("file:///cache/video-imports/"),
    ),
  ).toEqual([]);
});

test("leaving a pending file import cannot open a player over the next screen", async () => {
  reset();
  const controller = new AbortController();
  const started = Promise.withResolvers<void>();
  const inspection = Promise.withResolvers<{
    dimensions: { width: number; height: number };
  }>();
  inspect = () => {
    started.resolve();
    return inspection.promise;
  };
  const pending = openLocalVideo(inputUri, "movie.mp4", "video/mp4", {
    signal: controller.signal,
  });
  await started.promise;
  controller.abort();
  inspection.resolve({ dimensions: { width: 640, height: 360 } });
  expect(await pending).toBe(false);
  expect(opened).toHaveLength(0);
  expect(
    [...files.keys()].filter((path) =>
      path.startsWith("file:///cache/video-imports/"),
    ),
  ).toHaveLength(0);
});

test("a failed controller handoff retains cleanup ownership in the importer", async () => {
  reset();
  throwOnOpen = true;
  await expect(
    openLocalVideo(inputUri, "movie.mp4", "video/mp4"),
  ).rejects.toThrow("Playback claim failed");
  expect(
    [...files.keys()].filter((path) =>
      path.startsWith("file:///cache/video-imports/"),
    ),
  ).toEqual([]);
});
