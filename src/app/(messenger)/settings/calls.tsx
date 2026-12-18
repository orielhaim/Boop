import { router } from "expo-router";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { Platform, View } from "react-native";
import { CallSignalArtwork } from "@/components/calls/call-signal-artwork";
import { ScreenHeader } from "@/components/navigation/screen-header";
import { SettingsMenuRow } from "@/components/settings/menu-row";
import { useDialog } from "@/components/ui/dialog";
import { Avatar, Screen, tapFeedback } from "@/components/ui/kit";
import {
  ListGroup,
  ListRow,
  PreferenceToggle,
  SettingsDescription,
} from "@/components/ui/list-group";
import { usePrivacy } from "@/components/ui/privacy-actions";
import { nameOrAddress, useContacts } from "@/db/contacts";
import { setPreference } from "@/db/queries";
import { namespaces } from "@/i18n";
import { useLocal } from "@/services/local-context";
import { useAppPreferences } from "@/stores/preferences";

export default function CallsAndSounds() {
  const { t } = useTranslation(namespaces);
  const { db } = useLocal();
  const dialog = useDialog();
  const privacy = usePrivacy();
  const approved = useContacts().filter(
    (contact) => contact.allowIncomingVideo,
  );
  const haptics = useAppPreferences((state) => state.haptics);
  const [error, setError] = useState("");

  return (
    <Screen
      compact
      navigationHeader={<ScreenHeader title={t("settings:calls")} />}
    >
      <View
        importantForAccessibility="no-hide-descendants"
        accessibilityElementsHidden
        style={{ alignItems: "center" }}
      >
        <CallSignalArtwork feedback={haptics} />
      </View>
      <ListGroup>
        <ListRow
          title={t("settings:incomingRingtone")}
          value={
            Platform.OS === "android" ? t("settings:deviceDefault") : "Boop"
          }
          icon="speaker"
        />
        <PreferenceToggle
          icon="mobileDevice"
          title={t("settings:haptics")}
          value={haptics}
          onChange={(value) => {
            try {
              setPreference(db, "haptics", value ? "on" : "off");
              useAppPreferences.setState({ haptics: value });
              if (value) tapFeedback();
              setError("");
            } catch {
              setError(t("settings:saveHapticsError"));
            }
          }}
        />
      </ListGroup>
      {error && <SettingsDescription>{error}</SettingsDescription>}
      <ListGroup title={t("security:incomingCalls")}>
        <SettingsMenuRow
          icon="phone"
          title={t("security:whoCanCall")}
          value={privacy.preferences().calls}
          options={[
            { value: "everyone", label: t("security:everyone") },
            { value: "contacts", label: t("security:contactsOnly") },
            { value: "nobody", label: t("security:nobody") },
          ]}
          onChange={(value) => {
            try {
              privacy.set("calls", value);
            } catch {
              void dialog.show({
                title: t("security:privacyWriteFailed"),
                tone: "error",
              });
            }
          }}
        />
      </ListGroup>
      <ListGroup title={t("security:videoAllowlist")}>
        {approved.length ? (
          approved.map((contact) => {
            const name = nameOrAddress(contact.name, contact.publicKey);
            return (
              <ListRow
                key={contact.publicKey}
                title={name}
                leading={
                  <Avatar
                    name={name}
                    publicKey={contact.publicKey}
                    autoLoad={false}
                  />
                }
                onPress={() =>
                  router.push({
                    pathname: "/person/[key]",
                    params: { key: contact.publicKey },
                  })
                }
              />
            );
          })
        ) : (
          <ListRow
            icon="cameraOff"
            title={t("security:noApproved")}
            detail={t("security:videoApprovalHint")}
            detailLines={0}
          />
        )}
      </ListGroup>
    </Screen>
  );
}
