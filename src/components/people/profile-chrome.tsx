import { useLayoutEffect, useId, useState, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import {
  I18nManager,
  Pressable,
  View,
  useWindowDimensions,
  type LayoutChangeEvent,
} from "react-native";
import { GlassBackdrop, GlassProvider } from "react-native-liquid-engine";
import Animated, {
  useAnimatedReaction,
  useAnimatedScrollHandler,
  useAnimatedStyle,
  useDerivedValue,
  useSharedValue,
} from "react-native-reanimated";
import { StyleSheet } from "react-native-unistyles";
import { scheduleOnRN } from "react-native-worklets";
import { GlassSurface } from "@/components/glassyui/glass-surface";
import {
  ProfileTabs,
  type ProfileTab,
} from "@/components/shared-media/profile-tabs";
import { ActionMenu, type ActionMenuProps } from "@/components/ui/action-menu";
import {
  backButtonSize,
  GlassBackButton,
  GlassHeaderIcon,
} from "@/components/ui/back-button";
import { Ink, tapFeedback } from "@/components/ui/kit";
import { useTheme } from "@/theme";
import { useTabPosition } from "@/components/ui/use-tab-position";
import { themes } from "@/theme/tokens";
import { PersonAvatar } from "./person-avatar";
import { ProfileActionControl, type ProfileAction } from "./profile-actions";

export type PersonProfileTab = "posts" | "media" | "groups";
const towardsEnd = I18nManager.isRTL ? -1 : 1;

function useProfilePageScroll(
  bannerHeight: number,
  barHeight: number,
  reduceMotion: boolean,
) {
  const y = useSharedValue(0);
  const overview = useSharedValue(0);
  const nameTop = useSharedValue(0);
  const onScroll = useAnimatedScrollHandler((event) =>
    y.set(event.contentOffset.y),
  );
  const onOverviewLayout = ({ nativeEvent }: LayoutChangeEvent) => {
    overview.set(nativeEvent.layout.height);
  };
  const onNameLayout = ({ nativeEvent }: LayoutChangeEvent) => {
    nameTop.set(nativeEvent.layout.y);
  };
  const identityProgress = useDerivedValue(() => {
    if (!nameTop.get()) return 0;
    const nameInViewport = bannerHeight + nameTop.get() - y.get();
    const distance = barHeight - nameInViewport;
    return Math.min(1, Math.max(0, distance / 30));
  });
  const nameMotion = useAnimatedStyle(() => ({
    opacity: 1 - identityProgress.get(),
    transform: [
      {
        translateX: reduceMotion ? 0 : towardsEnd * 24 * identityProgress.get(),
      },
      { translateY: reduceMotion ? 0 : 8 * identityProgress.get() },
    ],
  }));
  const avatarMotion = useAnimatedStyle(() => {
    const visibleHeight = bannerHeight - 32 + 86 - y.get();
    const t = Math.min(1, Math.max(0, (barHeight + 14 - visibleHeight) / 42));
    return {
      opacity: 1 - t,
      transform: [
        { translateX: reduceMotion ? 0 : towardsEnd * 24 * t },
        { scale: reduceMotion ? 1 : 1 - 0.33 * t },
      ],
    };
  });
  return {
    y,
    overview,
    identityProgress,
    onScroll,
    onOverviewLayout,
    onNameLayout,
    nameMotion,
    avatarMotion,
  };
}

export function useProfileChrome(tab: PersonProfileTab, customBanner: boolean) {
  const { fontScale } = useWindowDimensions();
  const { reduceMotion } = useTheme();
  const barHeight = Math.max(54, Math.ceil(24 * fontScale) + 16);
  const bannerHeight = customBanner ? 132 : 88;
  const posts = useProfilePageScroll(bannerHeight, barHeight, reduceMotion);
  const media = useProfilePageScroll(bannerHeight, barHeight, reduceMotion);
  const groups = useProfilePageScroll(bannerHeight, barHeight, reduceMotion);
  const {
    y: postsY,
    overview: postsOverview,
    identityProgress: postsProgress,
  } = posts;
  const {
    y: mediaY,
    overview: mediaOverview,
    identityProgress: mediaProgress,
  } = media;
  const {
    y: groupsY,
    overview: groupsOverview,
    identityProgress: groupsProgress,
  } = groups;
  const selected = useSharedValue(tab);
  useLayoutEffect(() => selected.set(tab), [selected, tab]);
  const offset = useDerivedValue(() => {
    const page = selected.get();
    return Math.max(
      0,
      page === "posts"
        ? postsY.get()
        : page === "media"
          ? mediaY.get()
          : groupsY.get(),
    );
  });
  const overviewHeight = useDerivedValue(() => {
    const page = selected.get();
    return page === "posts"
      ? postsOverview.get()
      : page === "media"
        ? mediaOverview.get()
        : groupsOverview.get();
  });
  const progress = useDerivedValue(() => {
    const page = selected.get();
    return page === "posts"
      ? postsProgress.get()
      : page === "media"
        ? mediaProgress.get()
        : groupsProgress.get();
  });
  const [tabHeight, setTabHeight] = useState(49);
  return {
    posts,
    media,
    groups,
    offset,
    overviewHeight,
    progress,
    barHeight,
    bannerHeight,
    tabHeight,
    setTabHeight,
  };
}

export function ProfileChrome({
  chrome,
  name,
  publicKey,
  photo,
  hasName,
  tabs,
  tab,
  onTabChange,
  onBack,
  onQr,
  onMenu,
  menu,
  primary,
  active,
  children,
}: {
  chrome: ReturnType<typeof useProfileChrome>;
  name: string;
  publicKey: string;
  photo?: string;
  hasName: boolean;
  tabs: readonly ProfileTab<PersonProfileTab>[];
  tab: PersonProfileTab;
  onTabChange: (tab: PersonProfileTab) => void;
  onBack?: () => void;
  onQr: () => void;
  onMenu: (id: string) => void;
  menu: ActionMenuProps["actions"];
  primary?: ProfileAction;
  active: boolean;
  children: ReactNode;
}) {
  const { t } = useTranslation(["contacts", "security"]);
  const { theme, reduceMotion, reduceTransparency } = useTheme();
  const { headerTint } = themes[theme].conversation.boop;
  const tabPosition = useTabPosition(
    Math.max(
      0,
      tabs.findIndex(({ key }) => key === tab),
    ),
  );
  const { offset, overviewHeight, progress, barHeight, setTabHeight } = chrome;
  const sourceId = useId();
  const [compact, setCompact] = useState(false);
  const showPrimary = compact && !!primary;
  const showQr = !showPrimary || menu.length === 0;
  const groupedActions = compact && (showPrimary || menu.length > 0);
  useAnimatedReaction(
    () => progress.get() >= 0.68,
    (next, previous) => {
      if (next !== previous) scheduleOnRN(setCompact, next);
    },
  );
  const actionsGlass = useAnimatedStyle(() => ({
    opacity: Math.max(0, (progress.get() - 0.5) * 2),
  }));
  const title = useAnimatedStyle(() => ({
    opacity: progress.get(),
  }));
  const avatar = useAnimatedStyle(() => ({
    transform: [
      {
        translateX: reduceMotion ? 0 : -towardsEnd * 14 * (1 - progress.get()),
      },
      { translateY: reduceMotion ? 0 : 8 * (1 - progress.get()) },
      { scale: reduceMotion ? 1 : 1 + 0.33 * (1 - progress.get()) },
    ],
  }));
  const titleName = useAnimatedStyle(() => ({
    transform: [
      {
        translateX: reduceMotion ? 0 : -towardsEnd * 22 * (1 - progress.get()),
      },
      { translateY: reduceMotion ? 0 : 12 * (1 - progress.get()) },
    ],
  }));
  const pinnedTabs = useAnimatedStyle(() => {
    const height = overviewHeight.get();
    return {
      opacity: height > 0 ? 1 : 0,
      transform: [{ translateY: Math.max(barHeight, height - offset.get()) }],
    };
  });

  return (
    <View style={styles.root}>
      <GlassProvider sourceId={sourceId} active={active && !reduceTransparency}>
        <GlassBackdrop
          sourceId={sourceId}
          style={StyleSheet.absoluteFill}
          collapsable={false}
        >
          {children}
        </GlassBackdrop>
        <Animated.View
          pointerEvents="box-none"
          style={[styles.tabs, pinnedTabs]}
          onLayout={({ nativeEvent }) =>
            setTabHeight(Math.ceil(nativeEvent.layout.height))
          }
        >
          <ProfileTabs
            tabs={tabs}
            value={tab}
            position={tabPosition}
            onChange={onTabChange}
            underline
          />
        </Animated.View>
        <View
          pointerEvents="box-none"
          style={[styles.bar, { minHeight: barHeight }]}
        >
          {onBack ? (
            <GlassBackButton
              onPress={onBack}
              elevation="none"
              lensTint={headerTint}
            />
          ) : (
            <View style={styles.backSpace} />
          )}
          <Animated.View
            pointerEvents="none"
            accessibilityElementsHidden={!compact}
            importantForAccessibility={compact ? "auto" : "no-hide-descendants"}
            style={[styles.title, title]}
          >
            <GlassSurface
              preset="control"
              elevation="none"
              lensTint={headerTint}
              style={[styles.capsule, styles.identityCapsule]}
            >
              <Animated.View style={avatar}>
                <PersonAvatar
                  size="xs"
                  publicKey={publicKey}
                  name={name}
                  photo={photo}
                  hasName={hasName}
                />
              </Animated.View>
              <Animated.View style={[styles.titleNameSlot, titleName]}>
                <Ink kind="label" numberOfLines={1} style={styles.titleName}>
                  {name}
                </Ink>
              </Animated.View>
            </GlassSurface>
          </Animated.View>
          <View pointerEvents="box-none" style={styles.actions}>
            {groupedActions && (
              <Animated.View
                pointerEvents="none"
                style={[StyleSheet.absoluteFill, actionsGlass]}
              >
                <GlassSurface
                  preset="control"
                  elevation="none"
                  lensTint={headerTint}
                  style={[StyleSheet.absoluteFill, styles.capsule]}
                />
              </Animated.View>
            )}
            {showPrimary && (
              <ProfileActionControl action={primary} active={active} />
            )}
            {showQr && (
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={t("security:showIdentityQr")}
                onPress={() => {
                  tapFeedback();
                  onQr();
                }}
                style={({ pressed }) => pressed && styles.pressed}
              >
                <GlassHeaderIcon
                  icon="qr"
                  elevation="none"
                  lensTint={headerTint}
                  grouped={groupedActions}
                />
              </Pressable>
            )}
            {menu.length > 0 && (
              <ActionMenu
                label={t("contacts:profileOptions")}
                actions={menu}
                onSelect={onMenu}
              >
                <GlassHeaderIcon
                  icon="more"
                  elevation="none"
                  lensTint={headerTint}
                  grouped={groupedActions}
                />
              </ActionMenu>
            )}
          </View>
        </View>
      </GlassProvider>
    </View>
  );
}

const styles = StyleSheet.create(({ radius, space }) => ({
  root: { flex: 1 },
  tabs: { position: "absolute", top: 0, start: 0, end: 0, zIndex: 2 },
  bar: {
    position: "absolute",
    top: 0,
    start: 0,
    end: 0,
    zIndex: 3,
    flexDirection: "row",
    alignItems: "center",
    gap: space.xs,
    paddingHorizontal: space.sm,
  },
  backSpace: { width: backButtonSize },
  capsule: { minHeight: backButtonSize, borderRadius: radius.round },
  title: { flex: 1, minWidth: 0 },
  identityCapsule: {
    flexDirection: "row",
    alignItems: "center",
    gap: space.xs,
    paddingStart: space.sm,
    paddingEnd: space.md,
    paddingVertical: space.xs,
  },
  actions: { flexDirection: "row", alignItems: "center", gap: space.xs },
  titleNameSlot: { flex: 1, minWidth: 0 },
  titleName: { fontWeight: "700" },
  pressed: { opacity: 0.72 },
}));
