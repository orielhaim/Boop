import { useIsFocused, useNavigation } from "expo-router";
import { useEffect, useState } from "react";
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
import { useSocialSession } from "./use-window";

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

export function SocialNotificationSettings() {
  const { t } = useTranslation("social");
  const { social } = useLocal();
  const { session } = useSocialSession();
  const focused = useIsFocused();
  const navigation = useNavigation();
  const dialog = useDialog();
  const [preference, setPreference] = useState<{
    session: SocialSessionHandle;
    enabled: boolean;
  }>();
  const [busy, setBusy] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const [failedSession, setFailedSession] = useState<SocialSessionHandle>();
  const enabled =
    preference?.session === session ? preference?.enabled : undefined;

  useEffect(() => {
    if (!session || !focused) return;
    const abort = new AbortController();
    void socialAction(
      session,
      { kind: "notification_device_alerts" },
      abort.signal,
    )
      .then((enabled) => {
        if (abort.signal.aborted) return;
        setPreference({ session, enabled });
        setFailedSession(undefined);
      })
      .catch(() => {
        if (!abort.signal.aborted) setFailedSession(session);
      });
    return () => abort.abort();
  }, [session, focused, attempt]);

  async function change(next: boolean, save: boolean) {
    if (!focused || !session || busy || social.getState().session !== session)
      return;
    setBusy(true);
    try {
      if (save) {
        const enabled = await socialAction(session, {
          kind: "set_notification_device_alerts",
          enabled: next,
        });
        if (social.getState().session !== session) return;
        setPreference({ session, enabled });
      }
      if (!next || !navigation.isFocused()) return;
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
      setBusy(false);
    }
  }

  return (
    <>
      <ListGroup>
        <PreferenceToggle
          title={t("alerts.device")}
          value={enabled ?? false}
          disabled={busy || enabled === undefined}
          icon="bell"
          onChange={(value) => void change(value, true)}
        />
        {session && failedSession === session && enabled === undefined && (
          <ListRow
            title={t("retry")}
            icon="refresh"
            onPress={() => setAttempt((value) => value + 1)}
          />
        )}
        {enabled && (
          <ListRow
            title={t("alerts.permission")}
            icon="bell"
            disabled={busy}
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
    </>
  );
}
