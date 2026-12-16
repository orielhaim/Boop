import { expect, test } from "bun:test";
import { createGroupAvatarAccess } from "@/core/marmot/group-avatars";

const ready = (target: string) => ({
  target,
  reference: "asset-" + target,
  availability: "ready" as const,
  revision: "7",
});
const read = (reference: string) => ({
  reference,
  revision: "7",
  availability: "ready" as const,
  deferred: false,
  uri: "data:image/png;base64," + reference,
});
const settle = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

test("visible group avatars share native reads, skip scrolled rows and retain slot identity", async () => {
  const reads: string[][] = [];
  const watch = createGroupAvatarAccess(
    {
      async requestAvatarAssets() {
        throw Error("unnecessary request");
      },
      async readAvatarAssets(references) {
        reads.push(references);
        return references.map(read).reverse();
      },
    },
    () => true,
  );
  const seen = new Map<string, string>();
  const stops = Array.from({ length: 19 }, (_, index) => {
    const id = String(index);
    return watch(ready(id), (uri) => seen.set(id, uri));
  });
  stops[4]?.();
  const release = watch(ready("7"), (uri) => seen.set("dup", uri));
  await settle();
  expect(reads.map((batch) => batch.length)).toEqual([16, 2]);
  expect(seen.size).toBe(19);
  expect(seen.has("4")).toBe(false);
  expect(seen.get("dup")).toBe(read("asset-7").uri);
  release();
  const late = watch(ready("7"), (uri) => seen.set("late", uri));
  expect(seen.get("late")).toBe(read("asset-7").uri);
  late();
  for (const stop of stops) stop();
  const again = watch(ready("7"), () => {});
  await settle();
  expect(reads).toHaveLength(3);
  again();
});

test("deferred avatar bytes retry alone once, while missing targets share an acquisition", async () => {
  const reads: string[][] = [];
  const requests: string[][] = [];
  const deliveries: string[] = [];
  const watch = createGroupAvatarAccess(
    {
      async requestAvatarAssets(targets) {
        requests.push(targets);
        return targets.map(ready);
      },
      async readAvatarAssets(refs) {
        reads.push(refs);
        return refs.map((ref) => {
          if (
            ref === "asset-large" ||
            (ref === "asset-extra" && refs.length > 1)
          )
            return { ...read(ref), uri: null, deferred: true };
          return read(ref);
        });
      },
    },
    () => true,
  );
  const stops = ["one", "extra", "large"].map((id) =>
    watch(
      { ...ready(id), availability: "missing", reference: undefined },
      (uri) => deliveries.push(uri),
    ),
  );
  await settle();
  expect(requests).toEqual([["one", "extra", "large"]]);
  expect(reads).toEqual([
    ["asset-one", "asset-extra", "asset-large"],
    ["asset-extra"],
    ["asset-large"],
  ]);
  expect(deliveries).toEqual([read("asset-one").uri, read("asset-extra").uri]);
  for (const stop of stops) stop();
});

test("retired rows, a changed avatar revision, and locked accounts cannot publish stale bytes", async () => {
  let allowed = true;
  const gate = Promise.withResolvers<void>();
  const deliveries: string[] = [];
  let calls = 0;
  const watch = createGroupAvatarAccess(
    {
      async requestAvatarAssets() {
        return [];
      },
      async readAvatarAssets(refs) {
        calls++;
        await gate.promise;
        return refs.map((ref) => ({
          ...read(ref),
          revision: ref === "asset-new" ? "8" : "7",
        }));
      },
    },
    () => allowed,
  );
  const close = watch(ready("old"), (uri) => deliveries.push(uri));
  const stop = watch(ready("new"), (uri) => deliveries.push(uri));
  await Promise.resolve();
  close();
  gate.resolve();
  await settle();
  expect(deliveries).toEqual([]);
  stop();
  const end = watch(ready("private"), (uri) => deliveries.push(uri));
  allowed = false;
  await settle();
  end();
  expect(calls).toBe(1);
  expect(deliveries).toEqual([]);
});
