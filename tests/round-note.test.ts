import { expect, test } from "bun:test";
import type { MediaHandle } from "@/core/media/source";
import { prepareRoundNote } from "@/core/video/round-note";

function fixture() {
  const events: string[] = [];
  const engine = {
    stop() {
      events.push("stop");
    },
    async close() {
      events.push("close");
    },
    async load() {
      events.push("load");
    },
  };
  const handle: MediaHandle = {
    kind: "local",
    file: { name: "note.mp4", path: "/note", type: "video/mp4" },
    uri: "file:///note",
    expiresAt: null,
    async release() {
      events.push("release");
    },
  };
  return { events, engine, handle };
}

test("a recycled round note releases a late file without loading it", async () => {
  const { events, engine, handle } = fixture();
  const pending = Promise.withResolvers<MediaHandle>();
  const session = prepareRoundNote(engine, () => pending.promise);
  await Promise.resolve();
  const closing = session.close();
  expect(session.signal.aborted).toBe(true);
  pending.resolve(handle);
  await Promise.all([closing, session.close()]);
  expect(events).toEqual(["stop", "close", "release"]);
});

test("an expired round note never reaches the decoder", async () => {
  const { events, engine, handle } = fixture();
  const session = prepareRoundNote(engine, async () => ({
    ...handle,
    expiresAt: Date.now() - 1,
  }));
  await expect(session.ready).rejects.toThrow("MediaUnavailable");
  await session.close();
  expect(events).toEqual(["stop", "close", "release"]);
});

test("revoking a playing note stops playback and detaches before releasing the file", async () => {
  const { events, engine, handle } = fixture();
  let revoke = async () => {};
  const session = prepareRoundNote(engine, async ({ invalidate }) => {
    revoke = invalidate;
    return handle;
  });
  await session.ready;
  await revoke();
  expect(session.signal.aborted).toBe(true);
  expect(events).toEqual(["load", "stop", "close", "release"]);
});
