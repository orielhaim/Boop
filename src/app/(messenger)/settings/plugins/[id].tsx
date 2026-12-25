import { useLocalSearchParams } from "expo-router";
import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { useStore } from "zustand";
import { ScreenHeader } from "@/components/navigation/screen-header";
import { usePluginAction } from "@/components/plugins/settings-action";
import { SettingsMenuRow } from "@/components/settings/menu-row";
import { useDialog } from "@/components/ui/dialog";
import { Screen } from "@/components/ui/kit";
import {
  ListGroup,
  ListRow,
  PreferenceToggle,
  SettingsDescription,
} from "@/components/ui/list-group";
import type { RegisteredPlugin } from "@/core/plugins/runtime";
import { formatBytes } from "@/i18n/format";
import { useLocal } from "@/services/local-context";

export default function PluginSettings() {
  const { id } = useLocalSearchParams<{ id: string }>();
  const { plugins } = useLocal();
  const { t } = useTranslation("settings");
  const plugin = plugins.get(id);
  return (
    <Screen
      navigationHeader={
        <ScreenHeader
          title={t(plugin?.runtime.descriptor.title ?? "plugins")}
        />
      }
    >
      {plugin ? (
        <Controls key={id} {...plugin} />
      ) : (
        <SettingsDescription>{t("pluginUnavailable")}</SettingsDescription>
      )}
    </Screen>
  );
}

function Controls({ runtime, capabilities: { storage } }: RegisteredPlugin) {
  const { t, i18n } = useTranslation(["settings", "common"]);
  const dialog = useDialog();
  const { busy, run } = usePluginAction();
  const [cleared, setCleared] = useState(0);
  const { descriptor } = runtime;
  const { delivery, enabled, settings, loadFailed } = useStore(runtime.state);
  const installed = delivery?.kind === "installed";
  useEffect(() => {
    void runtime.refresh();
  }, [runtime]);

  return (
    <>
      {installed ? (
        <ListGroup>
          <PreferenceToggle
            icon="plugins"
            title={t("pluginEnable")}
            value={enabled}
            disabled={busy}
            onChange={(value) => void run(() => runtime.enable(value))}
          />
          {loadFailed && (
            <ListRow
              title={t("pluginRetry")}
              detail={t("pluginLoadFailed")}
              icon="refresh"
              disabled={busy}
              onPress={() => void run(runtime.retryLoad)}
            />
          )}
        </ListGroup>
      ) : (
        <SettingsDescription>
          {t(
            delivery?.kind === "pendingRemoval"
              ? "pluginState.pendingRemoval"
              : "pluginState.notInstalled",
          )}
        </SettingsDescription>
      )}
      {installed && Object.keys(descriptor.settings).length > 0 && (
        <ListGroup>
          {Object.entries(descriptor.settings).map(([id, field]) => {
            const shared = {
              title: t(field.title),
              detail: field.detail && t(field.detail),
              disabled: busy || (!!field.requires && !settings[field.requires]),
            };
            const save = (value: boolean | string) =>
              void run(async () => runtime.configure(id, value));
            return field.kind === "toggle" ? (
              <PreferenceToggle
                key={id}
                {...shared}
                value={settings[id] === true}
                onChange={save}
              />
            ) : (
              <SettingsMenuRow
                key={id}
                {...shared}
                value={String(settings[id])}
                options={field.options.map(({ value, label }) => ({
                  value,
                  label: t(label),
                }))}
                onChange={save}
              />
            );
          })}
        </ListGroup>
      )}
      {descriptor.notice && (
        <SettingsDescription>{t(descriptor.notice)}</SettingsDescription>
      )}
      {storage && (
        <ListGroup title={t(storage.title)}>
          <ListRow
            key={cleared}
            title={t(storage.clearLabel)}
            value={formatBytes(storage.bytes(), i18n.language)}
            icon="trash"
            disabled={busy}
            onPress={() =>
              void run(async () => {
                storage.clear();
                setCleared((value) => value + 1);
              })
            }
          />
        </ListGroup>
      )}
      {installed && descriptor.native && (
        <ListGroup>
          <ListRow
            title={t("pluginUninstall")}
            icon="trash"
            disabled={busy}
            showChevron={false}
            onPress={() =>
              void dialog.show({
                title: t("pluginUninstall"),
                message: t("pluginUninstallHelp"),
                tone: "danger",
                actions: [
                  { label: t("common:cancel"), tone: "cancel" },
                  {
                    label: t("pluginUninstall"),
                    tone: "danger",
                    run: runtime.uninstall,
                  },
                ],
              })
            }
          />
        </ListGroup>
      )}
    </>
  );
}
