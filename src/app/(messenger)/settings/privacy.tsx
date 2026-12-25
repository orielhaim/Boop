import { ScreenHeader } from "@/components/navigation/screen-header";
import { router } from "expo-router";
import { useState, useSyncExternalStore } from "react";
import { useTranslation } from "react-i18next";
import { BoopLinkRow } from "@/components/ui/boop-link-row";
import Animated, { FadeIn } from "react-native-reanimated";
import { useDialog } from "@/components/ui/dialog";
import {
  ListGroup,
  ListRow,
  PreferenceToggle,
  SettingsDescription,
} from "@/components/ui/list-group";
import { SettingsMenuRow } from "@/components/settings/menu-row";
import { ProfilePhotoPolicyRow } from "@/components/settings/profile-photo-policy-row";
import { Screen } from "@/components/ui/kit";
import { usePrivacy } from "@/components/ui/privacy-actions";
import { linkPreviewPolicies } from "@/core/messaging/link-previews";
import { linkReviewModes } from "@/core/privacy";
import { lockTimeouts } from "@/core/security/app-lock";
import { namespaces } from "@/i18n";
import { useChatsEnabled, useLocal } from "@/services/local-context";
import { useTheme } from "@/theme";

const timeLabels = {
  0: "security:immediately",
  60000: "security:afterMinute",
  300000: "security:afterFive",
  1800000: "security:afterThirty",
} as const;
const showTimeout = FadeIn.duration(150);

export default function Privacy() {
  const { t } = useTranslation(namespaces);
  const dialog = useDialog();
  const { lock, avatars } = useLocal();
  const { reduceMotion } = useTheme();
  const [cleared, setCleared] = useState(false);
  const chatsEnabled = useChatsEnabled();
  const privacy = usePrivacy();
  const selected = privacy.preferences();
  const strict = selected.messages === "initiated";
  const {
    enabled,
    timeout,
    authenticating,
    error: lockError,
  } = useSyncExternalStore(lock.subscribe, lock.getState);
  const everyone = {
    value: "everyone",
    label: t("security:everyone"),
  } as const;
  const contacts = {
    value: "contacts",
    label: t("security:contactsOnly"),
  } as const;
  function save(write: () => void) {
    try {
      write();
    } catch {
      void dialog.show({
        title: t("security:privacyWriteFailed"),
        tone: "error",
      });
    }
  }

  return (
    <Screen navigationHeader={<ScreenHeader title={t("settings:privacy")} />}>
      <ListGroup title={t("security:deviceAccess")}>
        <PreferenceToggle
          title={t("security:appLock")}
          detail={
            authenticating
              ? t("security:authenticating")
              : lockError
                ? t(`security:${lockError}`)
                : enabled
                  ? undefined
                  : t("security:lockHint")
          }
          value={enabled}
          disabled={authenticating}
          icon="lock"
          onChange={(value) => void lock.change(value ? "enable" : "disable")}
        />
        {enabled && (
          <Animated.View entering={reduceMotion ? undefined : showTimeout}>
            <SettingsMenuRow
              icon="time"
              title={t("security:lockAfter")}
              value={timeout}
              options={lockTimeouts.map((value) => ({
                value,
                label: t(timeLabels[value]),
              }))}
              disabled={authenticating}
              onChange={(value) => {
                try {
                  lock.setTimeout(value);
                } catch {
                  void dialog.show({
                    title: t("security:saveTimeoutError"),
                    tone: "error",
                  });
                }
              }}
            />
          </Animated.View>
        )}
        <ListRow
          title={t("security:permissions")}
          icon="settings"
          onPress={() => router.push("/settings/privacy/permissions")}
        />
      </ListGroup>
      <ListGroup title={t("security:contactAccess")}>
        <ListRow
          title={t("security:incomingCalls")}
          icon="phone"
          value={t(
            selected.calls === "everyone"
              ? "security:everyone"
              : selected.calls === "contacts"
                ? "security:contactsOnly"
                : "security:nobody",
          )}
          onPress={() => router.push("/settings/calls")}
        />
        <SettingsMenuRow
          icon="chat"
          title={t("security:whoCanMessage")}
          value={selected.messages}
          options={[
            everyone,
            contacts,
            { value: "initiated", label: t("security:initiatedOnly") },
          ]}
          disabled={!chatsEnabled}
          onChange={(value) => save(() => privacy.set("messages", value))}
        />
        <PreferenceToggle
          icon="invitations"
          title={t("security:messageRequests")}
          detail={t(
            strict ? "security:strictRequests" : "security:requestsHelp",
          )}
          disabled={!chatsEnabled || strict}
          value={selected.requests}
          onChange={(value) => save(() => privacy.set("requests", value))}
        />
        <ListRow
          title={t("security:blockedUsers")}
          icon="eyeOff"
          onPress={() => router.push("/settings/privacy/blocked")}
        />
      </ListGroup>
      <ListGroup>
        <SettingsMenuRow
          icon="link"
          title={t("settings:linkSecurity")}
          detail={t("settings:linkReviewHelp")}
          value={selected.linkReview}
          options={linkReviewModes.map((value) => ({
            value,
            label: t(`settings:linkReview_${value}`),
          }))}
          onChange={(value) => save(() => privacy.set("linkReview", value))}
        />
        <SettingsMenuRow
          icon="compass"
          title={t("settings:linkPreviews")}
          value={selected.linkPreviews}
          options={linkPreviewPolicies.map((value) => ({
            value,
            label: t(`settings:linkPreview_${value}`),
          }))}
          onChange={(value) => save(() => privacy.set("linkPreviews", value))}
        />
      </ListGroup>
      <SettingsDescription>
        {t(`settings:linkPreviewHelp_${selected.linkPreviews}`)}{" "}
        {t("settings:linkPreviewPrivacy")}
      </SettingsDescription>
      <ListGroup title={t("settings:profilePhotos")}>
        <ProfilePhotoPolicyRow
          title={t("settings:photoPolicy")}
          icon="person"
          value={selected.profilePhotos}
          onChange={(value) =>
            save(() => {
              privacy.set("profilePhotos", value);
              setCleared(false);
            })
          }
        />
        <ListRow
          title={t("settings:photoClear")}
          detail={cleared ? t("settings:photoCleared") : undefined}
          icon={cleared ? "checkCircle" : "trash"}
          showChevron={false}
          onPress={() =>
            save(() => {
              avatars.clear();
              setCleared(true);
            })
          }
        />
      </ListGroup>
      <SettingsDescription>{t("settings:photoPolicyHelp")}</SettingsDescription>
      <ListGroup>
        <PreferenceToggle
          icon="poll"
          title={t("security:telemetry")}
          detail={t("security:telemetryHelp")}
          value={false}
          onChange={(enabled) => {
            if (enabled) {
              void dialog.show({
                title: t("security:telemetry"),
                message: t("security:telemetryDeclined"),
                tone: "info",
              });
            }
          }}
        />
        <BoopLinkRow page="privacy" />
      </ListGroup>
    </Screen>
  );
}
