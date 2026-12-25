import { router } from "expo-router";
import { useEffect } from "react";
import { useTranslation } from "react-i18next";
import { ActivityIndicator } from "react-native";
import { useStore } from "zustand";
import { ScreenHeader } from "@/components/navigation/screen-header";
import { pluginRoute } from "@/components/plugins/route";
import { usePluginAction } from "@/components/plugins/settings-action";
import { CategoryIcon } from "@/components/ui/category-icon";
import { Screen } from "@/components/ui/kit";
import { ListGroup, ListRow } from "@/components/ui/list-group";
import { SaveButtonControl } from "@/components/ui/save-button";
import type { PluginRuntime } from "@/core/plugins/runtime";
import { pluginBadge } from "@/plugins/catalog";
import { useLocal } from "@/services/local-context";

export default function Plugins() {
  const { t } = useTranslation("settings");
  const { plugins } = useLocal();
  return (
    <Screen navigationHeader={<ScreenHeader title={t("plugins")} />}>
      <ListGroup>
        {plugins.entries.map(({ runtime }) => (
          <PluginRow key={runtime.descriptor.id} plugin={runtime} />
        ))}
      </ListGroup>
    </Screen>
  );
}

function PluginRow({ plugin }: { plugin: PluginRuntime }) {
  const { t } = useTranslation("settings");
  const { descriptor, supported } = plugin;
  const { delivery, loadFailed } = useStore(plugin.state);
  const { busy, run } = usePluginAction();
  useEffect(() => {
    void plugin.refresh();
  }, [plugin]);
  const title = t(descriptor.title);
  const installed =
    delivery?.kind === "installed" || delivery?.kind === "pendingRemoval";
  const installing = delivery?.kind === "installing";
  const status = !supported
    ? t(loadFailed ? "pluginUnavailable" : "pluginUnsupported")
    : delivery?.kind === "failed"
      ? t(
          delivery.errorCode === -10
            ? "pluginStorage"
            : delivery.errorCode === -6
              ? "pluginNetwork"
              : [-2, -5, -14, -15].includes(delivery.errorCode)
                ? "pluginPlayUnavailable"
                : "pluginState.failed",
        )
      : delivery?.kind === "pendingRemoval"
        ? t("pluginState.pendingRemoval")
        : loadFailed
          ? t("pluginLoadFailed")
          : undefined;
  const action = t(
    delivery?.kind === "confirmation"
      ? "pluginConfirm"
      : delivery?.kind === "failed"
        ? "pluginRetry"
        : "pluginInstall",
  );
  const progress =
    installing && delivery.total > 0
      ? t("pluginPercent", {
          progress: Math.min(
            100,
            Math.max(0, Math.floor((delivery.received * 100) / delivery.total)),
          ),
        })
      : undefined;

  function act() {
    if (!delivery) return;
    switch (delivery.kind) {
      case "notInstalled":
      case "failed":
        return void run(plugin.install);
      case "installing":
        return void run(() => plugin.cancelInstall(delivery.sessionId));
      case "confirmation":
        return void run(() => plugin.confirmInstall(delivery.sessionId));
    }
  }
  return (
    <ListRow
      leading={<CategoryIcon {...pluginBadge(descriptor.id)} />}
      title={title}
      detail={status ?? t(descriptor.description)}
      detailLines={0}
      onPress={
        installed ? () => router.push(pluginRoute(descriptor.id)) : undefined
      }
      trailing={
        !supported || installed ? undefined : !delivery ? (
          <ActivityIndicator />
        ) : (
          <SaveButtonControl
            label={action}
            accessibilityLabel={[
              installing ? t("pluginCancel") : action,
              title,
              progress,
            ]
              .filter(Boolean)
              .join(", ")}
            phase={installing || busy ? "loading" : "idle"}
            disabled={busy}
            onPress={act}
          />
        )
      }
    />
  );
}
