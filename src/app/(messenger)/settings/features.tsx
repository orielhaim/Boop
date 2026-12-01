import { useState } from "react";
import { router } from "expo-router";
import { useTranslation } from "react-i18next";
import { ScreenHeader } from "@/components/navigation/screen-header";
import { DockLayoutEditor } from "@/components/settings/dock-layout-editor";
import { useDialog } from "@/components/ui/dialog";
import { Screen } from "@/components/ui/kit";
import {
  ListGroup,
  ListRow,
  PreferenceToggle,
  SettingsDescription,
} from "@/components/ui/list-group";
import { featureNavigation } from "@/core/features/navigation";
import { featureIds, type FeatureId } from "@/core/features/preferences";
import { namespaces } from "@/i18n";
import { useFeatureConfiguration, useLocal } from "@/services/local-context";

const icons = { chats: "chat", calls: "phone", social: "social" } as const;

export default function Features() {
  const { t } = useTranslation(namespaces);
  const { features, calling } = useLocal();
  const current = useFeatureConfiguration();
  const { enabled, layout } = current;
  const navigation = featureNavigation(current);
  const [confirming, setConfirming] = useState(false);
  const dialog = useDialog();

  function title(id: FeatureId) {
    return t(id === "chats" ? "common:chats" : `navigation:${id}`);
  }

  function save(write: () => void) {
    try {
      write();
    } catch {
      void dialog.show({
        title: t("settings:saveFeaturesError"),
        tone: "error",
      });
    }
  }

  async function toggle(id: FeatureId, next: boolean) {
    const call = calling.store.getState().call;
    if (id === "calls" && !next && call && call.phase !== "ended") {
      setConfirming(true);
      try {
        const selection = await dialog.show({
          title: t("settings:disableCallsTitle"),
          message: t("settings:disableCallsMessage"),
          tone: "danger",
          actions: [
            { label: t("common:cancel"), tone: "cancel" },
            { label: t("settings:endCallAndDisable"), tone: "danger" },
          ],
        });
        if (selection !== 1) return;
      } finally {
        setConfirming(false);
      }
    }
    save(() => features.setEnabled(id, next));
  }

  return (
    <Screen
      navigationHeader={
        <ScreenHeader title={t("settings:featuresAndLayout")} />
      }
    >
      <ListGroup title={t("settings:featuresTitle")}>
        {featureIds.map((id) => (
          <PreferenceToggle
            key={id}
            title={title(id)}
            detail={t(`settings:featureHelp_${id}`)}
            icon={icons[id]}
            value={enabled[id]}
            disabled={id === "calls" && confirming}
            onChange={(value) => void toggle(id, value)}
          />
        ))}
        {enabled.social && (
          <ListRow
            title={t("social:alerts.settings")}
            icon="bell"
            onPress={() =>
              router.push({
                pathname: "/social-browse/[view]",
                params: { view: "notification-settings" },
              })
            }
          />
        )}
      </ListGroup>
      <ListGroup title={t("settings:layoutTitle")}>
        <DockLayoutEditor
          navigation={navigation}
          onMove={(id, before) => {
            const latest = featureNavigation(features.getSnapshot());
            if (id === "social") {
              if (latest.social)
                save(() =>
                  features.setLayout({
                    socialPlacement: before ? "before" : "after",
                  }),
                );
              return;
            }
            const index = latest.primary.indexOf(id);
            const other =
              index >= 0
                ? latest.primary[index + (before ? -1 : 1)]
                : undefined;
            if (other) save(() => features.movePrimary(id, other));
          }}
        />
        <PreferenceToggle
          title={t("settings:separateCallsTab")}
          detail={t("settings:separateCallsTabHelp")}
          icon="phone"
          value={layout.separateCalls}
          disabled={!enabled.calls}
          onChange={(separateCalls) =>
            save(() => features.setLayout({ separateCalls }))
          }
        />
        <ListRow
          title={t("settings:restoreDockLayout")}
          icon="refresh"
          onPress={() => save(features.restoreLayout)}
        />
      </ListGroup>
      <ListGroup title={t("settings:featureLaunchDestination")}>
        {featureIds.map((id) => (
          <ListRow
            key={id}
            title={title(id)}
            icon={icons[id]}
            selected={layout.launch === id}
            onPress={() => save(() => features.setLayout({ launch: id }))}
          />
        ))}
      </ListGroup>
      {!enabled[layout.launch] && (
        <SettingsDescription>
          {t("settings:featureLaunchFallback", {
            destination:
              navigation.launch === "people"
                ? t("messenger:people")
                : title(navigation.launch),
          })}
        </SettingsDescription>
      )}
    </Screen>
  );
}
