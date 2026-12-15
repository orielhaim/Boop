import { mock } from "bun:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";

// An isolated Expo filesystem with two real account-shaped namespaces.
const files = new Set<string>();
let cacheLists = 0;
let cacheStats = 0;
class Entry {
  path: string;
  constructor(...parts: (string | Entry)[]) {
    this.path = parts
      .map((part) => (typeof part === "string" ? part : part.path))
      .join("/");
  }
  get name() {
    return this.path.split("/").at(-1);
  }
  get exists() {
    return files.has(this.path);
  }
  get size() {
    cacheStats++;
    return 64;
  }
  get modificationTime() {
    return Date.now();
  }
  info() {
    return {
      exists: this.exists,
      size: this.size,
      modificationTime: this.modificationTime,
    };
  }
  moveSync(to: Entry) {
    this.delete();
    files.add(to.path);
  }
  delete() {
    files.delete(this.path);
  }
}
class Directory extends Entry {
  get exists() {
    return [...files].some((path) => path.startsWith(this.path + "/"));
  }
  list() {
    if (this.path.startsWith("files/avatar-cache/")) cacheLists++;
    const names = new Set<string>();
    for (const path of files) {
      if (path.startsWith(this.path + "/"))
        names.add(path.slice(this.path.length + 1).split("/")[0]);
    }
    return [...names].map((name) =>
      files.has(this.path + "/" + name)
        ? new Entry(this, name)
        : new Directory(this, name),
    );
  }
  delete() {
    for (const path of files)
      if (path.startsWith(this.path + "/")) files.delete(path);
  }
}
mock.module("expo-file-system", () => ({
  Directory,
  File: Entry,
  Paths: { document: "files", cache: "cache" },
}));
mock.module("expo-crypto", () => ({ randomUUID }));
mock.module("expo", () => ({ requireOptionalNativeModule: () => null }));

const { profileFiles, accountImageDirectories, sweepFiles } =
  await import("../../src/core/media/files");
const { createBlossomDownloads } =
  await import("../../src/core/downloads/blossom-transfer");
const a = "a".repeat(64);
const b = "b".repeat(64);
const hash = "c".repeat(64);
const saved = randomUUID() + ".jpg";
const other = [
  `files/avatar-local/${b}/${saved}`,
  `files/avatar-cache/${b}/${hash}.jpg`,
  `files/blossom-downloads/${b}/${hash}.bin`,
  `files/blossom-downloads/${b}/${hash}.bin.download`,
  `cache/link-previews/${b}/${saved}`,
];
for (const file of other) files.add(file);
files.add(`files/avatar-local/${a}/${saved}`);
files.add(`files/avatar-local/${a}/old.jpg`);
files.add(`files/blossom-downloads/${a}/${hash}.bin.download`);
files.add(`cache/link-previews/${a}/orphan.jpg`);
files.add(`cache/link-previews/${a}/${saved}`);
profileFiles(a).disk.sweepLocal(new Set([saved]));
sweepFiles(profileFiles(a).previews, new Set([saved]));
await createBlossomDownloads(
  a,
  () => [],
  async () => [],
).recover?.([]);
assert.deepEqual(
  [...files].sort(),
  [
    ...other,
    `files/avatar-local/${a}/${saved}`,
    `cache/link-previews/${a}/${saved}`,
  ].sort(),
);
for (const directory of Object.values(accountImageDirectories(a))) {
  if (directory.exists) directory.delete();
}
assert.deepEqual([...files].sort(), other.sort());
assert.throws(() => accountImageDirectories(".."));
assert.throws(() =>
  createBlossomDownloads(
    "../other",
    () => [],
    async () => [],
  ),
);

// A newly downloaded avatar should not cause another directory walk or
// 512 synchronous native metadata queries on the JS thread.
const current = profileFiles(a);
const path = `files/avatar-cache/${a}/`;
const nameOf = (n: number) => n.toString(16).padStart(64, "0") + ".jpg";
for (let i = 0; i < 512; i++) files.add(path + nameOf(i));
files.add(path + "unfinished.tmp");
current.disk.sweepLocal(new Set());
current.disk.pruneCache();
assert(!files.has(path + "unfinished.tmp"));
const initialLists = cacheLists;
const initialStats = cacheStats;
for (let i = 512; i < 524; i++) {
  const staged = randomUUID() + ".jpg";
  files.add(path + staged);
  current.disk.commitCached(staged, nameOf(i));
  current.disk.pruneCache();
}
assert.equal([...files].filter((file) => file.startsWith(path)).length, 512);
assert(files.has(path + nameOf(523)));
assert.equal(cacheLists - initialLists, 0);
assert.equal(cacheStats - initialStats, 12);
current.disk.clearCache();
assert.deepEqual([...files].sort(), other.sort());
