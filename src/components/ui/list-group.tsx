import {
  Children,
  useEffect,
  type ComponentProps,
  type ReactNode,
} from "react";
import {
  Pressable,
  View,
  type GestureResponderEvent,
  type AccessibilityProps,
} from "react-native";
import Animated, {
  interpolateColor,
  useAnimatedStyle,
  useSharedValue,
  withSpring,
} from "react-native-reanimated";
import { StyleSheet } from "react-native-unistyles";
import { Icon, Ink, Section, tapFeedback } from "@/components/ui/kit";
import { SwitchVisual, useSwitchInteraction } from "@/components/ui/switch";
import { spring, useTheme } from "@/theme";

type Dividers = "none" | "inset" | "full";

export function ListGroup({
  title,
  children,
  dividers = "inset",
}: {
  title?: string;
  children: ReactNode;
  dividers?: Dividers;
}) {
  return (
    <View style={styles.group}>
      {title && <Section>{title}</Section>}
      <View style={styles.card}>
        {Children.map(Children.toArray(children), (child, index) => (
          <>
            {index > 0 && dividers !== "none" && (
              <View
                style={[
                  styles.divider,
                  dividers === "inset"
                    ? styles.insetDivider
                    : styles.fullDivider,
                ]}
              />
            )}
            {child}
          </>
        ))}
      </View>
    </View>
  );
}

export function SettingsDescription({ children }: { children: ReactNode }) {
  return (
    <Ink
      kind="description"
      muted
      style={styles.description}
      accessibilityLiveRegion="polite"
    >
      {children}
    </Ink>
  );
}

export function ChoiceMark({
  checked,
  checkbox,
}: {
  checked: boolean;
  checkbox: boolean;
}) {
  const { colors, reduceMotion } = useTheme();
  const progress = useSharedValue(Number(checked));
  useEffect(() => {
    progress.set(
      reduceMotion ? Number(checked) : withSpring(Number(checked), spring),
    );
  }, [checked, progress, reduceMotion]);
  const ring = useAnimatedStyle(() => ({
    borderColor: interpolateColor(
      progress.get(),
      [0, 1],
      [colors.muted + "80", colors.outgoing],
    ),
    backgroundColor: interpolateColor(
      progress.get(),
      [0, 1],
      [colors.outgoing + "00", colors.outgoing],
    ),
  }));
  const mark = useAnimatedStyle(() => ({
    opacity: progress.get(),
    transform: [{ scale: 0.65 + progress.get() * 0.35 }],
  }));
  return (
    <Animated.View style={[styles.choice, checkbox && styles.checkbox, ring]}>
      <Animated.View style={mark}>
        <Icon name="check" size={15} weight="bold" color={colors.outgoingInk} />
      </Animated.View>
    </Animated.View>
  );
}

export function ListRow({
  title,
  detail,
  detailLines = 2,
  value,
  icon,
  onPress,
  onLongPress,
  accessibilityActions,
  onAccessibilityAction,
  onTitlePress,
  selected,
  selectionRole = "radio",
  expanded,
  disabled = false,
  accessibilityRole,
  accessibilityChecked,
  onPressIn,
  onPressOut,
  leading,
  trailing,
  showChevron = true,
}: {
  title: string;
  detail?: string;
  detailLines?: number;
  value?: string;
  icon?: ComponentProps<typeof Icon>["name"];
  onPress?: () => void;
  onLongPress?: (event: GestureResponderEvent) => void;
  accessibilityActions?: AccessibilityProps["accessibilityActions"];
  onAccessibilityAction?: ComponentProps<
    typeof Pressable
  >["onAccessibilityAction"];
  onTitlePress?: () => void;
  selected?: boolean;
  selectionRole?: "radio" | "checkbox";
  expanded?: boolean;
  disabled?: boolean;
  accessibilityRole?: "button" | "switch";
  accessibilityChecked?: boolean;
  onPressIn?: () => void;
  onPressOut?: () => void;
  leading?: ReactNode;
  trailing?: ReactNode;
  showChevron?: boolean;
}) {
  const { colors } = useTheme();
  const label = (
    <>
      <Ink kind="rowTitle">{title}</Ink>
      {detail && (
        <Ink kind="description" muted numberOfLines={detailLines}>
          {detail}
        </Ink>
      )}
    </>
  );
  const content = (
    <>
      {leading ??
        (icon && (
          <View style={styles.icon}>
            <Icon name={icon} size={19} />
          </View>
        ))}
      {onTitlePress ? (
        <Pressable
          accessibilityRole="button"
          style={[styles.label, styles.titleTrigger]}
          onPress={() => {
            tapFeedback();
            onTitlePress();
          }}
        >
          {label}
        </Pressable>
      ) : (
        <View style={styles.label}>{label}</View>
      )}
      {value && (
        <Ink kind="control" muted style={styles.value}>
          {value}
        </Ink>
      )}
      {selected !== undefined && !trailing ? (
        <ChoiceMark
          checked={selected}
          checkbox={selectionRole === "checkbox"}
        />
      ) : (
        (trailing ??
        (onPress && showChevron && selected === undefined ? (
          <Icon
            name={
              expanded === undefined ? "next" : expanded ? "collapse" : "expand"
            }
            size={16}
            color={colors.muted}
          />
        ) : null))
      )}
    </>
  );
  return onPress ? (
    <Pressable
      disabled={disabled}
      accessibilityRole={
        accessibilityRole ?? (selected === undefined ? "button" : selectionRole)
      }
      accessibilityState={{
        disabled,
        expanded,
        checked: accessibilityChecked ?? selected,
      }}
      onPressIn={onPressIn}
      onPressOut={onPressOut}
      onPress={() => {
        tapFeedback();
        onPress();
      }}
      onLongPress={onLongPress}
      accessibilityActions={accessibilityActions}
      onAccessibilityAction={onAccessibilityAction}
      style={({ pressed }) => [
        styles.row,
        !!detail && styles.detailed,
        disabled && styles.disabled,
        selected && styles.selected,
        pressed && !disabled && { backgroundColor: colors.pressed },
      ]}
    >
      {content}
    </Pressable>
  ) : (
    <View
      style={[
        styles.row,
        !!detail && styles.detailed,
        disabled && styles.disabled,
      ]}
    >
      {content}
    </View>
  );
}

export function PreferenceToggle({
  title,
  detail,
  value,
  onChange,
  disabled,
  icon,
  rtl,
}: {
  title: string;
  detail?: string;
  value: boolean;
  onChange: (value: boolean) => void;
  disabled?: boolean;
  icon?: ComponentProps<typeof Icon>["name"];
  rtl?: boolean;
}) {
  const interaction = useSwitchInteraction({
    checked: value,
    onCheckedChange: onChange,
    disabled,
  });
  return (
    <ListRow
      title={title}
      detail={detail}
      detailLines={0}
      icon={icon}
      onPress={interaction.toggle}
      accessibilityRole="switch"
      accessibilityChecked={value}
      disabled={disabled}
      onPressIn={interaction.onPressIn}
      onPressOut={interaction.onPressOut}
      trailing={<SwitchVisual interaction={interaction} rtl={rtl} />}
    />
  );
}

const styles = StyleSheet.create((theme) => ({
  group: { gap: theme.space.sm },
  card: {
    backgroundColor: theme.colors.grouped,
    borderCurve: "continuous",
    borderRadius: theme.radius.group,
    overflow: "hidden",
  },
  divider: {
    height: StyleSheet.hairlineWidth,
    backgroundColor: theme.colors.line,
  },
  insetDivider: { marginHorizontal: theme.space.lg },
  fullDivider: { marginHorizontal: 0 },
  row: {
    minHeight: 56,
    flexDirection: "row",
    alignItems: "center",
    gap: theme.space.md,
    paddingHorizontal: theme.space.lg,
    paddingVertical: theme.space.sm,
  },
  detailed: { minHeight: 68, paddingVertical: theme.space.md },
  selected: { backgroundColor: theme.colors.accent + "0D" },
  choice: {
    width: 22,
    height: 22,
    borderRadius: 11,
    borderWidth: 1.5,
    alignItems: "center",
    justifyContent: "center",
  },
  checkbox: { borderRadius: 7, borderCurve: "continuous" },
  disabled: { opacity: 0.5 },
  icon: {
    backgroundColor: theme.colors.selected,
    width: 34,
    height: 34,
    borderRadius: theme.space.md,
    borderCurve: "continuous",
    alignItems: "center",
    justifyContent: "center",
  },
  label: { flex: 1, gap: 2 },
  titleTrigger: { minHeight: 44, justifyContent: "center" },
  value: { flexShrink: 1, maxWidth: "48%" },
  description: { marginHorizontal: theme.space.md, marginTop: -theme.space.xs },
}));
