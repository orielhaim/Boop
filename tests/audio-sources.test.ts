import { expect, mock, test } from "bun:test";
import type { SavedPlayback, Track } from "../src/core/audio/types";

const entries = new Map<string, { size: number; name: string; type: string }>();
class Entry {
  path: string;
  constructor(...parts: (string | Entry | { uri: string })[]) {
    const value = (part: string | Entry | { uri: string }) =>
      typeof part === "string" ? part : "path" in part ? part.path : part.uri;
    const [base, ...rest] = parts.map(value);
    this.path = rest.length
      ? `${base!.replace(/\/+$/u, "")}/${rest.join("/")}`
      : base!;
  }
  get name() {
    return this.path.split("/").at(-1);
  }
  get uri() {
    return this.path;
  }
  get exists() {
    return entries.has(this.path);
  }
  get size() {
    return entries.get(this.path)?.size ?? 0;
  }
  get type() {
    return entries.get(this.path)?.type ?? "";
  }
  delete() {
    entries.delete(this.path);
  }
  async copy(destination: Entry) {
    entries.set(destination.path, {
      size: this.size,
      name: this.name ?? "",
      type: this.type,
    });
  }
}
class File extends Entry {}
class Directory extends Entry {
  create() {}
  get exists() {
    return [...entries.keys()].some((path) => path.startsWith(`${this.path}/`));
  }
  list() {
    const prefix = `${this.path}/`;
    const names = new Set<string>();
    for (const path of entries.keys()) {
      if (path.startsWith(prefix))
        names.add(path.slice(prefix.length).split("/")[0]!);
    }
    return [...names].map((name) => new File(this, name));
  }
}
const documentDirectory = { uri: "file:///sandbox" };
let inspectMediaFileImpl: () => Promise<undefined> = async () => undefined;
mock.module("expo-file-system", () => ({
  Directory,
  File,
  Paths: {
    document: documentDirectory,
    cache: { uri: "file:///cache" },
    availableDiskSpace: 2 ** 31,
  },
}));
mock.module("expo-crypto", () => ({
  randomUUID: () => "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
}));
mock.module("expo-document-picker", () => ({
  getDocumentAsync: async () => ({ canceled: true }),
}));
mock.module("@/core/marmot/native", () => ({
  marmot: {
    audioMetadata: async () => undefined,
    inspectMediaFile: () => inspectMediaFileImpl(),
  },
}));
mock.module("@/core/media/open-local-attachment", () => ({
  openLocalAttachment: async () => {},
  localMediaUri: (path: string) => path,
}));

const { createMediaSources } = await import("../src/core/media/sources");
const { createAudioSources } = await import("../src/core/audio/sources");
const { initialPlayback } = await import("../src/core/audio/types");

const uuid = (letter: string) =>
  `${letter.repeat(8)}-${letter.repeat(4)}-4${letter.repeat(3)}-8${letter.repeat(3)}-${letter.repeat(12)}.mp3`;
const track = (file: string): Track => ({
  kind: "device",
  file,
  title: file,
  type: "audio/mpeg",
  voice: false,
});
const savedWith = (tracks: Track[]): SavedPlayback => ({
  ...initialPlayback,
  history: tracks,
});
function fixture() {
  entries.clear();
  const manager = createMediaSources<Track>({
    scope: "account-a",
    downloads: {} as never,
    openConversation: async () => {
      throw new Error("unexpected conversation");
    },
    marmotMedia: {
      retainedAttachmentBytes: async () => null,
      openAttachment: async () => null,
      releaseAttachment: async () => {},
    },
    ready: () => true,
    allowed: () => true,
    canDownload: () => true,
    blocked: () => false,
    subscribePrivacy: () => () => {},
  });
  const audio = createAudioSources(
    manager,
    () => true,
    () => true,
  );
  return { audio, manager };
}
const put = (scope: string, name: string) => {
  entries.set(`file:///sandbox/audio/${scope}/${name}`, {
    size: 8,
    name,
    type: "audio/mpeg",
  });
};

test("restored history protects device files and one trusted scan prunes only owned names in this scope", () => {
  const { audio } = fixture();
  const retained = uuid("b");
  const stale = uuid("c");
  const malformed = "aaaaaaaa--aaaa-4aaa-8aaa-aaaaaaaaaaaa.mp3";
  put("account-a", retained);
  put("account-a", stale);
  put("account-a", malformed);
  put("account-b", uuid("d"));

  audio.reconcileDeviceFiles(savedWith([track(retained)]));

  expect(entries.has(`file:///sandbox/audio/account-a/${retained}`)).toBe(true);
  expect(entries.has(`file:///sandbox/audio/account-a/${stale}`)).toBe(false);
  expect(entries.has(`file:///sandbox/audio/account-a/${malformed}`)).toBe(
    true,
  );
  expect(entries.has(`file:///sandbox/audio/account-b/${uuid("d")}`)).toBe(
    true,
  );
});

test("queue loss defers cleanup until an active device lease releases", async () => {
  const { audio } = fixture();
  const name = uuid("e");
  put("account-a", name);
  audio.reconcileDeviceFiles(savedWith([track(name)]));
  const signal = new AbortController();
  const handle = await audio.acquire(track(name), {
    signal: signal.signal,
    download: false,
    invalidate: () => {},
  });

  audio.reconcileDeviceFiles(initialPlayback);
  expect(entries.has(`file:///sandbox/audio/account-a/${name}`)).toBe(true);
  await handle.release();
  expect(entries.has(`file:///sandbox/audio/account-a/${name}`)).toBe(false);
});

test("queue loss removes a formerly restored file once its last durable reference disappears", () => {
  const { audio } = fixture();
  const name = uuid("f");
  put("account-a", name);
  audio.reconcileDeviceFiles(savedWith([track(name)]));
  audio.reconcileDeviceFiles(initialPlayback);
  expect(entries.has(`file:///sandbox/audio/account-a/${name}`)).toBe(false);
});

test("a declined import checks only the private copy and never invokes the audio decoder", async () => {
  const { audio } = fixture();
  const source = "content://provider/declined.mp3";
  entries.set(source, { size: 8, name: "declined.mp3", type: "audio/mpeg" });
  let inspected = false;
  inspectMediaFileImpl = async () => {
    inspected = true;
    return undefined;
  };
  let checked = "";
  try {
    const track = await audio.importContent(source, async (file) => {
      checked = file.path;
      expect(file.name).toBe("declined.mp3");
      expect(checked).toStartWith("/sandbox/audio/account-a/");
      return false;
    });
    expect(track).toBeUndefined();
    expect(inspected).toBe(false);
    expect(checked).not.toBe("");
    expect(entries.has("file://" + checked)).toBe(false);
    expect(entries.has(source)).toBe(true);
  } finally {
    inspectMediaFileImpl = async () => undefined;
  }
});

test("a newly copied import survives unrelated queue saves until it is durably queued", async () => {
  const { audio } = fixture();
  audio.reconcileDeviceFiles(initialPlayback);
  const source = "content://provider/imported.mp3";
  entries.set(source, { size: 8, name: "imported.mp3", type: "audio/mpeg" });
  const imported = await audio.importContent(source, async () => true);
  if (!imported || imported.kind !== "device")
    throw new Error("Expected a device track");
  const path = `file:///sandbox/audio/account-a/${imported.file}`;
  expect(entries.has(path)).toBe(true);

  audio.reconcileDeviceFiles(initialPlayback);
  expect(entries.has(path)).toBe(true);
  audio.reconcileDeviceFiles(savedWith([imported]));
  audio.reconcileDeviceFiles(initialPlayback);
  expect(entries.has(path)).toBe(false);
});

test("a queue save during imported-file metadata inspection cannot delete the in-flight copy", async () => {
  const { audio } = fixture();
  audio.reconcileDeviceFiles(initialPlayback);
  let finishInspection!: (value: undefined) => void;
  let inspectionStarted = false;
  inspectMediaFileImpl = () =>
    new Promise((resolve) => {
      inspectionStarted = true;
      finishInspection = resolve;
    });
  const source = "content://provider/pending.mp3";
  entries.set(source, { size: 8, name: "pending.mp3", type: "audio/mpeg" });
  const importedPromise = audio.importContent(source, async () => true);
  for (let index = 0; index < 5 && !inspectionStarted; index++)
    await Promise.resolve();
  expect(inspectionStarted).toBe(true);
  const path =
    "file:///sandbox/audio/account-a/aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa.mp3";
  audio.reconcileDeviceFiles(initialPlayback);
  expect(entries.has(path)).toBe(true);

  finishInspection(undefined);
  const imported = await importedPromise;
  if (!imported) throw new Error("Expected a device track");
  audio.reconcileDeviceFiles(savedWith([imported]));
  audio.reconcileDeviceFiles(initialPlayback);
  expect(entries.has(path)).toBe(false);
  inspectMediaFileImpl = async () => undefined;
});
