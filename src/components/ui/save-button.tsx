// Adapted from Reacticx Save Button (MIT).
import { useEffect, useRef, useState, type ReactNode } from "react";
import { Pressable, Text, View } from "react-native";
import { StyleSheet } from "react-native-unistyles";
import Animated, { FadeIn } from "react-native-reanimated";
import { MorphLoader } from "@/components/ui/organisms/morph-loader";
import { useTranslation } from "react-i18next";
import { Icon, tapFeedback } from "@/components/ui/kit";
import { space, useTheme } from "@/theme";

type SavePhase = "idle" | "loading" | "saved" | "failed";

export function SaveButton({
  label,
  savedLabel,
  savedDecoration,
  onSave,
  onSaved,
  disabled = false,
  visible = true,
  size = "md",
}: {
  label: string;
  savedLabel?: string;
  savedDecoration?: ReactNode;
  onSave: () => boolean | Promise<boolean>;
  onSaved?: () => void;
  disabled?: boolean;
  visible?: boolean;
  size?: "sm" | "md";
}) {
  const { t } = useTranslation("common");
  const saved = savedLabel ?? t("saved");
  const failed = t("saveFailed");
  const [phase, setPhase] = useState<SavePhase>("idle");
  const mounted = useRef(false);
  const pending = useRef(false);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      clearTimeout(timer.current);
    };
  }, []);

  function idle() {
    pending.current = false;
    setPhase("idle");
  }

  async function save() {
    if (disabled || pending.current) return;
    pending.current = true;
    setPhase("loading");
    const started = Date.now();
    let success = false;
    try {
      success = await onSave();
    } catch {
      success = false;
    }
    if (!mounted.current) return;
    const finish = () => {
      setPhase(success ? "saved" : "failed");
      timer.current = setTimeout(() => {
        idle();
        if (success) onSaved?.();
      }, 1100);
    };
    timer.current = setTimeout(
      finish,
      Math.max(0, 330 - (Date.now() - started)),
    );
  }

  if (!visible && phase === "idle") return null;
  const unavailable = disabled || phase !== "idle";
  const text = phase === "saved" ? saved : phase === "failed" ? failed : label;
  const reservedText = [label, saved, failed].reduce((a, b) =>
    a.length >= b.length ? a : b,
  );
  return (
    <SaveButtonControl
      label={text}
      phase={phase}
      size={size}
      reservedText={reservedText}
      accessibilityLabel={phase === "loading" ? t("saving") : text}
      disabled={unavailable}
      savedDecoration={savedDecoration}
      onPress={() => void save()}
    />
  );
}

// For operations whose lifecycle outlives the button (e.g. native delivery),
// let the owner drive the same animation, label and accessible busy state.
export function SaveButtonControl({
  label,
  phase,
  accessibilityLabel,
  onPress,
  disabled = false,
  size = "sm",
  reservedText,
  savedDecoration,
}: {
  label: string;
  phase: SavePhase;
  accessibilityLabel: string;
  onPress: () => void;
  disabled?: boolean;
  size?: "sm" | "md";
  reservedText?: string;
  savedDecoration?: ReactNode;
}) {
  const { colors, reduceMotion } = useTheme();
  const height = size === "sm" ? 44 : 52;
  const busy = phase === "loading";
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={accessibilityLabel}
      accessibilityLiveRegion="polite"
      accessibilityState={{ busy, disabled }}
      disabled={disabled}
      onPress={() => {
        tapFeedback();
        onPress();
      }}
      style={[
        styles.button,
        {
          minHeight: height,
          minWidth: size === "sm" ? 80 : 96,
          backgroundColor: colors.selected,
        },
        disabled && phase === "idle" && styles.disabled,
      ]}
    >
      <Text
        accessibilityElementsHidden
        importantForAccessibility="no-hide-descendants"
        style={[styles.label, styles.measure, !!reservedText && styles.extra]}
      >
        {reservedText ?? label}
      </Text>
      {phase === "saved" && !reduceMotion && savedDecoration && (
        <View pointerEvents="none" style={styles.decoration}>
          {savedDecoration}
        </View>
      )}
      <View pointerEvents="none" style={styles.content}>
        <Animated.View
          key={phase}
          entering={reduceMotion ? undefined : FadeIn.duration(140)}
          style={styles.status}
        >
          {busy ? (
            <MorphLoader size={22} />
          ) : (
            <>
              {phase === "saved" && (
                <Icon name="check" size={16} color={colors.accent} />
              )}
              {phase === "failed" && (
                <Icon name="close" size={16} color={colors.danger} />
              )}
              <Text
                style={[
                  styles.label,
                  {
                    color: phase === "failed" ? colors.danger : colors.text,
                    flexShrink: 1,
                  },
                ]}
              >
                {label}
              </Text>
            </>
          )}
        </Animated.View>
      </View>
    </Pressable>
  );
}

const styles = StyleSheet.create({
  button: {
    position: "relative",
    justifyContent: "center",
    flexShrink: 1,
    borderRadius: 999,
  },
  disabled: { opacity: 0.45 },
  decoration: {
    ...StyleSheet.absoluteFill,
    borderRadius: 999,
    overflow: "hidden",
  },
  measure: {
    opacity: 0,
    paddingHorizontal: space.md,
    paddingVertical: space.xs,
  },
  extra: { paddingEnd: space.md + 19 + space.xs },
  content: {
    ...StyleSheet.absoluteFill,
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "center",
    gap: space.xs,
    paddingHorizontal: space.md,
  },
  status: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "center",
    gap: space.xs,
  },
  label: { fontSize: 14, fontWeight: "600", textAlign: "center" },
});
