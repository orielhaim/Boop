import type { ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { View } from "react-native";
import { Gesture, GestureDetector } from "react-native-gesture-handler";
import Animated, {
  LinearTransition,
  useAnimatedStyle,
  useSharedValue,
  withSpring,
} from "react-native-reanimated";
import { StyleSheet } from "react-native-unistyles";
import { scheduleOnRN } from "react-native-worklets";
import { GlassSurface } from "@/components/glassyui/glass-surface";
import { Icon, Ink, tapFeedback } from "@/components/ui/kit";
import {
  arrangeSocial,
  type FeatureDestination,
  type featureNavigation,
} from "@/core/features/navigation";
import { directionFor, namespaces, resolveLanguage } from "@/i18n";
import { useTheme } from "@/theme";

const glyphs = {
  chats: "chat",
  social: "social",
  calls: "phone",
  people: "people",
  profile: "person",
} as const;

type Navigation = ReturnType<typeof featureNavigation>;

export function DockLayoutEditor({
  navigation,
  onMove,
}: {
  navigation: Navigation;
  onMove: (feature: FeatureDestination, before: boolean) => void;
}) {
  const { t, i18n } = useTranslation(namespaces);
  const direction = directionFor(resolveLanguage(i18n.resolvedLanguage));
  const { reduceMotion } = useTheme();
  const { primary, social, socialPlacement } = navigation;
  const order = arrangeSocial<"primary" | "social">(
    ["primary"],
    social,
    socialPlacement,
  );

  function label(id: keyof typeof glyphs) {
    switch (id) {
      case "chats":
        return t("common:chats");
      case "people":
        return t("messenger:people");
      case "profile":
        return t("navigation:accountActions");
      default:
        return t(`navigation:${id}`);
    }
  }

  function item(id: keyof typeof glyphs) {
    return (
      <View style={styles.item}>
        <Icon name={glyphs[id]} size={21} />
        {id !== "social" && (
          <Ink kind="caption" numberOfLines={1}>
            {label(id)}
          </Ink>
        )}
      </View>
    );
  }

  function drag(
    id: FeatureDestination,
    canMoveEarlier: boolean,
    canMoveLater: boolean,
    content: ReactNode,
  ) {
    if (!canMoveEarlier && !canMoveLater) return content;
    return (
      <DockDrag
        key={id}
        label={label(id)}
        earlier={canMoveEarlier ? t("settings:moveDockEarlier") : undefined}
        later={canMoveLater ? t("settings:moveDockLater") : undefined}
        rtl={direction === "rtl"}
        onMove={(before) => {
          tapFeedback();
          onMove(id, before);
        }}
      >
        {content}
      </DockDrag>
    );
  }

  return (
    <View style={styles.editor}>
      {(primary.length > 1 || social) && (
        <Ink kind="caption" muted>
          {t("settings:reorderDockHint")}
        </Ink>
      )}
      <View style={[styles.dock, { direction }]}>
        {order.map((section) => (
          <Animated.View
            key={section}
            layout={reduceMotion ? undefined : LinearTransition.springify()}
            style={section === "primary" && styles.primary}
          >
            {section === "primary" ? (
              <GlassSurface
                elevation="none"
                preset="control"
                style={styles.capsule}
              >
                {primary.map((id, index) => (
                  <Animated.View
                    key={id}
                    layout={
                      reduceMotion ? undefined : LinearTransition.springify()
                    }
                    style={styles.primary}
                  >
                    {drag(id, index > 0, index < primary.length - 1, item(id))}
                  </Animated.View>
                ))}
              </GlassSurface>
            ) : (
              drag(
                "social",
                socialPlacement === "after",
                socialPlacement === "before",
                <GlassSurface
                  elevation="none"
                  preset="control"
                  style={styles.capsule}
                >
                  {item("social")}
                </GlassSurface>,
              )
            )}
          </Animated.View>
        ))}
        <GlassSurface
          accessibilityLabel={label("profile")}
          elevation="none"
          preset="control"
          style={[styles.capsule, styles.profile]}
        >
          <Icon name="person" size={23} />
        </GlassSurface>
      </View>
    </View>
  );
}

function DockDrag({
  children,
  label,
  earlier,
  later,
  rtl,
  onMove,
}: {
  children: ReactNode;
  label: string;
  earlier: string | undefined;
  later: string | undefined;
  rtl: boolean;
  onMove: (before: boolean) => void;
}) {
  const { reduceMotion } = useTheme();
  const offset = useSharedValue(0);
  const dragging = useSharedValue(false);
  const direction = rtl ? -1 : 1;
  const pan = Gesture.Pan()
    .activeOffsetX([-10, 10])
    .failOffsetY([-10, 10])
    .onStart(() => dragging.set(true))
    .onUpdate(({ translationX }) => {
      const allowed = translationX * direction < 0 ? earlier : later;
      if (!reduceMotion)
        offset.set(allowed ? translationX : translationX * 0.12);
    })
    .onEnd(({ translationX, velocityX }) => {
      const travel = direction * (translationX + 0.1 * velocityX);
      if (travel < -38 && earlier) scheduleOnRN(onMove, true);
      else if (travel > 38 && later) scheduleOnRN(onMove, false);
    })
    .onFinalize(() => {
      offset.set(reduceMotion ? 0 : withSpring(0));
      dragging.set(false);
    });
  const style = useAnimatedStyle(() => ({
    transform: [{ translateX: offset.get() }],
    opacity: dragging.get() ? 0.8 : 1,
  }));
  return (
    <GestureDetector gesture={pan}>
      <Animated.View
        accessible
        accessibilityRole="adjustable"
        accessibilityLabel={label}
        accessibilityActions={[
          ...(earlier ? [{ name: "decrement", label: earlier }] : []),
          ...(later ? [{ name: "increment", label: later }] : []),
        ]}
        onAccessibilityAction={({ nativeEvent }) => {
          if (nativeEvent.actionName === "decrement" && earlier) onMove(true);
          if (nativeEvent.actionName === "increment" && later) onMove(false);
        }}
        style={style}
      >
        {children}
      </Animated.View>
    </GestureDetector>
  );
}

const styles = StyleSheet.create((theme) => ({
  editor: { gap: theme.space.sm, padding: theme.space.md },
  dock: { flexDirection: "row", alignItems: "center", gap: theme.space.xs },
  primary: { flex: 1 },
  capsule: {
    flexDirection: "row",
    minHeight: 52,
    minWidth: 48,
    alignItems: "center",
    justifyContent: "center",
    borderRadius: theme.radius.round,
    backgroundColor: theme.colors.selected,
  },
  item: {
    paddingHorizontal: theme.space.xs,
    minHeight: 48,
    minWidth: 48,
    alignItems: "center",
    justifyContent: "center",
    gap: 2,
  },
  profile: { width: 48 },
}));
