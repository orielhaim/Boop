import { LinearGradient } from "expo-linear-gradient";
import { useEffect } from "react";
import { View } from "react-native";
import Animated, {
  cancelAnimation,
  useAnimatedStyle,
  useSharedValue,
  withDelay,
  withSequence,
  withSpring,
  withTiming,
} from "react-native-reanimated";
import { StyleSheet } from "react-native-unistyles";
import { Action, Icon } from "@/components/ui/kit";
import { IllustratedEmptyState } from "@/components/ui/illustrated-empty-state";
import { spring, useTheme } from "@/theme";
import { openingPalette } from "@/components/opening/brand";

function TypingDot({ index, active }: { index: number; active: boolean }) {
  const y = useSharedValue(0);
  useEffect(() => {
    y.set(
      active
        ? withDelay(
            260 + index * 95,
            withSequence(
              withTiming(-5, { duration: 130 }),
              withSpring(0, spring),
            ),
          )
        : 0,
    );
    return () => cancelAnimation(y);
  }, [active, index, y]);
  const motion = useAnimatedStyle(() => ({
    transform: [{ translateY: y.get() }],
  }));
  return <Animated.View style={[styles.dot, motion]} />;
}

function ChatArtwork({ focused }: { focused: boolean }) {
  const { colors, theme, reduceMotion } = useTheme();
  const active = focused && !reduceMotion;
  const spread = useSharedValue(active ? 0 : 1);
  useEffect(() => {
    spread.set(active ? withSpring(1, { ...spring, damping: 16 }) : 1);
    return () => cancelAnimation(spread);
  }, [active, spread]);
  const leading = useAnimatedStyle(() => ({
    transform: [
      { translateX: (1 - spread.get()) * 16 },
      { rotate: `${-9 * spread.get()}deg` },
    ],
  }));
  const reply = useAnimatedStyle(() => ({
    transform: [
      { translateY: (1 - spread.get()) * 15 },
      { rotate: `${6 * spread.get()}deg` },
    ],
  }));
  return (
    <View style={styles.scene}>
      <View style={styles.orbit} />
      <View style={styles.star}>
        <Icon name="add" size={18} weight="bold" />
      </View>
      <Animated.View style={[styles.incoming, leading]}>
        <View style={styles.line} />
        <View style={[styles.line, styles.short]} />
      </Animated.View>
      <Animated.View style={[styles.reply, reply]}>
        <LinearGradient
          colors={[openingPalette[theme].edge, colors.outgoing]}
          start={{ x: 0, y: 0 }}
          end={{ x: 1, y: 1 }}
          style={styles.outgoing}
        >
          {[0, 1, 2].map((index) => (
            <TypingDot key={index} index={index} active={active} />
          ))}
        </LinearGradient>
      </Animated.View>
    </View>
  );
}

export function EmptyInbox({
  title,
  detail,
  actionLabel,
  onAction,
  focused,
}: {
  title: string;
  detail: string;
  actionLabel: string;
  onAction: () => void;
  focused: boolean;
}) {
  const { colors } = useTheme();
  return (
    <IllustratedEmptyState
      title={title}
      detail={detail}
      artwork={<ChatArtwork focused={focused} />}
    >
      <Action
        variant="prominent"
        size="lg"
        accessibilityLabel={actionLabel}
        onPress={onAction}
        style={styles.action}
      >
        <Icon name="edit" color={colors.outgoingInk} size={20} weight="bold" />
        {actionLabel}
      </Action>
    </IllustratedEmptyState>
  );
}

const styles = StyleSheet.create(({ colors, radius, space, glass }) => ({
  scene: {
    width: 218,
    height: 142,
    direction: "ltr",
    justifyContent: "center",
    alignItems: "center",
  },
  orbit: {
    position: "absolute",
    width: 210,
    height: 72,
    borderRadius: radius.round,
    borderWidth: 1,
    borderColor: colors.accent + "29",
    transform: [{ rotate: "-23deg" }],
  },
  star: {
    position: "absolute",
    right: 42,
    top: 14,
    opacity: 0.6,
    transform: [{ rotate: "12deg" }],
  },
  incoming: {
    position: "absolute",
    left: 30,
    top: 17,
    width: 111,
    height: 76,
    backgroundColor: colors.grouped,
    borderRadius: radius.card,
    borderBottomLeftRadius: radius.small,
    justifyContent: "center",
    paddingHorizontal: space.lg,
    gap: space.sm,
    boxShadow: glass.shadow,
  },
  line: {
    width: "96%",
    height: 7,
    borderRadius: radius.round,
    backgroundColor: colors.selected,
  },
  short: { width: "62%", backgroundColor: colors.line },
  reply: {
    position: "absolute",
    bottom: 13,
    right: 27,
    boxShadow: glass.shadow,
    borderRadius: radius.card,
  },
  outgoing: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "center",
    gap: 7,
    width: 94,
    height: 60,
    borderRadius: radius.card,
    borderBottomRightRadius: radius.small,
  },
  dot: {
    width: 9,
    height: 9,
    borderRadius: radius.round,
    backgroundColor: colors.outgoingInk,
  },
  action: { alignSelf: "center" },
}));
