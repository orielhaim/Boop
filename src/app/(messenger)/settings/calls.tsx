import { ScreenHeader } from "@/components/navigation/screen-header";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { Platform } from "react-native";
import {
  SettingsDescription,
  ListGroup,
  ListRow,
  PreferenceToggle,
} from "@/components/ui/list-group";
import { Screen } from "@/components/ui/kit";
import { setPreference } from "@/db/queries";
import { namespaces } from "@/i18n";
import { useLocal } from "@/services/local-context";
import { useAppPreferences } from "@/stores/preferences";

export default function CallsAndSounds() {
  const { t } = useTranslation(namespaces);
  const { db } = useLocal();
  const haptics = useAppPreferences((state) => state.haptics);
  const [error, setError] = useState("");

  return (
    <Screen navigationHeader={<ScreenHeader title={t("settings:calls")} />}>
      <ListGroup>
        <ListRow
          title={t("settings:incomingRingtone")}
          value={
            Platform.OS === "android" ? t("settings:deviceDefault") : "Boop"
          }
          icon="speaker"
        />
        <PreferenceToggle
          title={t("settings:haptics")}
          value={haptics}
          onChange={(value) => {
            try {
              setPreference(db, "haptics", value ? "on" : "off");
              useAppPreferences.setState({ haptics: value });
              setError("");
            } catch {
              setError(t("settings:saveHapticsError"));
            }
          }}
        />
      </ListGroup>
      {error && <SettingsDescription>{error}</SettingsDescription>}
    </Screen>
  );
}
