import { requireNativeModule } from "expo-modules-core";
import { clearSharedPayloads, getSharedPayloads } from "expo-sharing";
import { randomUUID } from "expo-crypto";
import { Platform } from "react-native";
import {
  maxSharedBatchBytes,
  maxSharedItems,
  parseSharedPayloads,
  safeExternalContentUri,
  sharedPayloadFingerprint,
  type IncomingShareItem,
} from "./payloads";

type NativeShareIn = {
  stageContentUri(
    uri: string,
    expectedMime: string,
    maxPlainBytes: number,
    token: string,
  ): Promise<{ uri: string; name: string; mimeType: string; size: number }>;
  cancelStage(token: string): boolean;
  discardStaged(tokens: string[]): boolean;
};

export type PreparedIncomingShare =
  | (IncomingShareItem & { kind: "text" })
  | {
      id: string;
      kind: "file";
      name: string;
      mimeType: string;
      size: number;
      uri: string;
    };

type Snapshot = {
  fingerprint: string;
  eventKey: string;
  items: IncomingShareItem[];
};
let snapshot: Snapshot | undefined;
const prepared = new Map<string, { token: string }>();
const itemScopes = new Map<string, { fingerprint: string; eventKey: string }>();
let activePreparation:
  { ids: Set<string>; tokens: Set<string>; cancelled: boolean } | undefined;

function bridge() {
  if (Platform.OS !== "android")
    throw new Error("Incoming sharing is currently available on Android only");
  return requireNativeModule<NativeShareIn>("BoopShareIn");
}

/** The embedded Android picker grants access only to selected URIs. Keep
 * those copies alive until the encrypted outgoing queue finishes staging. */
export async function withPickedMedia(
  uris: readonly string[],
  signal: AbortSignal,
  send: (
    files: { uri: string; mimeType: string; name: string }[],
  ) => Promise<void>,
) {
  if (
    !uris.length ||
    uris.length > maxSharedItems ||
    !uris.every(safeExternalContentUri) ||
    new Set(uris).size !== uris.length
  )
    throw new Error("InvalidPickerSelection");
  const native = bridge();
  const tokens: string[] = [];
  const cancel = () => tokens.forEach((token) => native.cancelStage(token));
  signal.addEventListener("abort", cancel, { once: true });
  let remaining = maxSharedBatchBytes;
  try {
    const files = [];
    for (const uri of uris) {
      signal.throwIfAborted();
      const token = randomUUID();
      tokens.push(token);
      const file = await native.stageContentUri(
        uri,
        "*/*",
        remaining - 16,
        token,
      );
      if (!/^(?:image|video)\//.test(file.mimeType))
        throw new Error("InvalidPickerSelection");
      remaining -= file.size + 16;
      files.push(file);
    }
    signal.throwIfAborted();
    await send(files);
  } finally {
    signal.removeEventListener("abort", cancel);
    native.discardStaged(tokens);
  }
}

/** Reads raw share intent data without resolving URLs or reading external files. */
export function inspectIncomingShare(eventKey?: string): IncomingShareItem[] {
  const payloads = getSharedPayloads();
  const nextFingerprint = sharedPayloadFingerprint(payloads);
  const nextEventKey = eventKey || nextFingerprint;
  if (
    snapshot?.fingerprint !== nextFingerprint ||
    snapshot.eventKey !== nextEventKey
  ) {
    try {
      snapshot = {
        fingerprint: nextFingerprint,
        eventKey: nextEventKey,
        items: parseSharedPayloads(
          payloads,
          (index) => `${index}-${randomUUID()}`,
        ),
      };
    } catch (error) {
      if (sharedPayloadFingerprint(getSharedPayloads()) === nextFingerprint)
        clearSharedPayloads();
      snapshot = undefined;
      throw error;
    }
  }
  for (const item of snapshot.items)
    itemScopes.set(item.id, {
      fingerprint: nextFingerprint,
      eventKey: nextEventKey,
    });
  return snapshot.items;
}

/** Copies all selected provider files into private app storage before clearing Expo's cache. */
export async function prepareIncomingShare(
  ids: readonly string[],
  allowed: () => boolean,
): Promise<PreparedIncomingShare[]> {
  if (activePreparation)
    throw new Error("A shared import is already being prepared");
  const current = snapshot;
  if (!current || !current.items.length)
    throw new Error("There are no shared items to prepare");
  if (
    ids.length !== current.items.length ||
    new Set(ids).size !== ids.length ||
    current.items.some((item) => !ids.includes(item.id))
  )
    throw new Error("Prepare the complete shared selection together");

  const preparation = {
    ids: new Set(ids),
    tokens: new Set<string>(),
    cancelled: false,
  };
  activePreparation = preparation;
  const checkAllowed = () => {
    if (
      preparation.cancelled ||
      !allowed() ||
      snapshot?.eventKey !== current.eventKey
    )
      throw new Error(
        "Shared import was stopped because the account or incoming share changed",
      );
  };
  const native = bridge();
  const staged: { item: IncomingShareItem; token: string }[] = [];
  let bytes = 0;
  try {
    checkAllowed();
    const payloads = getSharedPayloads();
    if (sharedPayloadFingerprint(payloads) !== current.fingerprint)
      throw new Error("A newer share arrived. Review it before continuing");
    const rawById = new Map(
      payloads.map((payload, index) => [current.items[index]!.id, payload]),
    );
    const result: PreparedIncomingShare[] = [];
    for (const item of current.items) {
      checkAllowed();
      if (item.kind === "text") {
        result.push(item);
        continue;
      }
      const payload = rawById.get(item.id);
      if (!payload || !safeExternalContentUri(payload.value))
        throw new Error("A shared file is no longer available");
      const maxPlainBytes = Math.min(
        512 * 1024 * 1024 - 16,
        maxSharedBatchBytes - bytes - 16,
      );
      if (maxPlainBytes <= 0)
        throw new Error("Shared files exceed the 900 MiB send limit");
      const token = randomUUID();
      preparation.tokens.add(token);
      const file = await native.stageContentUri(
        payload.value,
        item.mimeType,
        maxPlainBytes,
        token,
      );
      staged.push({ item, token });
      checkAllowed();
      bytes += file.size + 16;
      if (bytes > maxSharedBatchBytes)
        throw new Error("Shared files exceed the 900 MiB send limit");
      result.push({ ...item, ...file, kind: "file" });
    }

    // A second SEND can replace the Expo singleton while the selected files are
    // being copied. Do not clear that newer intent or its cache.
    checkAllowed();
    if (
      snapshot?.eventKey !== current.eventKey ||
      sharedPayloadFingerprint(getSharedPayloads()) !== current.fingerprint
    )
      throw new Error("A newer share arrived. Review it before continuing");
    clearSharedPayloads();
    snapshot = undefined;
    for (const { item, token } of staged) prepared.set(item.id, { token });
    return result;
  } catch (error) {
    await native.discardStaged(staged.map(({ token }) => token));
    throw error;
  } finally {
    if (activePreparation === preparation) activePreparation = undefined;
  }
}

/** Removes private staged copies after enqueue succeeds or the user discards the share. */
export function discardIncomingShare(
  ids: readonly string[],
  clearPayloads = true,
) {
  const native = bridge();
  const requested = new Set(ids);
  if (
    activePreparation &&
    [...requested].some((id) => activePreparation?.ids.has(id))
  ) {
    activePreparation.cancelled = true;
    activePreparation.tokens.forEach((token) => native.cancelStage(token));
  }
  const selected = ids.filter((id) => prepared.has(id));
  const tokens = selected.map((id) => prepared.get(id)!.token);
  selected.forEach((id) => prepared.delete(id));
  native.discardStaged(tokens);

  const targets = ids;
  const expectedFingerprint = targets
    .map((id) => itemScopes.get(id))
    .find(
      (value): value is { fingerprint: string; eventKey: string } =>
        value !== undefined,
    );
  // Expo stores only the newest Android intent. Clear its cache only when it is
  // still the share represented by this UI, never when a newer SEND replaced it.
  if (
    clearPayloads &&
    expectedFingerprint &&
    snapshot?.eventKey === expectedFingerprint.eventKey &&
    sharedPayloadFingerprint(getSharedPayloads()) ===
      expectedFingerprint.fingerprint
  ) {
    clearSharedPayloads();
    if (snapshot?.eventKey === expectedFingerprint.eventKey)
      snapshot = undefined;
  }
  targets.forEach((id) => itemScopes.delete(id));
}
