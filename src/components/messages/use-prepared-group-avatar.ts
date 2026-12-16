import { useEffect, useState, useSyncExternalStore } from "react";
import { useIsFocused } from "expo-router";
import type { MarmotAvatarAsset } from "@/core/marmot/native";
import { useLocal } from "@/services/local-context";

export function usePreparedGroupAvatar(
  asset: MarmotAvatarAsset | null | undefined,
  visible = true,
  retainWhileUnfocused = false,
) {
  const { identity, lock, privacy, watchGroupAvatar, marmotSession } =
    useLocal();
  useSyncExternalStore(privacy.subscribe, privacy.revision);
  const account = identity.publicKey;
  const focused = useIsFocused();
  const unlocked = useSyncExternalStore(
    lock.subscribe,
    () => lock.getState().active && !lock.getState().locked,
  );
  const policyReady = useSyncExternalStore(
    privacy.blocks.subscribe,
    privacy.blocks.ready,
  );
  const eligible =
    visible && unlocked && policyReady && privacy.photoPolicy() !== "nobody";
  const revision = useSyncExternalStore(
    marmotSession.subscribe,
    marmotSession.revision,
  );
  const ready =
    useSyncExternalStore(marmotSession.subscribe, marmotSession.status) ===
    "ready";
  const target = asset?.target;
  const reference = asset?.reference;
  const version = asset?.revision;
  const availability = asset?.availability;
  const [image, setImage] = useState<{ key: string; uri: string }>();
  const key =
    target &&
    JSON.stringify([
      account,
      revision,
      target,
      reference,
      version,
      availability === "missing",
    ]);
  useEffect(() => {
    if (
      !eligible ||
      !focused ||
      !ready ||
      !target ||
      !version ||
      !availability ||
      !key
    )
      return;
    const foreground = lock.foregroundGuard();
    return watchGroupAvatar(
      { target, reference, revision: version, availability },
      (uri) => {
        if (foreground() && marmotSession.revision() === revision)
          setImage((previous) =>
            previous?.key === key && previous.uri === uri
              ? previous
              : { key, uri },
          );
      },
    );
  }, [
    eligible,
    focused,
    ready,
    lock,
    marmotSession,
    watchGroupAvatar,
    revision,
    target,
    reference,
    version,
    availability,
    key,
  ]);
  return eligible &&
    ready &&
    availability !== "invalidated" &&
    (focused || retainWhileUnfocused) &&
    key &&
    image?.key === key
    ? image.uri
    : undefined;
}
