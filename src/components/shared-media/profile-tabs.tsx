import { useTranslation } from "react-i18next";
import { Pressable, View } from "react-native";
import Animated, {
  type SharedValue,
  useAnimatedStyle,
  useSharedValue,
} from "react-native-reanimated";
import { StyleSheet } from "react-native-unistyles";
import { Ink, tapFeedback } from "@/components/ui/kit";
import { directionFor, resolveLanguage } from "@/i18n";

export type ProfileTab<Key extends string = string> = {
  key: Key;
  label: string;
};

export function ProfileTabs<Key extends string>({
  tabs,
  value,
  position,
  onChange,
  underline = false,
}: {
  tabs: readonly ProfileTab<Key>[];
  value: Key;
  position: SharedValue<number>;
  onChange: (value: Key) => void;
  underline?: boolean;
}) {
  const { i18n } = useTranslation();
  const rtl = directionFor(resolveLanguage(i18n.resolvedLanguage)) === "rtl";
  const width = useSharedValue(0);
  const count = Math.max(1, tabs.length);
  const shift = useAnimatedStyle(() => ({
    width: width.get() / count,
    transform: [
      { translateX: (position.get() * (rtl ? -1 : 1) * width.get()) / count },
    ],
  }));
  return (
    <View
      style={[
        styles.tabs,
        underline && styles.underlineTabs,
        { direction: rtl ? "rtl" : "ltr" },
      ]}
    >
      <View
        accessibilityRole="tablist"
        style={styles.track}
        onLayout={({ nativeEvent }) => width.set(nativeEvent.layout.width)}
      >
        <Animated.View pointerEvents="none" style={[styles.selection, shift]}>
          <View style={underline ? styles.indicator : styles.pill} />
        </Animated.View>
        {tabs.map((tab) => {
          const selected = tab.key === value;
          return (
            <Pressable
              key={tab.key}
              accessibilityRole="tab"
              accessibilityState={{ selected }}
              accessibilityLabel={tab.label}
              onPress={() => {
                if (selected) return;
                tapFeedback();
                onChange(tab.key);
              }}
              style={({ pressed }) => [styles.tab, pressed && styles.pressed]}
            >
              <Ink
                kind="label"
                muted={!selected}
                numberOfLines={2}
                style={[
                  styles.label,
                  underline && selected && styles.underlineLabel,
                ]}
              >
                {tab.label}
              </Ink>
            </Pressable>
          );
        })}
      </View>
    </View>
  );
}

const styles = StyleSheet.create(({ colors, space, radius }) => ({
  tabs: {
    paddingHorizontal: space.lg,
    paddingVertical: space.xs,
    backgroundColor: colors.background,
  },
  track: { flexDirection: "row", alignItems: "stretch" },
  tab: {
    flex: 1,
    minWidth: 0,
    minHeight: 48,
    alignItems: "center",
    justifyContent: "center",
    paddingHorizontal: space.xs,
    paddingVertical: space.sm,
  },
  label: { textAlign: "center" },
  pressed: { opacity: 0.66 },
  selection: {
    position: "absolute",
    start: 0,
    top: 0,
    bottom: 0,
    alignItems: "center",
    justifyContent: "flex-end",
  },
  pill: {
    ...StyleSheet.absoluteFillObject,
    top: space.xs,
    bottom: space.xs,
    borderRadius: radius.round,
    backgroundColor: colors.selected,
  },
  underlineTabs: {
    paddingVertical: 0,
    borderBottomWidth: StyleSheet.hairlineWidth,
    borderBottomColor: colors.line,
  },
  underlineLabel: { color: colors.accent, fontWeight: "700" },
  indicator: {
    width: 32,
    height: 3,
    borderRadius: 2,
    backgroundColor: colors.accent,
  },
}));
