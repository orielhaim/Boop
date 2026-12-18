import { useEffect, useRef, type ComponentRef } from "react";
import { useTranslation } from "react-i18next";
import { Pressable, View } from "react-native";
import Animated, {
  FadeIn,
  useAnimatedStyle,
  useSharedValue,
  withTiming,
} from "react-native-reanimated";
import { StyleSheet } from "react-native-unistyles";
import { GlassInput } from "@/components/glassyui/glass-input";
import { ChoiceMark } from "./list-group";
import { Icon, Ink, tapFeedback } from "./kit";
import { directionFor, resolveLanguage } from "@/i18n";
import { useTheme } from "@/theme";

const reveal = FadeIn.duration(160);

export function PollChoices({
  choices,
  onChange,
  disabled,
  maxChoices,
  maxLength,
}: {
  choices: readonly string[];
  onChange: (value: string[]) => void;
  disabled: boolean;
  maxChoices: number;
  maxLength: number;
}) {
  const { t } = useTranslation("common");
  const { colors, reduceMotion } = useTheme();
  const inputs = useRef<(ComponentRef<typeof GlassInput> | null)[]>([]);
  const focusNew = useRef(false);
  const canAdd = choices.length < maxChoices && !disabled;
  function add() {
    if (!canAdd) return;
    focusNew.current = true;
    onChange([...choices, ""]);
  }
  return (
    <View style={styles.choices}>
      {choices.map((choice, index) => {
        const label = t("pollChoice", { number: index + 1 });
        return (
          <Animated.View
            key={index}
            entering={index >= 2 && !reduceMotion ? reveal : undefined}
            onLayout={() => {
              if (index === choices.length - 1 && focusNew.current) {
                focusNew.current = false;
                inputs.current[index]?.focus();
              }
            }}
          >
            <GlassInput
              compact
              ref={(field) => {
                inputs.current[index] = field;
              }}
              editable={!disabled}
              leading={
                <Ink kind="control" muted>
                  {index + 1}
                </Ink>
              }
              accessibilityLabel={label}
              placeholder={t("choicePrompt")}
              value={choice}
              maxLength={maxLength}
              returnKeyType={
                index + 1 < choices.length || canAdd ? "next" : "done"
              }
              submitBehavior={
                index + 1 < choices.length || canAdd
                  ? "submit"
                  : "blurAndSubmit"
              }
              onSubmitEditing={() => {
                if (index + 1 < choices.length)
                  inputs.current[index + 1]?.focus();
                else if (choice.trim()) add();
              }}
              onChangeText={(value) =>
                onChange(choices.map((item, i) => (i === index ? value : item)))
              }
              endAction={
                choices.length > 2 && (
                  <Pressable
                    accessibilityRole="button"
                    accessibilityLabel={t("removeChoice", {
                      number: index + 1,
                    })}
                    disabled={disabled}
                    onPress={() => {
                      tapFeedback();
                      onChange(choices.filter((_, i) => i !== index));
                    }}
                    style={({ pressed }) => [
                      styles.remove,
                      pressed && styles.pressed,
                    ]}
                  >
                    <Icon name="close" color={colors.muted} size={17} />
                  </Pressable>
                )
              }
            />
          </Animated.View>
        );
      })}
      {choices.length < maxChoices && (
        <Pressable
          accessibilityRole="button"
          accessibilityState={{ disabled }}
          disabled={disabled}
          onPress={() => {
            tapFeedback();
            add();
          }}
          style={({ pressed }) => [styles.add, pressed && styles.pressed]}
        >
          <Icon name="add" size={19} />
          <Ink kind="control" style={styles.action}>
            {t("addChoice")}
          </Ink>
        </Pressable>
      )}
    </View>
  );
}

export function PollOption({
  title,
  votes,
  share,
  selected,
  multiple,
  disabled,
  onPress,
}: {
  title: string;
  votes: string;
  share: number;
  selected: boolean;
  multiple: boolean;
  disabled: boolean;
  onPress: () => void;
}) {
  const { reduceMotion } = useTheme();
  const { i18n } = useTranslation();
  const rtl = directionFor(resolveLanguage(i18n.resolvedLanguage)) === "rtl";
  const amount = Math.max(0, Math.min(1, share));
  const progress = useSharedValue(amount);
  useEffect(() => {
    progress.set(reduceMotion ? amount : withTiming(amount, { duration: 220 }));
  }, [amount, progress, reduceMotion]);
  const fill = useAnimatedStyle(() => ({
    transform: [{ scaleX: progress.get() }],
  }));
  return (
    <Pressable
      accessibilityRole={multiple ? "checkbox" : "radio"}
      accessibilityState={{ checked: selected, disabled }}
      disabled={disabled}
      onPress={() => {
        tapFeedback();
        onPress();
      }}
      style={({ pressed }) => [
        styles.option,
        selected && styles.chosen,
        pressed && styles.pressed,
      ]}
    >
      <Animated.View
        pointerEvents="none"
        style={[styles.fill, { transformOrigin: rtl ? "right" : "left" }, fill]}
      />
      <ChoiceMark checked={selected} checkbox={multiple} />
      <Ink kind="label" style={styles.choiceTitle}>
        {title}
      </Ink>
      <Ink kind="caption" muted style={styles.votes}>
        {votes}
      </Ink>
    </Pressable>
  );
}

const styles = StyleSheet.create(({ colors, space, radius }) => ({
  choices: { gap: space.sm },
  add: {
    flexDirection: "row",
    gap: space.sm,
    alignItems: "center",
    minHeight: 48,
    paddingHorizontal: space.md,
    borderRadius: radius.control,
  },
  action: { color: colors.accent },
  remove: {
    width: 44,
    height: 44,
    alignItems: "center",
    justifyContent: "center",
    borderRadius: radius.round,
  },
  pressed: { opacity: 0.72 },
  option: {
    minHeight: 48,
    overflow: "hidden",
    flexDirection: "row",
    gap: space.sm,
    alignItems: "center",
    padding: space.sm,
    borderRadius: radius.control,
    backgroundColor: colors.grouped,
    borderColor: colors.line,
    borderWidth: 1,
  },
  chosen: { borderColor: colors.accent },
  fill: {
    ...StyleSheet.absoluteFillObject,
    backgroundColor: colors.accent + "1C",
  },
  choiceTitle: { flex: 1 },
  votes: { maxWidth: "38%", fontVariant: ["tabular-nums"] },
}));
