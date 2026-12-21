import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { Pressable, ScrollView, View } from "react-native";
import { StatusBar } from "expo-status-bar";
import Animated, {
  cancelAnimation,
  Easing,
  useAnimatedStyle,
  useSharedValue,
  withRepeat,
  withTiming,
} from "react-native-reanimated";
import { SafeAreaView } from "react-native-safe-area-context";
import Svg, {
  Circle,
  Defs,
  LinearGradient,
  Path,
  Stop,
} from "react-native-svg";
import { StyleSheet } from "react-native-unistyles";
import { DialogModal } from "@/components/ui/dialog";
import { Icon, Ink } from "@/components/ui/kit";
import { Switch } from "@/components/ui/switch";
import { useTheme } from "@/theme";
import { avatarGradients } from "@/theme/tokens";
import {
  GlassBackdropLayer,
  GlassBackdropProvider,
} from "./lib/glass-backdrop";
import { GlassPreview, usePreferences } from "./glass-provider";
import { GlassDropdown, type GlassDropdownHandle } from "./glass-dropdown";
import { GlassSurface } from "./glass-surface";
import { GlassButton } from "./glass-button";

const order = ["newest", "oldest", "name"] as const;
const shortcuts = Array.from({ length: 28 }, (_, i) => i + 1);

export function GlassDropdownLab({
  close,
  initialRtl,
}: {
  close: () => void;
  initialRtl?: boolean;
}) {
  const { i18n } = useTranslation();
  const preferences = usePreferences();
  const [options, setOptions] = useState({
    dark: preferences.theme === "dark",
    rtl: initialRtl ?? i18n.dir() === "rtl",
    background: false,
    motion: preferences.reduceMotion,
    opaque: preferences.reduceTransparency,
  });
  return (
    <GlassPreview
      theme={options.dark ? "dark" : "light"}
      reduceMotion={options.motion}
      reduceTransparency={options.opaque}
    >
      <DialogModal
        animationType="none"
        onRequestClose={close}
        statusBarTranslucent
        navigationBarTranslucent
      >
        <GlassBackdropProvider>
          <Playground
            close={close}
            options={options}
            change={(key, value) =>
              setOptions((old) => ({ ...old, [key]: value }))
            }
          />
        </GlassBackdropProvider>
      </DialogModal>
    </GlassPreview>
  );
}

type Option = "dark" | "rtl" | "background" | "motion" | "opaque";
function Playground({
  close,
  options,
  change,
}: {
  close: () => void;
  options: Record<Option, boolean>;
  change: (key: Option, value: boolean) => void;
}) {
  const { t } = useTranslation(["settings", "common"]);
  const { colors, reduceMotion } = useTheme();
  const labels = t("settings:dropdownLab", { returnObjects: true });
  const { rtl } = options;
  const [sort, setSort] = useState<(typeof order)[number]>("newest");
  const [pinned, setPinned] = useState(true);
  const [selected, setSelected] = useState(1);
  const [result, setResult] = useState("");
  const [variant, setVariant] = useState(0);
  const [open, setOpen] = useState(false);
  const menu = useRef<GlassDropdownHandle>(null);
  const timers = useRef<ReturnType<typeof setTimeout>[]>([]);
  const direction = rtl ? "rtl" : "ltr";
  const foreground = colors.text;
  const clearTimers = () => {
    for (const timer of timers.current) clearTimeout(timer);
    timers.current = [];
  };
  useEffect(() => clearTimers, []);
  const reverse = () => {
    clearTimers();
    menu.current?.open();
    timers.current = [
      setTimeout(() => menu.current?.close(), 155),
      setTimeout(() => menu.current?.open(), 435),
    ];
  };
  const shortcutLabel = (number: number) =>
    t("settings:dropdownLab.shortcut", { number });
  return (
    <View style={[styles.fill, { backgroundColor: colors.background }]}>
      <StatusBar style={options.dark ? "light" : "dark"} />
      <GlassBackdropLayer style={StyleSheet.absoluteFill} pointerEvents="none">
        <Artwork
          variant={variant}
          moving={options.background && !reduceMotion}
        />
      </GlassBackdropLayer>
      <SafeAreaView style={[styles.fill, { direction }]}>
        <View style={styles.header}>
          <Pressable
            onPress={close}
            accessibilityLabel={t("common:close")}
            accessibilityRole="button"
            hitSlop={4}
          >
            <GlassSurface preset="control" style={styles.bubble}>
              <Icon name="close" color={foreground} />
            </GlassSurface>
          </Pressable>
          <GlassSurface style={styles.group} preset="control">
            <Pressable
              style={styles.tool}
              accessibilityLabel={labels.next}
              accessibilityRole="button"
              onPress={() =>
                setVariant((n) => (n + 1) % avatarGradients.length)
              }
            >
              <Icon name="palette" size={23} color={foreground} />
            </Pressable>
            <GlassDropdown
              rtl={rtl}
              ref={menu}
              open={open}
              onOpenChange={setOpen}
            >
              <GlassDropdown.Trigger
                accessibilityLabel={labels.view}
                testID="glass-lab-filter"
              >
                <View style={styles.tool}>
                  <Icon name="filters" color={foreground} size={23} />
                </View>
              </GlassDropdown.Trigger>
              <GlassDropdown.Content alignment="end">
                {order.map((id) => (
                  <GlassDropdown.Item
                    key={id}
                    checked={sort === id}
                    onSelect={() => {
                      setSort(id);
                      setResult(labels[id]);
                    }}
                  >
                    {labels[id]}
                  </GlassDropdown.Item>
                ))}
                <GlassDropdown.Separator />
                <GlassDropdown.Item
                  keepOpen
                  checked={pinned}
                  subtitle={labels.keepOpen}
                  onSelect={() => setPinned(!pinned)}
                >
                  {labels.pinned}
                </GlassDropdown.Item>
                <GlassDropdown.Submenu icon="more" label={labels.more}>
                  <GlassDropdown.Item
                    icon="edit"
                    onSelect={() => setResult(labels.edit)}
                  >
                    {labels.edit}
                  </GlassDropdown.Item>
                  <GlassDropdown.Item
                    icon="copy"
                    onSelect={() => setResult(labels.duplicate)}
                  >
                    {labels.duplicate}
                  </GlassDropdown.Item>
                  <GlassDropdown.Separator />
                  <GlassDropdown.Item
                    destructive
                    icon="trash"
                    onSelect={() => setResult(labels.delete)}
                  >
                    {labels.delete}
                  </GlassDropdown.Item>
                </GlassDropdown.Submenu>
                <GlassDropdown.Item
                  icon="lock"
                  disabled
                  onSelect={() => setResult(labels.lock)}
                >
                  {labels.lock}
                </GlassDropdown.Item>
              </GlassDropdown.Content>
            </GlassDropdown>
            <GlassDropdown rtl={rtl}>
              <GlassDropdown.Trigger accessibilityLabel={labels.more}>
                <View style={styles.tool}>
                  <Icon
                    name="more"
                    color={foreground}
                    size={26}
                    weight="bold"
                  />
                </View>
              </GlassDropdown.Trigger>
              <GlassDropdown.Content>
                <GlassDropdown.Item
                  icon="edit"
                  onSelect={() => setResult(labels.edit)}
                >
                  {labels.edit}
                </GlassDropdown.Item>
                <GlassDropdown.Item
                  icon="copy"
                  onSelect={() => setResult(labels.duplicate)}
                >
                  {labels.duplicate}
                </GlassDropdown.Item>
                <GlassDropdown.Item
                  icon="repeat"
                  subtitle={labels.defaultsHint}
                  onSelect={() => {
                    setSort("newest");
                    setPinned(true);
                    setResult(labels.newest);
                  }}
                >
                  {labels.defaults}
                </GlassDropdown.Item>
                <GlassDropdown.Separator />
                <GlassDropdown.Item
                  icon="trash"
                  destructive
                  onSelect={() => setResult(labels.delete)}
                >
                  {labels.delete}
                </GlassDropdown.Item>
              </GlassDropdown.Content>
            </GlassDropdown>
          </GlassSurface>
        </View>
        <ScrollView
          style={styles.fill}
          contentContainerStyle={styles.body}
          showsVerticalScrollIndicator={false}
        >
          <View style={styles.intro}>
            <Ink kind="screenTitle" style={{ color: foreground }}>
              {labels.title}
            </Ink>
            <Ink style={{ color: colors.muted, maxWidth: 318 }}>
              {labels.hint}
            </Ink>
            <GlassDropdown rtl={rtl}>
              <GlassDropdown.Trigger accessibilityLabel={labels.order}>
                <GlassButton>
                  <Icon name="history" color={foreground} size={20} />
                  {labels[sort]}
                  <Icon name="expand" color={foreground} size={16} />
                </GlassButton>
              </GlassDropdown.Trigger>
              <GlassDropdown.Content alignment="start" placement="overlap">
                {order.map((id) => (
                  <GlassDropdown.Item
                    key={id}
                    selected={sort === id}
                    onSelect={() => {
                      setSort(id);
                      setResult(labels[id]);
                    }}
                  >
                    {labels[id]}
                  </GlassDropdown.Item>
                ))}
              </GlassDropdown.Content>
            </GlassDropdown>
          </View>
          <View style={styles.options}>
            <Ink kind="section" style={{ color: colors.muted }}>
              {labels.controls}
            </Ink>
            {(["background", "dark", "rtl", "motion", "opaque"] as const).map(
              (key) => (
                <View
                  key={key}
                  style={[styles.option, { borderColor: colors.line }]}
                >
                  <Ink style={{ color: foreground, flex: 1 }}>
                    {labels[key]}
                  </Ink>
                  <Switch
                    rtl={rtl}
                    checked={options[key]}
                    accessibilityLabel={labels[key]}
                    onCheckedChange={(value) => change(key, value)}
                  />
                </View>
              ),
            )}
            <Ink
              kind="caption"
              accessibilityLiveRegion="polite"
              style={{ color: colors.accent, minHeight: 19 }}
            >
              {result}
            </Ink>
          </View>
        </ScrollView>
        <View style={styles.footer}>
          <GlassDropdown rtl={rtl}>
            <GlassDropdown.Trigger
              glass={false}
              cornerRadius={16}
              accessibilityLabel={labels.shortcuts}
            >
              <View
                style={[styles.square, { backgroundColor: colors.outgoing }]}
              >
                <Icon
                  name="star"
                  color={colors.outgoingInk}
                  size={23}
                  weight="fill"
                />
              </View>
            </GlassDropdown.Trigger>
            <GlassDropdown.Content placement="above">
              {shortcuts.map((id) => (
                <GlassDropdown.Item
                  key={id}
                  icon="star"
                  selected={selected === id}
                  onSelect={() => {
                    setSelected(id);
                    setResult(shortcutLabel(id));
                  }}
                >
                  {shortcutLabel(id)}
                </GlassDropdown.Item>
              ))}
            </GlassDropdown.Content>
          </GlassDropdown>
          <GlassButton
            onPress={reverse}
            disabled={reduceMotion}
            accessibilityLabel={labels.reverse}
          >
            <Icon name="repeat" color={foreground} size={20} />
            {labels.reverse}
          </GlassButton>
        </View>
      </SafeAreaView>
    </View>
  );
}

function Artwork({ variant, moving }: { variant: number; moving: boolean }) {
  const { colors, theme } = useTheme();
  const progress = useSharedValue(0);
  useEffect(() => {
    if (moving)
      progress.set(
        withRepeat(
          withTiming(1, { duration: 4200, easing: Easing.inOut(Easing.sin) }),
          -1,
          true,
        ),
      );
    else progress.set(0);
    return () => cancelAnimation(progress);
  }, [moving, progress]);
  const drift = useAnimatedStyle(() => ({
    transform: [
      { translateX: -72 * progress.get() },
      { translateY: 94 * progress.get() },
      { rotate: `${progress.get() * 17}deg` },
    ],
  }));
  const [first, second] = avatarGradients[variant];
  const [accent] = avatarGradients[(variant + 2) % avatarGradients.length];
  return (
    <View
      style={[
        styles.fill,
        { backgroundColor: colors.background, overflow: "hidden" },
      ]}
    >
      <Animated.View style={[styles.art, drift]}>
        <Svg width="100%" height="100%" viewBox="0 0 460 420">
          <Defs>
            <LinearGradient id="orb" x1="0%" y1="5%" x2="70%" y2="90%">
              <Stop offset="0" stopColor={first} />
              <Stop offset="1" stopColor={second} />
            </LinearGradient>
          </Defs>
          <Circle
            cx={360}
            cy={132}
            r={155}
            fill="url(#orb)"
            opacity={theme === "dark" ? 0.65 : 0.35}
          />
          <Path
            d="M124 5C235 112 264 291 490 234"
            stroke={accent}
            strokeWidth={68}
            fill="none"
            opacity={0.42}
          />
          <Circle
            cx={285}
            cy={246}
            r={82}
            fill="none"
            stroke={colors.accent}
            strokeWidth={2.5}
            opacity={0.74}
          />
          <Circle cx={303} cy={327} r={16} fill={colors.accent} />
        </Svg>
      </Animated.View>
    </View>
  );
}
const styles = StyleSheet.create({
  fill: { flex: 1 },
  art: { position: "absolute", width: 460, height: 420, right: -112, top: -80 },
  header: {
    flexDirection: "row",
    justifyContent: "space-between",
    alignItems: "center",
    paddingHorizontal: 20,
    paddingVertical: 8,
  },
  bubble: {
    width: 44,
    height: 44,
    borderRadius: 22,
    alignItems: "center",
    justifyContent: "center",
  },
  group: {
    borderRadius: 25,
    paddingHorizontal: 4,
    flexDirection: "row",
    alignItems: "center",
    height: 48,
  },
  tool: {
    alignItems: "center",
    justifyContent: "center",
    width: 48,
    height: 48,
  },
  body: {
    paddingHorizontal: 23,
    paddingVertical: 20,
    flexGrow: 1,
    justifyContent: "space-between",
    gap: 32,
  },
  intro: { gap: 16, alignItems: "flex-start", paddingTop: 12 },
  options: { gap: 4 },
  option: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 16,
    minHeight: 51,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  square: {
    width: 50,
    height: 50,
    alignItems: "center",
    justifyContent: "center",
    borderRadius: 16,
  },
  footer: {
    alignItems: "center",
    justifyContent: "space-between",
    flexDirection: "row",
    paddingHorizontal: 22,
    paddingVertical: 14,
    gap: 12,
  },
});
