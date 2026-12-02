import { LinearGradient } from "expo-linear-gradient";
import { router, useRoute } from "expo-router";
import {
  useCallback,
  useState,
  useSyncExternalStore,
  type ComponentRef,
} from "react";
import {
  Pressable,
  findNodeHandle,
  useWindowDimensions,
  View,
  type LayoutRectangle,
  type ScrollView,
} from "react-native";
import Animated, {
  clamp,
  useAnimatedScrollHandler,
  useAnimatedStyle,
  useReducedMotion,
  useSharedValue,
} from "react-native-reanimated";
import { SkiaLiquidAbsorption } from "react-native-liquid-engine/skia";
import { useBlankStackStore } from "react-native-screen-transitions";
import {
  SafeAreaView,
  useSafeAreaInsets,
} from "react-native-safe-area-context";
import { StyleSheet } from "react-native-unistyles";
import { useTranslation } from "react-i18next";
import { ListGroup, ListRow } from "@/components/ui/list-group";
import {
  CategoryIcon,
  type SettingsCategory,
} from "@/components/ui/category-icon";
import { PersonAvatar } from "@/components/people/person-avatar";
import {
  settingsAvatarBorder,
  useSettingsAvatarMotion,
} from "@/components/people/settings-avatar-motion";
import { ProfileBannerArtwork } from "@/components/people/profile-banner-artwork";
import { usePerson } from "@/components/people/use-person";
import { useIdentitySheet } from "@/components/people/identity-sheet";
import {
  GlassBackdropLayer,
  GlassBackdropProvider,
} from "@/components/glassyui/lib/glass-backdrop";
import { GlassSurface } from "@/components/glassyui/glass-surface";
import { backButtonSize, GlassBackButton } from "@/components/ui/back-button";
import { Icon, Ink, tapFeedback } from "@/components/ui/kit";
import { ScreenInsets } from "@/components/ui/screen-insets";
import { useAvatar } from "@/core/avatars/use-avatar";
import { namespaces } from "@/i18n";
import { useFeatureEnabled, useLocal } from "@/services/local-context";
import { space, useTheme } from "@/theme";
import { CountBadge } from "@/components/kinetik/count-badge";
import { countSecurityItems } from "@/components/devices/presentation";

const bannerOverlap = 44;
const titleTravel = 24;
const fogTail = 56;

const categoryRows = [
  {
    category: "features",
    titleKey: "settings:featuresAndLayout",
    detailKey: "settings:categoryFeaturesHelp",
    route: "/settings/features",
  },
  {
    category: "social",
    titleKey: "social:title",
    detailKey: "social:settings.description",
    route: "/settings/social",
  },
  {
    category: "appearance",
    titleKey: "settings:appearance",
    detailKey: "settings:categoryAppearanceHelp",
    route: "/settings/appearance",
  },
  {
    category: "calls",
    titleKey: "settings:calls",
    detailKey: "settings:categoryCallsHelp",
    route: "/settings/calls",
  },
  {
    category: "audio",
    titleKey: "audio:settings",
    detailKey: "settings:categoryAudioHelp",
    route: "/settings/playback",
  },
  {
    category: "storage",
    titleKey: "storage:title",
    detailKey: "settings:categoryStorageHelp",
    route: "/settings/storage",
  },
  {
    category: "language",
    titleKey: "settings:language",
    detailKey: "settings:categoryLanguageHelp",
    route: "/settings/language",
  },
  {
    category: "identity",
    titleKey: "settings:identity",
    detailKey: "settings:categoryIdentityHelp",
    route: "/settings/identity",
  },
  {
    category: "devices",
    titleKey: "devices:title",
    detailKey: "devices:category",
    route: "/settings/devices",
  },
  {
    category: "privacy",
    titleKey: "settings:privacy",
    detailKey: "settings:categoryPrivacyHelp",
    route: "/settings/privacy",
  },
  {
    category: "connections",
    titleKey: "settings:connections",
    detailKey: "settings:categoryConnectionsHelp",
    route: "/settings/connections",
  },
  {
    category: "plugins",
    titleKey: "settings:plugins",
    detailKey: "settings:torrentsDescription",
    route: "/settings/plugins",
  },
  {
    category: "about",
    titleKey: "settings:about",
    detailKey: "settings:categoryAboutHelp",
    route: "/settings/about",
  },
] as const satisfies readonly {
  category: SettingsCategory;
  titleKey: string;
  detailKey: string;
  route: Parameters<typeof router.push>[0];
}[];

function CategoryRow({
  category,
  title,
  detail,
  count,
  onPress,
}: {
  category: SettingsCategory;
  title: string;
  detail: string;
  count?: number;
  onPress: () => void;
}) {
  return (
    <ListRow
      title={title}
      detail={detail}
      leading={<CategoryIcon category={category} />}
      trailing={count ? <CountBadge count={count} size="compact" /> : undefined}
      onPress={onPress}
      showChevron={false}
    />
  );
}

function BannerAction({
  icon,
  label,
  onPress,
}: {
  icon: "edit" | "qr";
  label: string;
  onPress: () => void;
}) {
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={label}
      onPress={() => {
        tapFeedback();
        onPress();
      }}
      style={({ pressed }) => [
        icon === "edit" && styles.editAction,
        pressed && styles.pressed,
      ]}
    >
      <GlassSurface
        preset="control"
        elevation="none"
        lensTint
        pointerEvents="none"
        style={[styles.bannerButton, icon === "qr" && styles.iconButton]}
      >
        <Icon name={icon} size={20} />
        {icon === "edit" && (
          <Ink kind="label" numberOfLines={2} style={styles.editLabel}>
            {label}
          </Ink>
        )}
      </GlassSurface>
    </Pressable>
  );
}

export default function Settings() {
  const { t } = useTranslation(namespaces);
  const { key } = useRoute();
  const glassActive = useBlankStackStore(
    (stack) => stack.scenesByKey[key]?.activity !== "inactive",
  );
  const socialEnabled = useFeatureEnabled("social");
  const { colors } = useTheme();
  const { height } = useWindowDimensions();
  const { top } = useSafeAreaInsets();
  const bannerHeight = top + Math.max(132, Math.min(170, height * 0.19));
  const identityOffset = bannerHeight - bannerOverlap;
  const headerBottom = top + space.sm + backButtonSize;
  const reduceMotion = useReducedMotion();
  const scrollY = useSharedValue(0);
  const [scrollTag, setScrollTag] = useState<number | null>(null);
  const scrollRef = useCallback(
    (view: ComponentRef<typeof ScrollView> | null) => {
      setScrollTag(findNodeHandle(view?.getNativeScrollRef()) ?? null);
    },
    [],
  );
  const [identityLayout, setIdentityLayout] = useState<LayoutRectangle | null>(
    null,
  );
  const [avatarLayout, setAvatarLayout] = useState<LayoutRectangle | null>(
    null,
  );
  const identityHeight = identityLayout?.height ?? 0;
  const onScroll = useAnimatedScrollHandler((event) => {
    scrollY.set(event.contentOffset.y);
  });
  const fogStyle = useAnimatedStyle(() => {
    const progress = clamp(scrollY.get() / fogTail, 0, 1);
    return { opacity: progress * progress * (3 - 2 * progress) };
  });
  const titleStyle = useAnimatedStyle(() => {
    const profileBottom = identityOffset + identityHeight;
    const revealAt = profileBottom - headerBottom;
    const progress = clamp(
      (scrollY.get() - revealAt + titleTravel) / titleTravel,
      0,
      1,
    );
    const eased = progress * progress * (3 - 2 * progress);
    return {
      opacity: eased,
      transform: [{ translateY: reduceMotion ? 0 : 8 * (1 - eased) }],
    };
  });
  const { identity, initialProfile, profileEditor, deviceController } =
    useLocal();
  const showIdentitySheet = useIdentitySheet();
  const attention = countSecurityItems(
    useSyncExternalStore(deviceController.subscribe, deviceController.getState),
  );
  const {
    photo: publishedPhoto,
    name,
    profile,
  } = usePerson(identity.publicKey);
  const publishedBanner = useAvatar(identity.publicKey, true, true, true);
  const { draft, photoPreview, bannerPreview } = useSyncExternalStore(
    profileEditor.subscribe,
    profileEditor.getSnapshot,
  );
  const displayName = draft?.name || name;
  const photo =
    draft?.photo.kind === "remove"
      ? undefined
      : (photoPreview ?? publishedPhoto);
  const banner =
    draft?.banner?.kind === "remove"
      ? undefined
      : (bannerPreview ?? publishedBanner);
  const hasName = Boolean(
    draft?.name || (profile ? profile.name : initialProfile.name),
  );
  // These layout positions exclude the scroll offset and parallax transform.
  const source =
    identityLayout && avatarLayout && avatarLayout.width > 0
      ? {
          x: identityLayout.x + avatarLayout.x,
          y: identityOffset + identityLayout.y + avatarLayout.y,
          width: avatarLayout.width,
          height: avatarLayout.height,
        }
      : null;
  const { avatarStyle, liquid, liquidStyle } = useSettingsAvatarMotion({
    scrollY,
    scrollTag,
    source,
    top,
    bannerHeight,
    reduceMotion,
    background: colors.background,
    publicKey: identity.publicKey,
    name: displayName,
    photo,
    hasName,
  });

  return (
    <ScreenInsets edges={["bottom"]} style={styles.screen}>
      <GlassBackdropProvider active={glassActive}>
        <GlassBackdropLayer style={styles.screen}>
          <Animated.ScrollView
            ref={scrollRef}
            bounces={false}
            overScrollMode="never"
            keyboardShouldPersistTaps="handled"
            keyboardDismissMode="on-drag"
            onScroll={onScroll}
            scrollEventThrottle={1}
          >
            <GlassBackdropProvider>
              <View pointerEvents="box-none" style={{ height: identityOffset }}>
                <GlassBackdropLayer
                  collapsable={false}
                  pointerEvents="none"
                  style={[styles.banner, { height: bannerHeight }]}
                >
                  <ProfileBannerArtwork source={banner} />
                </GlassBackdropLayer>
                <SafeAreaView
                  edges={["top", "left", "right"]}
                  pointerEvents="box-none"
                  style={styles.profileControls}
                >
                  <View style={styles.bannerActions}>
                    <BannerAction
                      icon="edit"
                      label={t("settings:editProfile")}
                      onPress={() => router.push("/settings/edit-profile")}
                    />
                    <BannerAction
                      icon="qr"
                      label={t("security:showIdentityQr")}
                      onPress={() => showIdentitySheet("qr")}
                    />
                  </View>
                </SafeAreaView>
              </View>
            </GlassBackdropProvider>
            <View style={styles.body}>
              <View pointerEvents="none" style={styles.bodyBackground} />
              <SafeAreaView edges={["left", "right"]} style={styles.content}>
                <View
                  style={styles.identity}
                  onLayout={(event) =>
                    setIdentityLayout(event.nativeEvent.layout)
                  }
                >
                  <View
                    onLayout={(event) =>
                      setAvatarLayout(event.nativeEvent.layout)
                    }
                  >
                    <Animated.View style={[styles.avatar, avatarStyle]}>
                      <PersonAvatar
                        size="xxl"
                        publicKey={identity.publicKey}
                        name={displayName}
                        photo={photo}
                        hasName={hasName}
                      />
                    </Animated.View>
                  </View>
                  <Ink
                    accessibilityRole="header"
                    kind={hasName ? "profileName" : "body"}
                    numberOfLines={2}
                    style={styles.name}
                  >
                    {displayName}
                  </Ink>
                </View>
                {[
                  categoryRows.slice(0, 7),
                  categoryRows.slice(7, 11),
                  categoryRows.slice(11),
                ].map((group) => (
                  <ListGroup key={group[0]?.category} dividers="none">
                    {group
                      .filter(
                        (row) => row.category !== "social" || socialEnabled,
                      )
                      .map((row) => (
                        <CategoryRow
                          key={row.category}
                          category={row.category}
                          title={t(row.titleKey)}
                          detail={
                            row.category === "devices" && attention
                              ? t("devices:attentionCount", {
                                  count: attention,
                                })
                              : t(row.detailKey)
                          }
                          count={
                            row.category === "devices" ? attention : undefined
                          }
                          onPress={() => router.push(row.route)}
                        />
                      ))}
                  </ListGroup>
                ))}
              </SafeAreaView>
            </View>
          </Animated.ScrollView>
        </GlassBackdropLayer>
        <View pointerEvents="box-none" style={styles.pinnedHeader}>
          <Animated.View
            pointerEvents="none"
            style={[styles.fog, { height: headerBottom + fogTail }, fogStyle]}
          >
            <LinearGradient
              colors={[
                colors.background,
                colors.background + "FC",
                colors.background + "ED",
                colors.background + "A8",
                colors.background + "38",
                colors.background + "00",
              ]}
              locations={[0, 0.36, 0.55, 0.74, 0.9, 1]}
              style={StyleSheet.absoluteFill}
            />
          </Animated.View>
          {liquid && (
            <Animated.View
              pointerEvents="none"
              style={[styles.avatarOverlay, liquidStyle]}
            >
              <SkiaLiquidAbsorption {...liquid} />
            </Animated.View>
          )}
          <SafeAreaView
            edges={["top", "left", "right"]}
            pointerEvents="box-none"
            style={styles.controls}
          >
            <GlassBackButton
              elevation="none"
              onPress={() => {
                if (router.canGoBack()) router.back();
                else router.replace("/");
              }}
            />
            <Animated.View
              pointerEvents="none"
              style={[styles.title, titleStyle]}
            >
              <Ink kind="heading" accessibilityRole="header" numberOfLines={1}>
                {t("navigation:settings")}
              </Ink>
            </Animated.View>
            <View pointerEvents="none" style={styles.headerSpacer} />
          </SafeAreaView>
        </View>
      </GlassBackdropProvider>
    </ScreenInsets>
  );
}

const styles = StyleSheet.create((theme) => ({
  screen: {
    flex: 1,
    backgroundColor: theme.colors.background,
  },
  banner: {
    position: "absolute",
    top: 0,
    start: 0,
    end: 0,
    overflow: "hidden",
    backgroundColor: theme.colors.selected,
  },
  pinnedHeader: { position: "absolute", top: 0, start: 0, end: 0 },
  fog: { position: "absolute", top: 0, start: 0, end: 0 },
  avatarOverlay: { ...StyleSheet.absoluteFillObject, direction: "ltr" },
  controls: {
    flexDirection: "row",
    alignItems: "center",
    paddingHorizontal: theme.space.lg,
    paddingTop: theme.space.sm,
    gap: theme.space.sm,
  },
  profileControls: {
    alignItems: "flex-end",
    paddingHorizontal: theme.space.lg,
    paddingTop: theme.space.sm,
  },
  title: { flex: 1, alignItems: "center" },
  headerSpacer: { width: backButtonSize },
  bannerActions: {
    flexDirection: "row",
    gap: theme.space.sm,
    flexShrink: 1,
  },
  bannerButton: {
    minHeight: backButtonSize,
    borderRadius: backButtonSize / 2,
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "center",
    paddingHorizontal: theme.space.md,
    gap: theme.space.xs,
  },
  iconButton: { width: backButtonSize, paddingHorizontal: 0 },
  editAction: { flexShrink: 1 },
  editLabel: { flexShrink: 1 },
  pressed: { opacity: 0.72 },
  body: { flex: 1 },
  bodyBackground: {
    ...StyleSheet.absoluteFillObject,
    top: bannerOverlap,
    backgroundColor: theme.colors.background,
  },
  content: {
    paddingHorizontal: theme.space.lg,
    paddingBottom: theme.space.xxl,
    gap: theme.space.md,
  },
  identity: {
    alignItems: "center",
    paddingHorizontal: theme.space.lg,
    paddingBottom: theme.space.sm,
  },
  name: { textAlign: "center", marginTop: theme.space.xs },
  avatar: {
    padding: settingsAvatarBorder,
    borderRadius: theme.radius.round,
    backgroundColor: theme.colors.background,
  },
}));
