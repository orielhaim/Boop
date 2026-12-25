import { Image } from "expo-image";
import {
  FileNotice,
  useLeasedFile,
  useOfferedFile,
} from "@/components/media/file-review";
import type { DownloadSource } from "@/core/downloads/types";
import { useCallback, useEffect, useMemo, useSyncExternalStore } from "react";
import { useTranslation } from "react-i18next";
import {
  ActivityIndicator,
  AppState,
  Linking,
  Pressable,
  View,
} from "react-native";
import { useDialog } from "@/components/ui/dialog";
import { useLinkMenu } from "@/components/ui/link-menu";
import { StyleSheet } from "react-native-unistyles";
import { router } from "expo-router";
import { Action, Ink } from "@/components/ui/kit";
import { firstPreviewUrl } from "@/core/messaging/link-previews";
import { firstBlossomDownload } from "@/core/downloads/blossom";
import { namespaces } from "@/i18n";
import { useLocal } from "@/services/local-context";
import { radius, space, useTheme } from "@/theme";

export function MarmotLink({
  group,
  id,
  body,
  author,
  eligible,
  isFocused,
}: {
  group: string;
  id: string;
  body: string;
  author: string;
  eligible: boolean;
  isFocused: () => boolean;
}) {
  const { t } = useTranslation(namespaces);
  const { colors } = useTheme();
  const dialog = useDialog();
  const menu = useLinkMenu(id, eligible);
  const { previews, lock, downloads } = useLocal();
  const { blob, url } = useMemo(() => {
    const blob = firstBlossomDownload(body, author);
    return { blob, url: blob ? undefined : firstPreviewUrl(body) };
  }, [author, body]);
  const subscribe = useCallback(
    (listener: () => void) =>
      url ? previews.subscribe(url, listener) : () => {},
    [previews, url],
  );
  const snapshot = useCallback(
    () => (url ? previews.snapshot(url) : undefined),
    [previews, url],
  );
  const state = useSyncExternalStore(subscribe, snapshot);
  const policy = useSyncExternalStore(subscribe, previews.policy);
  const canInteract = useCallback(
    () =>
      eligible &&
      isFocused() &&
      AppState.currentState === "active" &&
      !lock.getState().locked,
    [eligible, isFocused, lock],
  );
  const request = useCallback(
    (explicit: boolean) => {
      if (!url || !canInteract()) return;
      previews.request({ peer: group, id, url }, explicit, canInteract);
    },
    [canInteract, group, id, previews, url],
  );
  useEffect(() => {
    if (policy === "always" && !state) request(false);
  }, [policy, request, state]);
  if (blob)
    return (
      <DownloadOffer
        source={blob}
        eligible={eligible}
        onDownload={() => {
          if (!canInteract()) return;
          try {
            downloads.enqueue(blob);
            router.push("/downloads");
          } catch {
            dialog.show({
              title: t("downloads:actionFailed"),
              tone: "error",
            });
          }
        }}
      />
    );
  if (!url || policy === "off") return null;
  const target = {
    url,
    allowed: canInteract,
    open: () =>
      void Linking.openURL(url).catch(() =>
        dialog.show({ title: t("common:dialogActionFailed"), tone: "error" }),
      ),
  };
  if (typeof state !== "object") {
    return (
      <Pressable
        accessibilityRole="link"
        accessibilityLabel={url}
        {...menu.bind(target)}
        style={[styles.card, styles.tile]}
      >
        {state === "loading" ? (
          <View
            accessible
            accessibilityRole="progressbar"
            accessibilityLabel={t("messages:previewLoading")}
            accessibilityState={{ busy: true }}
            style={styles.loading}
          >
            <ActivityIndicator color={colors.accent} />
            <Ink kind="caption" muted style={styles.centered}>
              {t("messages:previewLoading")}
            </Ink>
          </View>
        ) : (
          <Action
            size="sm"
            style={styles.previewAction}
            onPress={() => request(true)}
          >
            {t(
              state === "failed"
                ? "messages:previewRetry"
                : "messages:previewLoad",
            )}
          </Action>
        )}
      </Pressable>
    );
  }
  const thumbnail = previews.imageUri(state.image);
  return (
    <Pressable
      accessibilityRole="link"
      accessibilityLabel={url}
      {...menu.bind(target)}
      style={styles.card}
    >
      {thumbnail && <PreviewImage uri={thumbnail} active={eligible} />}
      <Ink kind="caption">{state.siteName}</Ink>
      {state.title && <Ink numberOfLines={2}>{state.title}</Ink>}
      {state.description && (
        <Ink kind="caption" numberOfLines={3}>
          {state.description}
        </Ink>
      )}
    </Pressable>
  );
}

function DownloadOffer({
  source,
  eligible,
  onDownload,
}: {
  source: DownloadSource;
  eligible: boolean;
  onDownload: () => void;
}) {
  const { t } = useTranslation("messages");
  const review = useOfferedFile(source, eligible);
  return (
    <View style={styles.offer}>
      <Action size="sm" onPress={onDownload}>
        {t("mediaDownload")}
      </Action>
      {eligible && <FileNotice review={review} compact />}
    </View>
  );
}

function PreviewImage({ uri, active }: { uri: string; active: boolean }) {
  const read = useCallback(
    async (consume: (file: { path: string }) => Promise<void>) => {
      if (uri.startsWith("file://"))
        await consume({ path: decodeURIComponent(uri.slice(7)) });
    },
    [uri],
  );
  const review = useLeasedFile(
    { name: "preview.jpg", type: "image/jpeg" },
    active,
    read,
  );
  return review.state.preview ? (
    <Image
      source={uri}
      style={styles.tile}
      contentFit="cover"
      cachePolicy="none"
    />
  ) : active ? (
    <FileNotice review={review} />
  ) : null;
}

const styles = StyleSheet.create(({ colors }) => ({
  offer: { flexDirection: "row", alignItems: "center", gap: space.xs },
  card: { margin: space.sm, gap: space.xs },
  tile: {
    width: 216,
    maxWidth: "100%",
    aspectRatio: 2.25,
    alignItems: "center",
    alignSelf: "flex-start",
    justifyContent: "center",
    backgroundColor: colors.recessed,
    borderRadius: radius.control,
    overflow: "hidden",
  },
  previewAction: { alignSelf: "center", maxWidth: "92%" },
  loading: { alignItems: "center", gap: space.sm, padding: space.sm },
  centered: { textAlign: "center" },
}));
