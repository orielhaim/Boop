import {
  createContext,
  forwardRef,
  type ComponentRef,
  type ReactNode,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useState,
} from "react";
import { type TabListProps, type TabTriggerSlotProps } from "expo-router/ui";
import {
  BackHandler,
  Platform,
  Pressable,
  Text,
  View,
  type LayoutChangeEvent,
} from "react-native";
import { GestureDetector } from "react-native-gesture-handler";
import Animated, {
  interpolateColor,
  useAnimatedReaction,
  useAnimatedStyle,
  useDerivedValue,
  useSharedValue,
  withSpring,
  type SharedValue,
} from "react-native-reanimated";
import { glassResistance, type GlassScene } from "react-native-liquid-engine";
import {
  useSafeAreaFrame,
  useSafeAreaInsets,
} from "react-native-safe-area-context";
import { StyleSheet } from "react-native-unistyles";
import { scheduleOnRN, scheduleOnUI } from "react-native-worklets";
import {
  DockContentLens,
  GlassRenderer,
} from "@/components/glassyui/glass-renderer";
import { Icon } from "@/components/ui/icon";
import { tapFeedback } from "@/components/ui/tap-feedback";
import { useTheme } from "@/theme";
import {
  AVATAR_INSET,
  AVATAR_SIZE,
  EXPANDED_HEIGHT,
  MORPH_SPRING,
  type DockExpansion,
  type DockSection,
  type DockSectionPlacement,
  STRIP_INSET,
  dockExpansion,
  dockLensIntensity,
  dockSelectionWeight,
  dockOutgoingSection,
  dockSectionsCanMerge,
  interpolateDockExpansion,
  resolveDockFrame,
  resolveDockStripFrame,
  resolveDockThumbFrame,
  resolveDockWidth,
  resolvePrimaryDockItem,
} from "./dock-geometry";
import {
  animateDockSelection,
  LENS_SPRING,
  TINT_SPRING,
  useDockMotion,
} from "./dock-motion";
import { DockMorph } from "./dock-morph";
import { useDockGestures } from "./use-dock-gestures";

const GLASS_BLEED = 18;
const THUMB_HEIGHT = EXPANDED_HEIGHT - 2 * STRIP_INSET;
const TAB_ICON_SIZE = 22;
const SOCIAL_LABEL_GAP = 6;
const androidDock = Platform.OS === "android";
const DockTabsContext = createContext<{
  rtl: boolean;
  itemWidth: number;
  socialLayout: SharedValue<{ width: number; progress: number }> | null;
  select: (name: string) => void;
}>({ rtl: false, itemWidth: 0, socialLayout: null, select: () => {} });

export type DockItem = {
  name: string;
  label: string;
  renderIcon: (props: { tint: string; size: number }) => ReactNode;
  renderIconOverlay?: () => ReactNode;
};

type DockProps = Omit<TabListProps, "asChild" | "children"> & {
  children: ReactNode;
  socialChild?: ReactNode;
  items: readonly DockItem[];
  socialActive?: boolean;
  socialPresence: Readonly<Pick<SharedValue<number>, "get">>;
  primaryLabel: string;
  socialItem?: DockItem;
  socialPlacement?: DockSectionPlacement;
  bottomOffset: number;
  hidden: boolean;
  interactive: boolean;
  settingsCovered: Readonly<Pick<SharedValue<boolean>, "get">>;
  accountAvatar: ReactNode;
  accountLabel: string;
  accountName: string;
  direction: "ltr" | "rtl";
  settingsLabel: string;
  qrLabel: string;
  closeLabel: string;
  onSettingsPress: () => void;
  onQrPress: () => void;
  onTabSelect: (name: string) => void;
};

export function ExpandableDock({
  children,
  socialChild,
  style,
  items,
  socialActive,
  socialPresence,
  socialItem,
  socialPlacement = "after",
  bottomOffset,
  hidden,
  interactive,
  settingsCovered,
  accountAvatar,
  accountLabel,
  accountName,
  direction,
  settingsLabel,
  qrLabel,
  closeLabel,
  primaryLabel,
  onSettingsPress,
  onQrPress,
  onTabSelect,
  ...props
}: DockProps) {
  const { colors, reduceMotion, theme } = useTheme();
  const motion = useDockMotion();
  const tabOrder = items.map(({ name }) => name).join("\u0000");
  const tabNames = useMemo(
    () => (tabOrder ? tabOrder.split("\u0000") : []),
    [tabOrder],
  );
  const socialEnabled = Boolean(socialItem);
  const socialIsActive = socialEnabled && socialActive === true;
  const showPrimaryHighlight = items.length > 1;
  const insets = useSafeAreaInsets();
  const viewport = useSafeAreaFrame();
  const available = Math.max(0, viewport.width - insets.left - insets.right);
  const { width } = resolveDockWidth(available, items.length, socialEnabled);
  const left = insets.left + (available - width) / 2;
  const rtl = direction === "rtl";
  const closedFrame = resolveDockFrame(
    width,
    dockExpansion("primary"),
    rtl,
    socialEnabled,
    socialPlacement,
  );
  const openAccount = resolveDockFrame(
    width,
    dockExpansion("profile"),
    rtl,
    socialEnabled,
    socialPlacement,
  ).profile;
  const collapsedNav = closedFrame.nav;
  const closedAvatarX = closedFrame.profile.x + AVATAR_INSET;
  const openAvatarX =
    openAccount.x +
    (rtl ? openAccount.width - AVATAR_INSET - AVATAR_SIZE : AVATAR_INSET);
  const stripWidth = Math.max(0, collapsedNav.width - STRIP_INSET * 2);
  const itemCount = Math.max(items.length, 1);
  const itemWidth = stripWidth / itemCount;
  const transition = useSharedValue<{
    from: DockExpansion;
    to: DockSection;
  }>({
    from: dockExpansion(socialIsActive ? "social" : "primary"),
    to: socialIsActive ? "social" : "primary",
  });
  const transitionProgress = useSharedValue(1);
  const expansion = useDerivedValue(() => {
    const { from, to } = transition.get();
    return interpolateDockExpansion(from, to, transitionProgress.get());
  });
  const frame = useDerivedValue(() =>
    resolveDockFrame(
      width,
      expansion.get(),
      rtl,
      socialEnabled,
      socialPlacement,
    ),
  );
  const socialLayout = useDerivedValue(() => {
    const { social, socialFocus } = frame.get();
    return { width: social?.width ?? EXPANDED_HEIGHT, progress: socialFocus };
  });
  const stripClarity = useDerivedValue(() => 1 - frame.get().progress);
  const iconClarity = useDerivedValue(() => frame.get().progress);
  const profileClarity = useDerivedValue(() => frame.get().focus);
  const avatarClarity = useDerivedValue(
    () => 1 - Math.sin(Math.PI * profileClarity.get()),
  );

  const [profileOpen, setProfileOpen] = useState(false);
  useAnimatedReaction(
    () =>
      socialEnabled &&
      (motion.pageIntent.get()?.name ?? motion.committedRoute.get()) ===
        "social",
    (selected, previous) => {
      if (selected === previous) return;
      const target = Number(selected);
      motion.socialSelected.set(
        reduceMotion ? target : withSpring(target, LENS_SPRING),
      );
    },
  );
  useAnimatedReaction(
    (): { to: DockSection; covered: boolean } => {
      const covered = settingsCovered.get();
      if (!covered && motion.profileOpen.get())
        return { to: "profile", covered };
      const route =
        motion.pageIntent.get()?.name ?? motion.committedRoute.get();
      const to =
        socialEnabled && (route ? route === "social" : socialIsActive)
          ? "social"
          : "primary";
      return { to, covered };
    },
    ({ to, covered }) => {
      if (covered && motion.profileOpen.get()) {
        motion.profileOpen.set(false);
        scheduleOnRN(setProfileOpen, false);
      }
      const current = transition.get();
      if (covered) {
        transition.set({ from: dockExpansion(to), to });
        transitionProgress.set(1);
        return;
      }
      if (to === current.to) return;
      const from = interpolateDockExpansion(
        current.from,
        current.to,
        transitionProgress.get(),
      );
      transition.set({ from, to });
      transitionProgress.set(0);
      transitionProgress.set(
        reduceMotion
          ? 1
          : withSpring(1, { ...MORPH_SPRING, overshootClamping: true }),
      );
    },
  );
  useAnimatedReaction(
    () => motion.committedRoute.get(),
    (route) => {
      const name = resolvePrimaryDockItem(
        route === "social" ? motion.selectedName.get() : route,
        tabNames,
      );
      const index = tabNames.indexOf(name ?? "");
      if (index < 0) return;
      const initial = !motion.selectedName.get();
      motion.selectedName.set(name);
      motion.selectedIndex.set(index);
      const intent = motion.pageIntent.get()?.name;
      if (!motion.dragging.get() && (!intent || intent === route))
        animateDockSelection(motion, index, reduceMotion || initial);
    },
  );
  const setProfile = useCallback(
    (open: boolean) => {
      setProfileOpen(open);
      scheduleOnUI(() => {
        "worklet";
        motion.profileOpen.set(open);
      });
    },
    [motion],
  );
  const closeProfile = useCallback(() => setProfile(false), [setProfile]);
  useEffect(() => {
    if (!profileOpen || !interactive) return;
    if (hidden) {
      const pending = requestAnimationFrame(closeProfile);
      return () => cancelAnimationFrame(pending);
    }
    const subscription = BackHandler.addEventListener(
      "hardwareBackPress",
      () => {
        closeProfile();
        return true;
      },
    );
    return () => subscription.remove();
  }, [closeProfile, hidden, interactive, profileOpen]);

  const commitSelection = useCallback(
    (name: string) => {
      setProfileOpen(false);
      onTabSelect(name);
    },
    [onTabSelect],
  );
  const { gesture, pointer, select, press, touchOrigin } = useDockGestures({
    frame,
    motion,
    primary: tabNames,
    socialEnabled,
    stripWidth,
    reduceMotion,
    onSelect: commitSelection,
  });
  const primaryFolded = profileOpen || socialIsActive;

  const glass = useDerivedValue(() => {
    const { nav, social, profile } = frame.get();
    const { from, to } = transition.get();
    const fromSection = dockOutgoingSection(from, to);
    const primary = { section: "primary" as const, rect: nav };
    const account = { section: "profile" as const, rect: profile };
    const socialSection = social && {
      section: "social" as const,
      rect: social,
    };
    const sections = socialSection
      ? [primary, socialSection, account]
      : [primary, account];
    const light = { x: width * 0.38 + GLASS_BLEED, y: GLASS_BLEED - 68 };
    const isolated: GlassScene["shapes"][number][] = [];
    const merging: GlassScene["shapes"][number][] = [];
    const join =
      !reduceMotion &&
      fromSection !== undefined &&
      dockSectionsCanMerge(fromSection, to, socialEnabled, socialPlacement);
    const progress = transitionProgress.get();
    const mergeSmoothness =
      join && progress > 0 && progress < 1
        ? 31 * Math.sin(Math.PI * progress)
        : 0;
    sections.forEach(({ section, rect }) => {
      const shape = {
        ...rect,
        x: rect.x + GLASS_BLEED,
        y: rect.y + GLASS_BLEED,
      };
      (join && (section === fromSection || section === to)
        ? merging
        : isolated
      ).push(shape);
    });
    const coatingProgress =
      androidDock && socialEnabled ? socialPresence.get() : 0;
    const power = reduceMotion
      ? 0
      : Math.max(0, press.get()) * (1 - frame.get().progress);
    const touch =
      power > 0.002
        ? {
            x: pointer.get().x + GLASS_BLEED,
            y: pointer.get().y + GLASS_BLEED,
            radius: 48,
            intensity: power * 0.76,
          }
        : undefined;
    return {
      isolated: { shapes: isolated, light, coatingProgress, pointer: touch },
      // For opposing tangent fields, Gaussian depth is sigma * sqrt(2/pi).
      // Match the peak neck depth of the original 31-point polynomial union.
      merging: {
        shapes: merging,
        fusionSigma: mergeSmoothness * 0.31333,
        mergeSmoothness,
        light,
        coatingProgress,
        pointer: touch,
      },
    };
  });
  const isolatedGlass = useDerivedValue(() => glass.get().isolated);
  const mergingGlass = useDerivedValue(() => glass.get().merging);

  const thumb = useDerivedValue(() => {
    const { nav, progress } = frame.get();
    const speed = reduceMotion ? 0 : motion.dragVelocity.get();
    const lift = reduceMotion ? 0 : Math.max(0, press.get()) * (1 - progress);
    const dragStretch = glassResistance(Math.abs(speed) * 0.011, 14) * lift;
    return resolveDockThumbFrame(
      nav,
      itemCount,
      Math.min(itemCount - 1, Math.max(0, motion.slide.state.get().value)),
      progress,
      dragStretch,
      THUMB_HEIGHT,
      lift,
    );
  });
  const pressure = useDerivedValue(() => {
    if (!showPrimaryHighlight || reduceMotion || press.get() <= 0)
      return { surface: 0, content: 0 };
    return dockLensIntensity(
      motion.slide.state.get().value,
      touchOrigin.get(),
      press.get(),
    );
  });
  const lensIntensity = useDerivedValue(
    () => pressure.get().surface * stripClarity.get(),
  );
  const lensScene = useDerivedValue(() => {
    const shape = thumb.get();
    return {
      shapes:
        lensIntensity.get() > 0.01
          ? [{ ...shape, x: shape.x + GLASS_BLEED, y: shape.y + GLASS_BLEED }]
          : [],
      light: { x: shape.x + shape.width / 2 + GLASS_BLEED, y: 0 },
    };
  });
  const contentLensIntensity = useDerivedValue(
    () => pressure.get().content * stripClarity.get(),
  );
  const contentLensScene = useDerivedValue(() => {
    if (contentLensIntensity.get() <= 0.01) return { shapes: [] };
    const shape = thumb.get();
    const { nav } = frame.get();
    const speed = motion.dragVelocity.get();
    const center = shape.x - nav.x + shape.width / 2;
    const stretch = glassResistance(Math.abs(speed) * 0.005, 5);
    return {
      lens: {
        exposure: { x: glassResistance(speed / 32, 32), y: 0 },
        reflection: lensIntensity.get() * (theme === "dark" ? 0.76 : 0.9),
      },
      lights: [
        {
          x: center - 28 + glassResistance(speed * 0.06, 38),
          y: -12,
          intensity: 1,
        },
        { x: center + 32, y: EXPANDED_HEIGHT + 15, intensity: 0.64 },
      ],
      shapes: [
        {
          ...shape,
          x: shape.x - nav.x,
          y: shape.y - nav.y,
          cornerAxes: [shape.radius + stretch, shape.radius] as const,
        },
      ],
    };
  });
  const lensAppearance = useAnimatedStyle(() => ({
    opacity: lensIntensity.get(),
  }));
  const shadowAppearance = useAnimatedStyle(() => ({
    opacity: 0.54 + 0.46 * lensIntensity.get(),
    borderRadius: thumb.get().radius,
  }));
  const thumbAppearance = useAnimatedStyle(() => {
    const t = thumb.get();
    const intensity = lensIntensity.get();
    return {
      width: t.width,
      height: t.height,
      borderRadius: t.radius,
      transform: [{ translateX: t.x }, { translateY: t.y }],
      opacity: stripClarity.get() * (androidDock ? 1 : 1 - intensity),
    };
  });
  const stripStyle = useAnimatedStyle(() => {
    const { nav, progress } = frame.get();
    const strip = resolveDockStripFrame(nav, progress);
    return { left: strip.x - nav.x, width: strip.width };
  });

  const navStyle = useAnimatedStyle(() => {
    const { nav } = frame.get();
    return {
      left: nav.x,
      width: nav.width,
    };
  });
  const profileStyle = useAnimatedStyle(() => {
    const { profile, focus } = frame.get();
    return {
      left: profile.x,
      width: profile.width,
      opacity: focus > 0 ? 1 : 0,
    };
  });
  const socialStyle = useAnimatedStyle(() => {
    const social = frame.get().social;
    return social
      ? {
          left: social.x,
          width: social.width,
          display: "flex",
        }
      : { display: "none" as const };
  });
  const avatarStyle = useAnimatedStyle(() => {
    const p = profileClarity.get();
    return {
      left: closedAvatarX + (openAvatarX - closedAvatarX) * p,
    };
  });

  return (
    <DockTabsContext.Provider value={{ rtl, itemWidth, socialLayout, select }}>
      <View
        {...props}
        pointerEvents={interactive ? "box-none" : "none"}
        accessibilityElementsHidden={!interactive}
        importantForAccessibility={interactive ? "auto" : "no-hide-descendants"}
        style={[styles.root, style, hidden && styles.hidden]}
      >
        {profileOpen && (
          <Pressable
            accessible={false}
            importantForAccessibility="no"
            style={StyleSheet.absoluteFill}
            onPress={closeProfile}
          />
        )}
        <GestureDetector gesture={gesture}>
          <View
            collapsable={false}
            pointerEvents="box-none"
            onAccessibilityEscape={closeProfile}
            style={[styles.stage, { left, width, bottom: bottomOffset }]}
          >
            <GlassRenderer
              preset="dock"
              scene={isolatedGlass}
              shapeCount={socialEnabled ? 3 : 2}
              style={styles.glass}
            />
            <GlassRenderer
              preset="dock"
              scene={mergingGlass}
              shapeCount={2}
              style={styles.glass}
            />
            {showPrimaryHighlight && (
              <Animated.View
                pointerEvents="none"
                style={[
                  styles.thumb,
                  {
                    backgroundColor:
                      theme === "dark"
                        ? "rgba(255,255,255,0.13)"
                        : "rgba(20,24,32,0.06)",
                  },
                  thumbAppearance,
                ]}
              >
                <Animated.View
                  style={[
                    styles.thumbRelief,
                    theme === "dark"
                      ? styles.thumbReliefDark
                      : styles.thumbReliefLight,
                    shadowAppearance,
                  ]}
                />
              </Animated.View>
            )}
            {!androidDock && showPrimaryHighlight && (
              <Animated.View
                pointerEvents="none"
                style={[styles.glass, lensAppearance]}
              >
                <GlassRenderer
                  preset="lens"
                  scene={lensScene}
                  shapeCount={1}
                  style={StyleSheet.absoluteFill}
                />
              </Animated.View>
            )}
            <Animated.View style={[styles.clip, navStyle]} collapsable={false}>
              <DockContentLens
                scene={contentLensScene}
                intensity={contentLensIntensity}
                enabled={showPrimaryHighlight && !reduceMotion}
                style={StyleSheet.absoluteFill}
                pointerEvents="box-none"
              >
                <DockMorph
                  clarity={stripClarity}
                  minScale={1}
                  reduceMotion={reduceMotion}
                  pointerEvents={primaryFolded ? "none" : "auto"}
                  accessibilityElementsHidden={primaryFolded}
                  importantForAccessibility={
                    primaryFolded ? "no-hide-descendants" : "auto"
                  }
                  style={[styles.strip, stripStyle]}
                >
                  <View style={styles.tabRow}>{children}</View>
                </DockMorph>
              </DockContentLens>
              <DockMorph
                clarity={iconClarity}
                minScale={1}
                reduceMotion={reduceMotion}
                pointerEvents={primaryFolded ? "auto" : "none"}
                accessibilityElementsHidden={!primaryFolded}
                importantForAccessibility={
                  primaryFolded ? "auto" : "no-hide-descendants"
                }
                style={[
                  styles.activeGlyph,
                  styles.foldedAction,
                  rtl ? { right: 0 } : { left: 0 },
                ]}
              >
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel={
                    socialIsActive ? primaryLabel : closeLabel
                  }
                  onPress={(event) => {
                    if (
                      Platform.OS !== "web" &&
                      event.nativeEvent.changedTouches?.length
                    )
                      return;
                    const name = resolvePrimaryDockItem(
                      motion.selectedName.get(),
                      tabNames,
                    );
                    if (name) select(name);
                  }}
                  style={styles.foldedAction}
                >
                  {items.map((item) => (
                    <CollapsedGlyph
                      key={item.name}
                      item={item}
                      availableNames={tabNames}
                      fallbackName={tabNames[0]}
                      color={colors.text}
                    />
                  ))}
                </Pressable>
              </DockMorph>
            </Animated.View>
            {socialItem && socialChild && (
              <Animated.View
                collapsable={false}
                style={[styles.clip, socialStyle]}
              >
                {socialChild}
              </Animated.View>
            )}
            <Animated.View
              pointerEvents={profileOpen ? "box-none" : "none"}
              style={[styles.clip, profileStyle]}
              accessibilityElementsHidden={!profileOpen}
              importantForAccessibility={
                profileOpen ? "auto" : "no-hide-descendants"
              }
            >
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={settingsLabel}
                accessibilityHint={accountName}
                onPress={onSettingsPress}
                style={[styles.details, { direction }]}
              >
                <DockMorph
                  clarity={profileClarity}
                  minScale={0.78}
                  reduceMotion={reduceMotion}
                  pointerEvents="none"
                  style={styles.detailButton}
                >
                  <View style={styles.profileRow}>
                    <Text
                      numberOfLines={1}
                      style={[styles.name, { color: colors.text }]}
                    >
                      {accountName}
                    </Text>
                    <Text
                      numberOfLines={1}
                      style={[styles.caption, { color: colors.muted }]}
                    >
                      {settingsLabel}
                    </Text>
                  </View>
                </DockMorph>
              </Pressable>
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={qrLabel}
                onPress={() => {
                  closeProfile();
                  onQrPress();
                }}
                style={[styles.qr, rtl ? { left: 6 } : { right: 6 }]}
              >
                <DockMorph
                  clarity={profileClarity}
                  minScale={0.5}
                  reduceMotion={reduceMotion}
                  pointerEvents="none"
                  style={styles.detailButton}
                >
                  <View style={[styles.profileRow, styles.centered]}>
                    <View
                      style={[
                        styles.qrFace,
                        {
                          backgroundColor:
                            theme === "dark"
                              ? "rgba(255,255,255,0.12)"
                              : "rgba(20,24,32,0.06)",
                        },
                      ]}
                    >
                      <Icon name="qr" size={18} color={colors.text} />
                    </View>
                  </View>
                </DockMorph>
              </Pressable>
            </Animated.View>
            <Animated.View style={[styles.avatar, avatarStyle]}>
              <Pressable
                accessibilityLabel={accountLabel}
                accessibilityRole="button"
                accessibilityHint={accountName}
                accessibilityState={{ expanded: profileOpen }}
                hitSlop={3}
                onPress={() => {
                  tapFeedback();
                  setProfile(!profileOpen);
                }}
                style={styles.glyphButton}
              >
                <DockMorph
                  clarity={avatarClarity}
                  minScale={0.9}
                  blur={14}
                  fade={false}
                  reduceMotion={reduceMotion}
                  style={styles.avatarContent}
                >
                  {accountAvatar}
                </DockMorph>
              </Pressable>
            </Animated.View>
          </View>
        </GestureDetector>
      </View>
    </DockTabsContext.Provider>
  );
}

function CollapsedGlyph({
  item,
  availableNames,
  fallbackName,
  color,
}: {
  item: DockItem;
  availableNames: readonly string[];
  fallbackName: string | undefined;
  color: string;
}) {
  const { selectedName } = useDockMotion();
  const visibility = useAnimatedStyle(() => ({
    opacity:
      selectedName.get() === item.name ||
      (!availableNames.includes(selectedName.get() ?? "") &&
        item.name === fallbackName)
        ? 1
        : 0,
  }));
  return (
    <Animated.View
      pointerEvents="none"
      style={[styles.glyphButton, StyleSheet.absoluteFill, visibility]}
    >
      {item.renderIcon({ size: 22, tint: color })}
    </Animated.View>
  );
}

type DockTabButtonProps = Omit<TabTriggerSlotProps, "ref"> & {
  item: DockItem;
  index: number;
};

export const DockTabButton = forwardRef<
  ComponentRef<typeof View>,
  DockTabButtonProps
>(function DockTabButton({ item, index, isFocused, ...props }, ref) {
  const { colors, reduceMotion } = useTheme();
  const motion = useDockMotion();
  const { rtl, itemWidth, socialLayout, select } = useContext(DockTabsContext);
  const isSocial = item.name === "social";
  const socialLabelWidth = useSharedValue(0);
  const measureSocialLabel = useCallback(
    (event: LayoutChangeEvent) => {
      socialLabelWidth.set(event.nativeEvent.layout.width);
    },
    [socialLabelWidth],
  );
  const tint = useSharedValue(Number(!!isFocused));
  useAnimatedReaction(
    () => {
      if (isSocial || !motion.selectedName.get()) return null;
      const direct = motion.dragging.get();
      const weight = dockSelectionWeight(
        index,
        motion.slide.target.get(),
        direct ? motion.slide.state.get().value : undefined,
      );
      return { direct, weight };
    },
    (next, previous) => {
      if (
        !next ||
        (next.weight === previous?.weight && next.direct === previous.direct)
      )
        return;
      tint.set(
        next.direct || !previous || reduceMotion
          ? next.weight
          : withSpring(next.weight, TINT_SPRING),
      );
    },
  );
  const selectedWeight = useDerivedValue(() => {
    const social = Math.min(1, Math.max(0, motion.socialSelected.get()));
    return isSocial
      ? social
      : Math.min(1, Math.max(0, tint.get())) * (1 - social);
  });
  const idleIcon = useAnimatedStyle(() => ({
    opacity: 1 - selectedWeight.get() ** 2,
  }));
  const selectedIcon = useAnimatedStyle(() => ({
    opacity: 1 - (1 - selectedWeight.get()) ** 2,
  }));
  const labelAppearance = useAnimatedStyle(() => ({
    color: interpolateColor(
      selectedWeight.get(),
      [0, 1],
      [colors.text, colors.accent],
    ),
  }));
  const socialArtwork = useDerivedValue(() => {
    const layout = socialLayout?.get();
    const progress = layout?.progress ?? 0;
    const sectionWidth = layout?.width ?? EXPANDED_HEIGHT;
    const scale = 1.14;
    const compactLeft = (EXPANDED_HEIGHT - TAB_ICON_SIZE * scale) / 2;
    const iconWidth = TAB_ICON_SIZE * scale;
    const expandedLeft = Math.max(
      8,
      (sectionWidth - (iconWidth + SOCIAL_LABEL_GAP + socialLabelWidth.get())) /
        2,
    );
    const left = compactLeft + (expandedLeft - compactLeft) * progress;
    return { progress, scale, left, iconWidth };
  });
  const socialIconPosition = useAnimatedStyle(() => {
    const { scale, left, iconWidth } = socialArtwork.get();
    const iconOrigin = left + (iconWidth - TAB_ICON_SIZE) / 2;
    return {
      transform: [
        {
          translateX: (iconOrigin - 8) * (rtl ? -1 : 1),
        },
        { scale },
      ],
    };
  });
  const socialLabelAppearance = useAnimatedStyle(() => {
    const { progress, left, iconWidth } = socialArtwork.get();
    return {
      opacity: progress,
      transform: [
        {
          translateX: (left + iconWidth + SOCIAL_LABEL_GAP) * (rtl ? -1 : 1),
        },
      ],
    };
  });
  return (
    <Pressable
      {...props}
      ref={ref}
      accessibilityRole="tab"
      accessibilityState={{ selected: isFocused }}
      onLongPress={undefined}
      onPress={(event) => {
        if (Platform.OS !== "web" && event.nativeEvent.changedTouches?.length)
          return;
        select(item.name);
      }}
      style={(state) => [
        typeof props.style === "function" ? props.style(state) : props.style,
        styles.tabButton,
        isSocial && styles.socialButton,
        isSocial && { direction: rtl ? "rtl" : "ltr" },
      ]}
    >
      <Animated.View style={[styles.glyph, isSocial && socialIconPosition]}>
        <Animated.View
          pointerEvents="none"
          style={[StyleSheet.absoluteFill, idleIcon]}
        >
          {item.renderIcon({ tint: colors.text, size: TAB_ICON_SIZE })}
        </Animated.View>
        <Animated.View
          pointerEvents="none"
          style={[StyleSheet.absoluteFill, selectedIcon]}
        >
          {item.renderIcon({ tint: colors.accent, size: TAB_ICON_SIZE })}
        </Animated.View>
        {item.renderIconOverlay && (
          <View pointerEvents="none" style={StyleSheet.absoluteFill}>
            {item.renderIconOverlay()}
          </View>
        )}
      </Animated.View>
      {isSocial ? (
        <Animated.View
          accessible={false}
          pointerEvents="none"
          style={[styles.socialLabel, socialLabelAppearance]}
        >
          <Animated.Text
            accessible={false}
            onLayout={measureSocialLabel}
            style={[styles.socialLabelText, labelAppearance]}
          >
            {item.label}
          </Animated.Text>
        </Animated.View>
      ) : (
        <Animated.Text
          accessible={false}
          pointerEvents="none"
          numberOfLines={1}
          style={[styles.label, { width: itemWidth * 0.96 }, labelAppearance]}
        >
          {item.label}
        </Animated.Text>
      )}
    </Pressable>
  );
});

const styles = StyleSheet.create({
  root: { ...StyleSheet.absoluteFill, zIndex: 20 },
  hidden: { display: "none" },
  stage: { position: "absolute", height: EXPANDED_HEIGHT, direction: "ltr" },
  glass: {
    position: "absolute",
    left: -GLASS_BLEED,
    top: -GLASS_BLEED,
    right: -GLASS_BLEED,
    bottom: -GLASS_BLEED,
  },
  clip: {
    position: "absolute",
    top: 0,
    height: EXPANDED_HEIGHT,
    borderRadius: EXPANDED_HEIGHT / 2,
    overflow: "hidden",
  },
  strip: {
    position: "absolute",
    top: 0,
    height: EXPANDED_HEIGHT,
  },
  tabRow: { flex: 1, flexDirection: "row" },
  thumb: {
    position: "absolute",
    left: 0,
    top: 0,
  },
  thumbRelief: {
    ...StyleSheet.absoluteFill,
    borderWidth: StyleSheet.hairlineWidth,
  },
  thumbReliefLight: {
    borderColor: "rgba(255,255,255,0.68)",
    boxShadow:
      "0px 1px 3px rgba(32,42,59,0.21), 0px 3px 9px rgba(32,42,59,0.13)",
  },
  thumbReliefDark: {
    borderColor: "rgba(255,255,255,0.18)",
    boxShadow: "0px 1px 3px rgba(0,0,0,0.48), 0px 3px 10px rgba(0,0,0,0.26)",
  },
  tabButton: {
    flex: 1,
    flexDirection: "column",
    alignItems: "center",
    justifyContent: "center",
    gap: 2,
    minWidth: 0,
  },
  socialButton: {
    flexDirection: "row",
    justifyContent: "flex-start",
    paddingHorizontal: 8,
  },
  glyph: {
    width: TAB_ICON_SIZE,
    height: TAB_ICON_SIZE,
    alignItems: "center",
    justifyContent: "center",
  },
  label: {
    fontSize: 12,
    lineHeight: 15,
    includeFontPadding: false,
    fontWeight: "500",
    textAlign: "center",
  },
  socialLabel: {
    position: "absolute",
    start: 0,
    top: 0,
    bottom: 0,
    justifyContent: "center",
    alignItems: "flex-start",
    alignSelf: "flex-start",
  },
  socialLabelText: {
    flexShrink: 0,
    fontSize: 15,
    lineHeight: 20,
    fontWeight: "600",
    textAlign: "start",
  },
  activeGlyph: {
    position: "absolute",
    top: 0,
  },
  foldedAction: {
    width: EXPANDED_HEIGHT,
    height: EXPANDED_HEIGHT,
  },
  glyphButton: { flex: 1, justifyContent: "center", alignItems: "center" },
  avatar: {
    position: "absolute",
    top: AVATAR_INSET,
    width: AVATAR_SIZE,
    height: AVATAR_SIZE,
  },
  avatarContent: { width: AVATAR_SIZE, height: AVATAR_SIZE },
  details: {
    position: "absolute",
    left: 0,
    right: 0,
    top: 0,
    height: EXPANDED_HEIGHT,
    paddingStart: AVATAR_INSET + AVATAR_SIZE + 10,
    paddingEnd: 58,
  },
  detailButton: { height: EXPANDED_HEIGHT, minWidth: 0 },
  profileRow: { height: EXPANDED_HEIGHT, justifyContent: "center" },
  centered: { alignItems: "center" },
  name: { fontSize: 16, fontWeight: "600" },
  caption: { fontSize: 11, fontWeight: "500" },
  qr: {
    position: "absolute",
    width: 48,
    top: 0,
    height: EXPANDED_HEIGHT,
    alignItems: "center",
  },
  qrFace: {
    width: 40,
    aspectRatio: 1,
    borderRadius: 20,
    alignItems: "center",
    justifyContent: "center",
  },
});
