import { useAvatar } from "@/core/avatars/use-avatar";
import type { ReactNode } from "react";
import { useTranslation } from "react-i18next";
import {
  Pressable,
  ScrollView,
  Text,
  type TextProps,
  View,
  type ViewStyle,
} from "react-native";
import { StyleSheet } from "react-native-unistyles";
import { KeyboardAwareScrollView } from "react-native-keyboard-controller";
import Animated, {
  ReduceMotion,
  useAnimatedStyle,
  useSharedValue,
  withSpring,
} from "react-native-reanimated";
import {
  GlassAvatar,
  type GlassAvatarSize,
} from "@/components/glassyui/glass-avatar";
import {
  GlassButton,
  type GlassButtonProps,
} from "@/components/glassyui/glass-button";
import {
  GlassInput,
  type GlassInputProps,
} from "@/components/glassyui/glass-input";
import { ScreenInsets } from "@/components/ui/screen-insets";
import { useTabBarClearance } from "@/components/ui/tab-bar-insets";
import { space, spring, type, useTheme } from "@/theme";
import { Icon, type IconName } from "./icon";
import { Emblem } from "./emblem";
import { tapFeedback } from "./tap-feedback";

export { Icon } from "./icon";
export type { IconName, IconWeight } from "./icon";
export { tapFeedback } from "./tap-feedback";

export function Ink({
  kind = "body",
  muted,
  style,
  ...props
}: TextProps & { kind?: keyof typeof type; muted?: boolean }) {
  const variant = inkStyles.useVariants({
    kind,
    tone: muted ? "muted" : "normal",
  });
  return <Text {...props} style={[variant.text, style]} />;
}

const inkStyles = StyleSheet.create(({ colors, type }) => ({
  text: {
    textAlign: "auto",
    variants: {
      kind: type,
      tone: { normal: { color: colors.text }, muted: { color: colors.muted } },
    },
  },
}));

export function IconButton({
  icon,
  label,
  onPress,
  disabled,
  tone = "normal",
  iconColor,
  iconSize,
  style,
}: {
  icon: IconName;
  label: string;
  onPress?: () => void;
  disabled?: boolean;
  tone?: "normal" | "danger" | "accent" | "plain";
  iconColor?: string;
  iconSize?: number;
  style?: ViewStyle;
}) {
  const { colors, reduceMotion } = useTheme();
  const scale = useSharedValue(1);
  const motion = useAnimatedStyle(() => ({
    transform: [{ scale: scale.value }],
  }));
  const background =
    tone === "danger"
      ? colors.danger
      : tone === "accent"
        ? colors.outgoing
        : tone === "plain"
          ? "transparent"
          : colors.selected;
  const tint =
    tone === "danger"
      ? colors.onDanger
      : tone === "accent"
        ? colors.outgoingInk
        : tone === "plain"
          ? colors.text
          : colors.accent;
  const animate = (value: number) => {
    scale.set(
      withSpring(value, {
        ...spring,
        reduceMotion: reduceMotion ? ReduceMotion.Always : ReduceMotion.System,
      }),
    );
  };
  return (
    <Animated.View style={motion}>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={label}
        accessibilityState={{ disabled: !!disabled }}
        hitSlop={2}
        disabled={disabled}
        onPressIn={() => animate(0.93)}
        onPressOut={() => animate(1)}
        onPress={() => {
          tapFeedback();
          onPress?.();
        }}
        style={[
          styles.iconButton,
          { backgroundColor: background, opacity: disabled ? 0.5 : 1 },
          style,
        ]}
      >
        <Icon name={icon} color={iconColor ?? tint} size={iconSize} />
      </Pressable>
    </Animated.View>
  );
}

export function Action({ onPress, ...props }: GlassButtonProps) {
  return (
    <GlassButton
      {...props}
      onPress={
        onPress &&
        ((event) => {
          tapFeedback();
          onPress(event);
        })
      }
    />
  );
}

export function Section({ children }: { children: ReactNode }) {
  return (
    <Ink kind="section" accessibilityRole="header" style={styles.section}>
      {children}
    </Ink>
  );
}

export function Screen({
  children,
  scroll = true,
  tab = false,
  topInset = tab,
  onScroll,
  compact = false,
  navigationHeader,
  keyboardAware = false,
}: {
  children: ReactNode;
  scroll?: boolean;
  tab?: boolean;
  topInset?: boolean;
  compact?: boolean;
  navigationHeader?: ReactNode;
  keyboardAware?: boolean;
  onScroll?: React.ComponentProps<typeof Animated.ScrollView>["onScroll"];
}) {
  const dockClearance = useTabBarClearance();
  const scrollContentStyle = [
    styles.body,
    compact && styles.compactBody,
    tab && { paddingBottom: space.xxl + dockClearance },
  ];
  return (
    <ScreenInsets
      avoidDock={!tab}
      edges={
        tab
          ? topInset
            ? ["top", "left", "right"]
            : ["left", "right"]
          : topInset || navigationHeader
            ? ["top", "left", "right", "bottom"]
            : ["left", "right", "bottom"]
      }
      style={styles.screen}
    >
      {navigationHeader}
      {scroll && onScroll ? (
        <Animated.ScrollView
          keyboardShouldPersistTaps="handled"
          keyboardDismissMode="on-drag"
          contentContainerStyle={scrollContentStyle}
          onScroll={onScroll}
          scrollEventThrottle={16}
        >
          {children}
        </Animated.ScrollView>
      ) : scroll && keyboardAware ? (
        <KeyboardAwareScrollView
          keyboardShouldPersistTaps="handled"
          keyboardDismissMode="on-drag"
          bottomOffset={space.xl}
          contentContainerStyle={scrollContentStyle}
        >
          {children}
        </KeyboardAwareScrollView>
      ) : scroll ? (
        <ScrollView
          keyboardShouldPersistTaps="handled"
          keyboardDismissMode="on-drag"
          contentContainerStyle={scrollContentStyle}
        >
          {children}
        </ScrollView>
      ) : (
        children
      )}
    </ScreenInsets>
  );
}

export function Card({
  children,
  style,
}: {
  children: ReactNode;
  style?: ViewStyle;
}) {
  return <View style={[styles.card, style]}>{children}</View>;
}

export function Avatar({
  name,
  publicKey,
  autoLoad = true,
  size = "md",
}: {
  name: string;
  publicKey?: string;
  autoLoad?: boolean;
  size?: GlassAvatarSize;
}) {
  const uri = useAvatar(publicKey, autoLoad);
  return (
    <GlassAvatar
      importantForAccessibility="no"
      name={name}
      identityKey={publicKey}
      src={uri ?? undefined}
      size={size}
    />
  );
}

export function Search(props: GlassInputProps) {
  const { t } = useTranslation("common");
  const { colors } = useTheme();
  return (
    <GlassInput
      returnKeyType="search"
      leading={<Icon name="search" color={colors.muted} size={19} />}
      endAction={
        props.value && props.onChangeText && props.editable !== false ? (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={t("clearField")}
            onPress={() => props.onChangeText?.("")}
            style={({ pressed }) => [
              styles.clear,
              pressed && { backgroundColor: colors.pressed },
            ]}
          >
            <Icon name="close" color={colors.muted} size={17} />
          </Pressable>
        ) : null
      }
      accessibilityLabel={props.placeholder}
      autoCapitalize="none"
      autoCorrect={false}
      {...props}
    />
  );
}

export function Empty({
  icon,
  title,
  detail,
  compact = false,
  children,
}: {
  icon: IconName;
  title: string;
  detail?: string;
  compact?: boolean;
  children?: ReactNode;
}) {
  return (
    <View style={styles.empty}>
      <Emblem icon={icon} compact={compact} />
      <Ink
        kind={compact ? "section" : "heading"}
        accessibilityRole="header"
        style={styles.center}
      >
        {title}
      </Ink>
      {detail ? (
        <Ink
          kind={compact ? "description" : "body"}
          muted
          style={styles.center}
        >
          {detail}
        </Ink>
      ) : null}
      {children ? <View style={styles.emptyActions}>{children}</View> : null}
    </View>
  );
}

export function Row({
  leading,
  leadingAction,
  title,
  detail,
  trailing,
  onPress,
  onLongPress,
  accessibilityLabel,
  expanded,
}: {
  leading?: ReactNode;
  leadingAction?: { label: string; onPress: () => void };
  title: string;
  detail?: string;
  trailing?: ReactNode;
  onPress?: () => void;
  onLongPress?: () => void;
  accessibilityLabel?: string;
  expanded?: boolean;
}) {
  const { colors } = useTheme();
  const copy = (
    <View style={styles.rowCopy}>
      <Ink kind="label">{title}</Ink>
      {detail ? (
        <Ink kind="caption" muted numberOfLines={2}>
          {detail}
        </Ink>
      ) : null}
    </View>
  );
  if (leadingAction) {
    return (
      <View style={styles.row}>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={leadingAction.label}
          onPress={leadingAction.onPress}
          style={({ pressed }) => [
            styles.rowLeading,
            pressed && { opacity: 0.7 },
          ]}
        >
          {leading}
        </Pressable>
        {onPress ? (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={accessibilityLabel}
            accessibilityHint={detail}
            onPress={onPress}
            style={({ pressed }) => [
              styles.rowAction,
              pressed && { opacity: 0.7 },
            ]}
          >
            {copy}
            {trailing}
          </Pressable>
        ) : (
          <>
            {copy}
            {trailing}
          </>
        )}
      </View>
    );
  }
  const content = (
    <>
      {leading}
      {copy}
      {trailing}
    </>
  );
  return onPress ? (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={accessibilityLabel}
      accessibilityState={expanded === undefined ? undefined : { expanded }}
      onPress={onPress}
      onLongPress={onLongPress}
      style={({ pressed }) => [
        styles.row,
        pressed && { backgroundColor: colors.selected },
      ]}
    >
      {content}
    </Pressable>
  ) : (
    <View style={styles.row}>{content}</View>
  );
}

export const layout = StyleSheet.create({
  inset: { paddingHorizontal: space.xl },
  row: {
    flexDirection: "row",
    alignItems: "center",
    gap: space.md,
    flexWrap: "wrap",
  },
  stack: { gap: space.lg },
  center: { alignItems: "center", gap: space.md },
});

const styles = StyleSheet.create(({ colors, radius, space }) => ({
  screen: { flex: 1, backgroundColor: colors.background },
  body: {
    width: "100%",
    maxWidth: { wide: 720 },
    alignSelf: "center",
    gap: space.lg,
    paddingHorizontal: {
      compact: space.lg,
      regular: space.xl,
      wide: space.xxl,
    },
    paddingTop: space.md,
    paddingBottom: space.xxl,
  },
  compactBody: {
    paddingHorizontal: space.lg,
    paddingTop: space.sm,
    gap: space.md,
  },
  clear: {
    width: 44,
    height: 44,
    justifyContent: "center",
    alignItems: "center",
    borderRadius: radius.round,
  },
  section: {
    marginTop: space.sm,
    paddingHorizontal: space.md,
    color: colors.muted,
  },
  card: {
    borderRadius: radius.card,
    backgroundColor: colors.raised,
    overflow: "hidden",
  },
  empty: {
    paddingVertical: space.xl,
    paddingHorizontal: space.lg,
    alignItems: "center",
    gap: space.sm,
  },
  emptyActions: {
    alignItems: "center",
    maxWidth: "100%",
    marginTop: space.sm,
    gap: space.sm,
  },
  center: { textAlign: "center", maxWidth: 340 },
  iconButton: {
    width: 46,
    height: 46,
    alignItems: "center",
    justifyContent: "center",
    borderRadius: radius.round,
  },
  row: {
    minHeight: 68,
    paddingHorizontal: space.lg,
    paddingVertical: space.sm,
    flexDirection: "row",
    alignItems: "center",
    gap: space.md,
  },
  rowCopy: { flex: 1, gap: 2 },
  rowLeading: {
    minWidth: 48,
    minHeight: 48,
    alignItems: "center",
    justifyContent: "center",
  },
  rowAction: {
    flex: 1,
    minHeight: 48,
    flexDirection: "row",
    alignItems: "center",
    gap: space.md,
    borderRadius: radius.input,
  },
}));
