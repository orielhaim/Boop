import { LinearGradient } from "expo-linear-gradient";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { Pressable, View } from "react-native";
import { StyleSheet } from "react-native-unistyles";
import { Ink, Section, tapFeedback } from "@/components/ui/kit";
import { ChoiceMark, SettingsDescription } from "@/components/ui/list-group";
import { setPreference } from "@/db/queries";
import { useLocal } from "@/services/local-context";
import {
  favoritesDisplayKey,
  favoritesDisplays,
  useAppPreferences,
} from "@/stores/preferences";
import { avatarGradients } from "@/theme/tokens";

const faces = [avatarGradients[2], avatarGradients[6], avatarGradients[3]];

// Show the shape of the two directories without loading a single contact.
function Preview({ carousel }: { carousel: boolean }) {
  return (
    <View
      style={[styles.preview, carousel && styles.carousel]}
      pointerEvents="none"
    >
      {faces.map((colors, index) => (
        <View key={colors[0]} style={carousel ? styles.tile : styles.row}>
          <LinearGradient
            colors={colors}
            style={[styles.avatar, carousel && styles.large]}
          />
          <View
            style={[
              styles.line,
              carousel && styles.short,
              !carousel && index === 1 && styles.medium,
            ]}
          />
        </View>
      ))}
    </View>
  );
}

export function FavoritesPreference() {
  const { t } = useTranslation("settings");
  const { db } = useLocal();
  const selected = useAppPreferences((state) => state.favoritesDisplay);
  const [failed, setFailed] = useState(false);
  return (
    <View style={styles.group}>
      <Section>{t("favoritesDisplay")}</Section>
      <View accessibilityRole="radiogroup" style={styles.options}>
        {favoritesDisplays.map((value) => {
          const checked = value === selected;
          const carousel = value === "cool";
          const label = t(carousel ? "favoritesCarousel" : "favoritesList");
          return (
            <Pressable
              key={value}
              accessibilityRole="radio"
              accessibilityLabel={label}
              accessibilityState={{ checked }}
              style={({ pressed }) => [
                styles.choice,
                checked && styles.selected,
                pressed && styles.pressed,
              ]}
              onPress={() => {
                if (checked) return;
                tapFeedback();
                try {
                  setPreference(db, favoritesDisplayKey, value);
                  useAppPreferences.setState({ favoritesDisplay: value });
                  setFailed(false);
                } catch {
                  setFailed(true);
                }
              }}
            >
              <Preview carousel={carousel} />
              <View style={styles.label}>
                <Ink kind="control" style={styles.name}>
                  {label}
                </Ink>
                <ChoiceMark checkbox={false} checked={checked} />
              </View>
            </Pressable>
          );
        })}
      </View>
      {failed && (
        <SettingsDescription>
          {t("favoritesDisplaySaveError")}
        </SettingsDescription>
      )}
    </View>
  );
}

const styles = StyleSheet.create(({ space, colors, radius }) => ({
  group: { gap: space.sm },
  options: { flexDirection: "row", flexWrap: "wrap", gap: space.md },
  choice: {
    flexGrow: 1,
    flexBasis: 130,
    alignItems: "center",
    backgroundColor: colors.grouped,
    borderRadius: radius.group,
    padding: space.md,
    borderWidth: 1.5,
    borderColor: "transparent",
    gap: space.sm,
  },
  pressed: { opacity: 0.75 },
  selected: { borderColor: colors.accent },
  preview: {
    width: 104,
    maxWidth: "100%",
    gap: space.xs,
    height: 76,
    justifyContent: "center",
  },
  carousel: { flexDirection: "row", alignItems: "center", gap: space.sm },
  tile: { alignItems: "center", gap: space.sm },
  row: { flexDirection: "row", alignItems: "center", gap: space.sm },
  avatar: { width: 18, height: 18, borderRadius: radius.round },
  large: { width: 26, height: 26 },
  line: {
    backgroundColor: colors.selected,
    width: 68,
    height: 5,
    borderRadius: radius.round,
  },
  short: { width: 22 },
  medium: { width: 52 },
  label: {
    flexDirection: "row",
    alignItems: "center",
    alignSelf: "stretch",
    gap: space.sm,
  },
  name: { flex: 1 },
}));
