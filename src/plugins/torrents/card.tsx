import { router } from "expo-router";
import {
  useCallback,
  useEffect,
  useRef,
  useMemo,
  useState,
  useSyncExternalStore,
} from "react";
import { useTranslation } from "react-i18next";
import { View } from "react-native";
import { StyleSheet } from "react-native-unistyles";
import { useStore } from "zustand";
import { Action, Icon, Ink } from "@/components/ui/kit";
import type { EmbedProps } from "@/core/plugins/contracts";
import type { Torrents } from "./service";
import { pluginRoute } from "@/components/plugins/route";
import { formatBytes } from "@/i18n/format";
import { torrentDownload } from "@/plugins/torrents/downloads";
import type { TorrentEmbed } from "@/plugins/torrents/magnets";

export function TorrentCard({
  embed,
  eligible,
  authorize,
  renderFiles,
  torrents,
}: EmbedProps<TorrentEmbed> & { torrents: Torrents }) {
  const { t, i18n } = useTranslation("settings");
  const { infoHash, uri } = embed.payload;
  const state = useStore(torrents.runtime.state);
  const available =
    state.delivery?.kind === "installed" && state.enabled && !state.loadFailed;
  const mounted = useRef<AbortController | null>(null);
  const subscribe = useCallback(
    (notify: () => void) => torrents.subscribe(infoHash, notify),
    [infoHash, torrents],
  );
  const resolution = useSyncExternalStore(subscribe, () =>
    torrents.snapshot(infoHash),
  );
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    const controller = new AbortController();
    mounted.current = controller;
    return () => {
      controller.abort();
      if (mounted.current === controller) mounted.current = null;
    };
  }, [authorize, infoHash, uri, eligible, available]);

  const request = useCallback(
    async (explicit: boolean) => {
      const signal = mounted.current?.signal;
      if (!signal || signal.aborted || !eligible || !available) return;
      if (explicit) setFailed(false);
      try {
        await authorize(signal, torrents.resolve);
      } catch {
        if (!signal.aborted) setFailed(true);
      }
    },
    [authorize, available, eligible, torrents],
  );

  useEffect(() => {
    if (!eligible || !available) return;
    const timer = setTimeout(() => {
      if (state.settings.resolution === "automatic") void request(false);
      else torrents.readCached(infoHash);
    }, 0);
    return () => clearTimeout(timer);
  }, [
    available,
    eligible,
    infoHash,
    request,
    state.settings.resolution,
    torrents,
  ]);

  const resolved = typeof resolution === "object" ? resolution : undefined;
  const offers = useMemo(
    () => resolved?.files.map((file) => torrentDownload(infoHash, file)) ?? [],
    [infoHash, resolved],
  );
  const bytes = (size: number) => formatBytes(size, i18n.language);
  return (
    <View style={styles.card}>
      <View style={styles.header}>
        <View style={styles.mark}>
          <Icon name="plugins" size={18} />
        </View>
        <View style={styles.copy}>
          <Ink kind="label" numberOfLines={2}>
            {available && resolved ? resolved.name : t("torrents")}
          </Ink>
          <Ink muted kind="caption">
            {resolved && available
              ? t("torrentDetails", {
                  count: resolved.files.length,
                  size: bytes(
                    resolved.files.reduce((sum, file) => sum + file.size, 0),
                  ),
                })
              : t("torrentPublicTransfer")}
          </Ink>
        </View>
      </View>
      {!available ? (
        <Action
          size="sm"
          variant="ghost"
          disabled={!eligible}
          onPress={() =>
            router.push(
              state.delivery?.kind === "installed"
                ? pluginRoute(torrents.runtime.descriptor.id)
                : "/settings/plugins",
            )
          }
        >
          {state.delivery?.kind === "installed"
            ? t("pluginSettings")
            : t("pluginInstall")}
        </Action>
      ) : !resolved ? (
        <Action
          size="sm"
          disabled={!eligible || resolution === "resolving"}
          onPress={() => void request(true)}
        >
          {resolution === "resolving"
            ? t("torrentResolving")
            : resolution === "failed" || failed
              ? t("pluginRetry")
              : t("torrentResolve")}
        </Action>
      ) : (
        renderFiles(offers)
      )}
    </View>
  );
}

const styles = StyleSheet.create((theme) => ({
  card: {
    margin: theme.space.sm,
    padding: theme.space.sm,
    gap: theme.space.xs,
    backgroundColor: theme.colors.raised,
    borderRadius: theme.radius.group,
    borderColor: theme.colors.line,
    borderWidth: StyleSheet.hairlineWidth,
  },
  header: { flexDirection: "row", alignItems: "center", gap: theme.space.sm },
  mark: {
    alignItems: "center",
    justifyContent: "center",
    width: 32,
    height: 32,
    borderRadius: theme.radius.round,
    backgroundColor: theme.colors.selected,
  },
  copy: { flex: 1, gap: theme.space.xs },
}));
