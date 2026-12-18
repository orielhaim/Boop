import { ScreenHeader } from "@/components/navigation/screen-header";
import { Slider } from "@expo/ui/community/slider";
import { useFocusEffect } from "expo-router";
import { LinearGradient } from "expo-linear-gradient";
import {
  lazy,
  Suspense,
  useCallback,
  useEffect,
  useMemo,
  useSyncExternalStore,
} from "react";
import { useTranslation } from "react-i18next";
import { AppState, Pressable, View } from "react-native";
import { StyleSheet } from "react-native-unistyles";
import {
  conversationMaterials,
  messagePresentation,
} from "@/components/messages/appearance";
import {
  SettingsDescription,
  ListGroup,
  PreferenceToggle,
} from "@/components/ui/list-group";
import { FavoritesPreference } from "@/components/settings/favorites-preference";
import { ThemePreference } from "@/components/settings/theme-preference";
import { Icon, Ink, Screen, tapFeedback } from "@/components/ui/kit";
import {
  chatPalettes,
  type ChatPalette,
  chatPresentationControls,
} from "@/core/marmot/chat-preferences";
import { namespaces } from "@/i18n";
import { useChatPresentation, useLocal } from "@/services/local-context";
import { space, spring, useTheme } from "@/theme";
import { NumberFlow } from "@/components/ui/molecules/number-flow";
import { ConversationBackdrop } from "@/components/messages/backdrop";
import Animated, {
  useAnimatedStyle,
  useSharedValue,
  withSpring,
} from "react-native-reanimated";

const controls = [
  { key: "textSize", label: "settings:messageTextSize" },
  { key: "rounding", label: "settings:messageRounding" },
] as const;

const DesignLab = __DEV__
  ? lazy(() => import("@/components/ui/design-lab"))
  : null;

export default function AppearanceSettings() {
  const { t, i18n } = useTranslation(namespaces);
  const { colors, theme, reduceMotion, reduceTransparency } = useTheme();
  const { chatPreferences } = useLocal();
  const presentation = useChatPresentation();
  const saveFailed = useSyncExternalStore(
    chatPreferences.subscribePresentation,
    chatPreferences.presentationSaveFailed,
  );
  const material = conversationMaterials[theme][presentation.palette];
  const message = messagePresentation(presentation);
  const corners = { borderRadius: message.radii.bubble };
  const number = useMemo(
    () => new Intl.NumberFormat(i18n.language),
    [i18n.language],
  );

  const flushPresentation = useCallback(
    () => chatPreferences.flushPresentation(),
    [chatPreferences],
  );
  useFocusEffect(
    useCallback(
      () => () => {
        flushPresentation();
      },
      [flushPresentation],
    ),
  );
  useEffect(() => {
    const subscription = AppState.addEventListener("change", () => {
      flushPresentation();
    });
    return () => subscription.remove();
  }, [flushPresentation]);

  return (
    <Screen
      compact
      navigationHeader={<ScreenHeader title={t("settings:appearance")} />}
    >
      <ThemePreference />
      <ListGroup title={t("common:chats")}>
        <View
          style={styles.preview}
          accessibilityElementsHidden
          importantForAccessibility="no-hide-descendants"
        >
          <ConversationBackdrop
            material={material}
            contours={presentation.contours && !reduceTransparency}
          />
          <View
            style={[
              styles.bubble,
              styles.incoming,
              corners,
              { backgroundColor: material.incoming },
            ]}
          >
            <Ink style={message.text}>{t("settings:chatPreviewIncoming")}</Ink>
          </View>
          <LinearGradient
            colors={material.outgoing}
            style={[styles.bubble, styles.outgoing, corners]}
          >
            <Ink style={[message.text, { color: colors.outgoingInk }]}>
              {t("settings:chatPreviewOutgoing")}
            </Ink>
          </LinearGradient>
        </View>
        <View style={styles.palette}>
          <View style={styles.label}>
            <Ink kind="label" style={styles.title}>
              {t("settings:chatColor")}
            </Ink>
            <Ink kind="caption" muted>
              {t(`settings:palette.${presentation.palette}`)}
            </Ink>
          </View>
          <View style={styles.swatches} accessibilityRole="radiogroup">
            {chatPalettes.map((palette) => (
              <Swatch
                key={palette}
                palette={palette}
                selected={presentation.palette === palette}
                onPress={() =>
                  chatPreferences.setPresentation("palette", palette)
                }
              />
            ))}
          </View>
        </View>

        {controls.map(({ key, label }) => {
          const { min, max, step } = chatPresentationControls[key];
          return (
            <View key={key} style={styles.control}>
              <View style={styles.label}>
                <Ink kind="label" style={styles.title}>
                  {t(label)}
                </Ink>
                <View
                  accessible
                  accessibilityLabel={number.format(presentation[key])}
                  style={styles.value}
                >
                  {reduceMotion ? (
                    <Ink kind="control">{number.format(presentation[key])}</Ink>
                  ) : (
                    <NumberFlow
                      value={presentation[key]}
                      format={number}
                      color={colors.accent}
                      fontSize={15}
                    />
                  )}
                </View>
              </View>
              <View
                onTouchEnd={flushPresentation}
                onTouchCancel={flushPresentation}
              >
                <Slider
                  accessibilityLabel={t(label)}
                  minimumValue={min}
                  maximumValue={max}
                  step={step}
                  value={presentation[key]}
                  minimumTrackTintColor={colors.accent}
                  maximumTrackTintColor={colors.selected}
                  thumbTintColor={colors.accent}
                  onValueChange={(value) =>
                    chatPreferences.setPresentation(key, value)
                  }
                />
              </View>
            </View>
          );
        })}
        <PreferenceToggle
          icon="palette"
          title={t("settings:contours")}
          value={presentation.contours}
          disabled={reduceTransparency}
          onChange={(value) =>
            chatPreferences.setPresentation("contours", value)
          }
        />
      </ListGroup>
      {saveFailed && (
        <SettingsDescription>
          {t("settings:chatAppearanceSaveError")}
        </SettingsDescription>
      )}
      <FavoritesPreference />
      {DesignLab && (
        <Suspense fallback={null}>
          <DesignLab />
        </Suspense>
      )}
    </Screen>
  );
}

function Swatch({
  palette,
  selected,
  onPress,
}: {
  palette: ChatPalette;
  selected: boolean;
  onPress: () => void;
}) {
  const { t } = useTranslation("settings");
  const { colors, theme, reduceMotion } = useTheme();
  const { outgoing } = conversationMaterials[theme][palette];
  const progress = useSharedValue(Number(selected));
  useEffect(() => {
    progress.set(
      reduceMotion ? Number(selected) : withSpring(Number(selected), spring),
    );
  }, [progress, reduceMotion, selected]);
  const check = useAnimatedStyle(() => ({
    opacity: progress.get(),
    transform: [{ scale: 0.7 + 0.3 * progress.get() }],
  }));
  const fill = useAnimatedStyle(() => ({
    transform: [{ scale: 1 - progress.get() * 0.18 }],
  }));
  return (
    <Pressable
      accessibilityRole="radio"
      accessibilityLabel={t(`palette.${palette}`)}
      accessibilityState={{ checked: selected }}
      onPress={() => {
        if (!selected) {
          tapFeedback();
          onPress();
        }
      }}
      style={({ pressed }) => [styles.hit, pressed && styles.pressed]}
    >
      <View
        style={[
          styles.ring,
          { borderColor: selected ? colors.accent : "transparent" },
        ]}
      >
        <Animated.View style={fill}>
          <LinearGradient
            colors={outgoing}
            start={{ x: 0, y: 0 }}
            end={{ x: 1, y: 1 }}
            style={styles.disc}
          >
            <Animated.View style={check}>
              <Icon
                name="check"
                weight="bold"
                size={21}
                color={colors.outgoingInk}
              />
            </Animated.View>
          </LinearGradient>
        </Animated.View>
      </View>
    </Pressable>
  );
}

const styles = StyleSheet.create(({ colors, radius }) => ({
  preview: {
    overflow: "hidden",
    gap: space.sm,
    padding: space.lg,
  },
  bubble: {
    maxWidth: "89%",
    paddingHorizontal: space.md,
    paddingVertical: space.sm,
  },
  incoming: { alignSelf: "flex-start" },
  outgoing: { alignSelf: "flex-end" },
  control: {
    paddingHorizontal: space.lg,
    paddingTop: space.md,
    paddingBottom: space.xs,
  },
  label: { flexDirection: "row", alignItems: "center", gap: space.md },
  title: { flex: 1 },
  value: {
    backgroundColor: colors.selected,
    minWidth: 40,
    paddingVertical: 2,
    paddingHorizontal: space.sm,
    alignItems: "center",
    borderRadius: radius.round,
  },
  palette: {
    paddingHorizontal: space.lg,
    paddingTop: space.md,
    paddingBottom: space.sm,
    gap: space.sm,
  },
  swatches: {
    flexDirection: "row",
    flexWrap: "wrap",
    justifyContent: "space-between",
  },
  hit: {
    alignItems: "center",
    justifyContent: "center",
    width: 48,
    height: 48,
  },
  pressed: { opacity: 0.75 },
  ring: {
    alignItems: "center",
    justifyContent: "center",
    borderWidth: 2,
    width: 44,
    height: 44,
    borderRadius: 22,
  },
  disc: {
    alignItems: "center",
    justifyContent: "center",
    width: 40,
    height: 40,
    borderRadius: 20,
  },
}));
