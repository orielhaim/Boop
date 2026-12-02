import { useIsFocused, useNavigation } from "expo-router";
import { useRef, useState } from "react";
import { Linking, PermissionsAndroid, Platform } from "react-native";
import { useTranslation } from "react-i18next";
import { useDialog } from "@/components/ui/dialog";
import {
  ListGroup,
  ListRow,
  PreferenceToggle,
  SettingsDescription,
} from "@/components/ui/list-group";
import { socialAction } from "@/core/social/mutations";
import {
  requestSocialNotificationPermission,
  type SocialSessionHandle,
} from "@/core/social/native";
import { useLocal } from "@/services/local-context";
import {
  SocialSettingsScreen,
  useSocialSettings,
} from "@/components/settings/social-settings-state";

async function requestPermission(session: SocialSessionHandle) {
  if (Platform.OS === "ios")
    return requestSocialNotificationPermission(session);
  if (Platform.OS !== "android") return false;
  if (Number(Platform.Version) < 33) return true;
  return (
    (await PermissionsAndroid.request(
      PermissionsAndroid.PERMISSIONS.POST_NOTIFICATIONS,
    )) === PermissionsAndroid.RESULTS.GRANTED
  );
}

export default function SocialNotificationSettings() {
  const { t } = useTranslation("social");
  const { social } = useLocal();
  const { session, settings, busy, update } = useSocialSettings();
  const focused = useIsFocused();
  const navigation = useNavigation();
  const dialog = useDialog();
  const requesting = useRef<SocialSessionHandle | null>(null);
  const [permissionBusy, setPermissionBusy] = useState(false);
  const enabled = settings?.notification_device_alerts ?? false;

  async function change(next: boolean, save: boolean) {
    if (
      !focused ||
      !session ||
      busy ||
      requesting.current ||
      social.getState().session !== session
    )
      return;
    requesting.current = session;
    setPermissionBusy(true);
    try {
      if (
        save &&
        !(await update({
          kind: "set_notification_device_alerts",
          enabled: next,
        }))
      )
        return;
      if (
        !next ||
        !navigation.isFocused() ||
        social.getState().session !== session
      )
        return;
      if (await requestPermission(session)) {
        const current = social.getState().session;
        if (current === session)
          await socialAction(current, { kind: "retry_notification_delivery" });
      } else if (social.getState().session === session) {
        void dialog.show({
          title: t("alerts.permission"),
          message: t("alerts.permissionDetail"),
          tone: "info",
        });
      }
    } catch {
      if (social.getState().session === session)
        void dialog.show({ title: t("commandUnavailable"), tone: "error" });
    } finally {
      requesting.current = null;
      setPermissionBusy(false);
    }
  }

  return (
    <SocialSettingsScreen title={t("alerts.settings")}>
      <ListGroup>
        <PreferenceToggle
          title={t("alerts.device")}
          value={enabled}
          disabled={busy || permissionBusy}
          icon="bell"
          onChange={(value) => void change(value, true)}
        />
        {enabled && (
          <ListRow
            title={t("alerts.permission")}
            icon="bell"
            disabled={busy || permissionBusy}
            onPress={() => void change(true, false)}
          />
        )}
        <ListRow
          title={t("alerts.system")}
          icon="settings"
          onPress={() => {
            void Linking.openSettings().catch(() =>
              dialog.show({ title: t("alerts.systemFailed"), tone: "error" }),
            );
          }}
        />
      </ListGroup>
      <SettingsDescription>{t("alerts.detail")}</SettingsDescription>
    </SocialSettingsScreen>
  );
}
