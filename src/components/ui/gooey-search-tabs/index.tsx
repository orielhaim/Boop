import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ComponentRef,
} from "react";
import { useTranslation } from "react-i18next";
import {
  BackHandler,
  Pressable,
  TextInput,
  View,
  useWindowDimensions,
} from "react-native";
import Animated, {
  Extrapolation,
  interpolate,
  useAnimatedStyle,
  useDerivedValue,
  useSharedValue,
  withSpring,
} from "react-native-reanimated";
import { Canvas, Fill, Shader, Skia, type Uniforms } from "react-native-skia";
import { StyleSheet } from "react-native-unistyles";
import { Icon, Ink, tapFeedback, type IconName } from "@/components/ui/kit";
import { directionFor, resolveLanguage } from "@/i18n";
import { motion, useTheme } from "@/theme";
import { useTabPosition } from "@/components/ui/use-tab-position";
import { GOOEY_SHADER } from "./conf";
import { searchGap, searchSize, tabGeometry, trackInset } from "./layout";

const effect = Skia.RuntimeEffect.Make(GOOEY_SHADER);
const pad = 8;

type Tab<Value extends string> = {
  value: Value;
  label: string;
  compactLabel?: string;
  icon: IconName;
};

type Props<Value extends string> = {
  tabs: readonly Tab<Value>[];
  activeTab: Value;
  onTabChange: (value: Value) => void;
  value: string;
  onChange: (text: string) => void;
  onSearch: (text: string) => void;
  placeholder: string;
  active: boolean;
};

export function GooeySearchTabs<Value extends string>({
  tabs,
  activeTab,
  onTabChange,
  value,
  onChange,
  onSearch,
  placeholder,
  active,
}: Props<Value>) {
  const { t, i18n } = useTranslation("common");
  const rtl = directionFor(resolveLanguage(i18n.resolvedLanguage)) === "rtl";
  const { colors, reduceMotion } = useTheme();
  const { fontScale } = useWindowDimensions();
  const [width, setWidth] = useState(0);
  const { track, slot, mode, fullLabels } = tabGeometry(
    width,
    tabs.length,
    fontScale,
  );
  const selected = Math.max(
    0,
    tabs.findIndex((item) => item.value === activeTab),
  );
  const selection = useTabPosition(selected);
  const [expanded, setExpanded] = useState(Boolean(value));
  const progress = useSharedValue(Number(expanded));
  const input = useRef<ComponentRef<typeof TextInput>>(null);

  useLayoutEffect(() => {
    progress.set(
      reduceMotion
        ? Number(expanded)
        : withSpring(Number(expanded), motion.travel),
    );
  }, [expanded, progress, reduceMotion]);

  const close = useCallback(() => {
    input.current?.blur();
    setExpanded(false);
    onChange("");
    onSearch("");
  }, [onChange, onSearch]);
  useEffect(() => {
    if (!active) {
      // Profile pages stay mounted. A hidden page must release the IME
      // without losing the current search or the selected category.
      input.current?.blur();
      return;
    }
    if (!expanded) return;
    const back = BackHandler.addEventListener("hardwareBackPress", () => {
      close();
      return true;
    });
    return () => back.remove();
  }, [active, close, expanded]);

  const color = useMemo(
    () => Array.from(Skia.Color(colors.grouped).slice(0, 3)),
    [colors.grouped],
  );
  const uniforms = useDerivedValue<Uniforms>(() => {
    const p = progress.get();
    const left = searchSize + (track - searchSize) * p;
    const right = track - (track - searchSize) * p;
    return {
      u_search: [rtl ? width - left : 0, pad, left, searchSize],
      u_right: [rtl ? 0 : width - right, pad, right, searchSize],
      u_radius: searchSize / 2,
      u_k: 10 + 76 * p * (1 - p),
      u_color: color,
    };
  });
  const tabsMotion = useAnimatedStyle(() => ({
    opacity: interpolate(progress.get(), [0, 0.4], [1, 0], Extrapolation.CLAMP),
  }));
  const indicator = useAnimatedStyle(() => ({
    transform: [{ translateX: (rtl ? -1 : 1) * selection.get() * slot }],
  }));
  const field = useAnimatedStyle(() => ({
    opacity: interpolate(
      progress.get(),
      [0.35, 0.9],
      [0, 1],
      Extrapolation.CLAMP,
    ),
    transform: [{ translateX: (rtl ? 10 : -10) * (1 - progress.get()) }],
  }));
  const dismiss = useAnimatedStyle(() => ({
    opacity: interpolate(
      progress.get(),
      [0.55, 1],
      [0, 1],
      Extrapolation.CLAMP,
    ),
    transform: [{ scale: 0.6 + progress.get() * 0.4 }],
  }));

  return (
    <View
      style={[styles.root, { direction: rtl ? "rtl" : "ltr" }]}
      onLayout={({ nativeEvent }) => setWidth(nativeEvent.layout.width)}
    >
      {effect && width > 0 && (
        <Canvas pointerEvents="none" style={styles.canvas}>
          <Fill>
            <Shader source={effect} uniforms={uniforms} />
          </Fill>
        </Canvas>
      )}
      <Pressable
        style={({ pressed }) => [styles.trigger, pressed && styles.pressed]}
        accessibilityRole="button"
        accessibilityLabel={placeholder}
        accessibilityState={{ expanded }}
        accessibilityElementsHidden={expanded}
        importantForAccessibility={expanded ? "no-hide-descendants" : "auto"}
        onPress={() => {
          tapFeedback();
          if (expanded) input.current?.focus();
          else setExpanded(true);
        }}
      >
        <Icon name="search" size={20} color={colors.text} />
      </Pressable>
      <Animated.View
        style={[styles.tabs, tabsMotion]}
        pointerEvents={expanded ? "none" : "auto"}
        accessibilityRole="tablist"
        accessibilityElementsHidden={expanded}
        importantForAccessibility={expanded ? "no-hide-descendants" : "auto"}
      >
        <Animated.View
          pointerEvents="none"
          style={[styles.indicator, { width: slot }, indicator]}
        />
        {tabs.map((tab, index) => {
          const checked = index === selected;
          return (
            <Pressable
              key={tab.value}
              accessibilityRole="tab"
              accessibilityLabel={tab.label}
              accessibilityState={{ selected: checked }}
              style={({ pressed }) => [styles.tab, pressed && styles.pressed]}
              onPress={() => {
                if (checked) return;
                tapFeedback();
                onTabChange(tab.value);
              }}
            >
              {mode !== "text" && (
                <Icon
                  name={tab.icon}
                  size={mode === "icon" ? 21 : 16}
                  color={checked ? colors.accent : colors.muted}
                />
              )}
              {mode !== "icon" && (
                <Ink
                  kind="caption"
                  numberOfLines={1}
                  muted={!checked}
                  style={styles.label}
                >
                  {fullLabels ? tab.label : (tab.compactLabel ?? tab.label)}
                </Ink>
              )}
            </Pressable>
          );
        })}
      </Animated.View>
      <Animated.View
        style={[styles.input, field]}
        pointerEvents={expanded ? "auto" : "none"}
      >
        {expanded && (
          <TextInput
            ref={input}
            autoFocus={active}
            autoCapitalize="none"
            autoCorrect={false}
            maxLength={128}
            returnKeyType="search"
            placeholder={placeholder}
            accessibilityLabel={placeholder}
            placeholderTextColor={colors.muted}
            value={value}
            onChangeText={onChange}
            onSubmitEditing={({ nativeEvent }) => onSearch(nativeEvent.text)}
            style={[styles.text, { textAlign: rtl ? "right" : "left" }]}
          />
        )}
      </Animated.View>
      <Animated.View
        style={[styles.dismiss, dismiss]}
        pointerEvents={expanded ? "auto" : "none"}
        accessibilityElementsHidden={!expanded}
        importantForAccessibility={expanded ? "auto" : "no-hide-descendants"}
      >
        <Pressable
          accessibilityLabel={t("close")}
          accessibilityRole="button"
          style={({ pressed }) => [styles.close, pressed && styles.pressed]}
          onPress={() => {
            tapFeedback();
            close();
          }}
        >
          <Icon name="close" size={19} color={colors.text} />
        </Pressable>
      </Animated.View>
    </View>
  );
}

const styles = StyleSheet.create(({ colors, type, radius, space }) => ({
  root: { alignSelf: "stretch", height: searchSize },
  canvas: {
    position: "absolute",
    start: 0,
    end: 0,
    top: -pad,
    height: searchSize + 2 * pad,
  },
  trigger: {
    position: "absolute",
    start: 0,
    top: 0,
    width: searchSize,
    height: searchSize,
    alignItems: "center",
    justifyContent: "center",
  },
  tabs: {
    position: "absolute",
    start: searchSize + searchGap + trackInset,
    end: trackInset,
    top: 0,
    height: searchSize,
    flexDirection: "row",
  },
  tab: {
    flex: 1,
    minWidth: 0,
    alignItems: "center",
    justifyContent: "center",
    gap: space.xs,
    flexDirection: "row",
  },
  label: { fontWeight: "500", flexShrink: 1 },
  indicator: {
    position: "absolute",
    start: 0,
    top: trackInset,
    bottom: trackInset,
    backgroundColor: colors.selected,
    borderRadius: radius.round,
  },
  pressed: { opacity: 0.6 },
  input: {
    position: "absolute",
    start: searchSize,
    end: searchSize + searchGap + space.md,
    top: 0,
    bottom: 0,
    justifyContent: "center",
  },
  text: {
    ...type.body,
    paddingVertical: 0,
    color: colors.text,
    height: searchSize,
  },
  dismiss: { position: "absolute", end: 0, top: 0 },
  close: {
    width: searchSize,
    height: searchSize,
    alignItems: "center",
    justifyContent: "center",
  },
}));
