import { useState, type ComponentProps, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { Linking, Pressable, View, type LayoutChangeEvent } from "react-native";
import Animated from "react-native-reanimated";
import Transition from "react-native-screen-transitions";
import { StyleSheet } from "react-native-unistyles";
import { ProfileElement } from "@/components/navigation/profile-elements";
import { Icon, Ink, tapFeedback } from "@/components/ui/kit";
import { useLinkMenu } from "@/components/ui/link-menu";
import { useTheme } from "@/theme";
import { PersonAvatar } from "./person-avatar";
import { ProfileBannerArtwork } from "./profile-banner-artwork";

export function ProfileOverview({
  publicKey,
  name,
  hasName,
  publicName,
  handle,
  photo,
  banner,
  bannerHeight,
  nip05,
  verified,
  about,
  website,
  bot,
  morph,
  active,
  actions,
  children,
  bioExpanded,
  onToggleBio,
  onPhoto,
  onIdentity,
  favorite,
  favoriteLabel,
  onToggleFavorite,
  onLinkError,
  onLayout,
  onNameLayout,
  nameMotion,
  avatarMotion,
}: {
  publicKey: string;
  name: string;
  hasName: boolean;
  publicName?: string | null;
  handle?: string | null;
  photo?: string;
  banner?: string;
  bannerHeight: number;
  nip05?: string | null;
  verified: boolean;
  about?: string | null;
  website?: string | null;
  bot?: boolean | null;
  morph?: string;
  active: boolean;
  actions: ReactNode;
  children: ReactNode;
  bioExpanded: boolean;
  onToggleBio: () => void;
  onPhoto?: () => void;
  onIdentity: () => void;
  favorite?: boolean;
  favoriteLabel?: string;
  onToggleFavorite?: () => void;
  onLinkError: () => void;
  onLayout?: (event: LayoutChangeEvent) => void;
  onNameLayout: (event: LayoutChangeEvent) => void;
  nameMotion: ComponentProps<typeof Animated.View>["style"];
  avatarMotion: ComponentProps<typeof Animated.View>["style"];
}) {
  const menu = useLinkMenu(website ?? undefined);
  const openWebsite = () => {
    if (website) void Linking.openURL(website).catch(onLinkError);
  };
  const { t } = useTranslation(["contacts", "messenger"]);
  const { colors } = useTheme();
  const username = handle?.replace(/^@+/, "").trim();
  const secondaryName =
    publicName && publicName !== name && publicName !== username
      ? publicName
      : undefined;
  const secondaryHandle =
    username && username !== name ? `@${username}` : undefined;
  return (
    <View onLayout={onLayout}>
      <View style={[styles.banner, { height: bannerHeight }]}>
        <ProfileBannerArtwork source={banner} identityKey={publicKey} />
      </View>
      <View style={styles.body}>
        <View style={styles.avatarRow}>
          <Animated.View style={avatarMotion}>
            <Transition.Boundary
              id={`avatar:${publicKey}`}
              enabled={active}
              accessibilityRole={onPhoto ? "button" : undefined}
              accessibilityLabel={
                onPhoto ? t("messenger:viewProfilePhoto") : undefined
              }
              onPress={onPhoto}
              style={styles.avatar}
            >
              <ProfileElement
                profile={active ? morph : undefined}
                part="avatar"
              >
                <PersonAvatar
                  publicKey={publicKey}
                  name={name}
                  photo={photo}
                  animateArrival={!morph}
                  hasName={hasName}
                  size="xl"
                />
              </ProfileElement>
            </Transition.Boundary>
          </Animated.View>
          {favorite !== undefined && favoriteLabel && (
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={favoriteLabel}
              accessibilityState={{ selected: favorite }}
              hitSlop={4}
              onPress={() => {
                tapFeedback();
                onToggleFavorite?.();
              }}
              style={({ pressed }) => [
                styles.favoriteButton,
                favorite && styles.favoriteSelected,
                pressed && styles.favoritePressed,
              ]}
            >
              <Icon
                name={favorite ? "favorite" : "star"}
                size={20}
                color={favorite ? colors.accent : colors.text}
              />
            </Pressable>
          )}
          {actions}
        </View>
        <View style={styles.identity} onLayout={onNameLayout}>
          <Animated.View style={nameMotion}>
            <ProfileElement profile={active ? morph : undefined} part="name">
              <Ink
                kind="heading"
                accessibilityRole="header"
                numberOfLines={2}
                style={styles.name}
              >
                {name}
              </Ink>
            </ProfileElement>
          </Animated.View>
          {(secondaryName || secondaryHandle || nip05 || bot) && (
            <View style={styles.identityLine}>
              {(secondaryName || secondaryHandle) && (
                <Ink
                  kind="caption"
                  muted
                  style={styles.identityText}
                  numberOfLines={2}
                >
                  {[secondaryName, secondaryHandle].filter(Boolean).join(" · ")}
                </Ink>
              )}
              {nip05 && (
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel={t(
                    verified
                      ? "contacts:verifiedIdentifierDetails"
                      : "contacts:unverifiedIdentifierDetails",
                  )}
                  onPress={onIdentity}
                  hitSlop={8}
                  style={styles.indicator}
                >
                  <Icon name={verified ? "check" : "warning"} size={13} />
                </Pressable>
              )}
              {bot && (
                <Ink kind="caption" muted>
                  {t("messenger:bot")}
                </Ink>
              )}
            </View>
          )}
        </View>
        {about && (
          <ProfileBio
            key={about}
            text={about}
            expanded={bioExpanded}
            onToggle={onToggleBio}
          />
        )}
        {website && (
          <Pressable
            accessibilityRole="link"
            {...menu.bind({
              url: website,
              label: new URL(website).hostname,
              open: openWebsite,
            })}
            style={styles.link}
          >
            <Icon name="language" size={15} />
            <Ink kind="label" numberOfLines={1} style={styles.linkText}>
              {new URL(website).hostname}
            </Ink>
          </Pressable>
        )}
        {children}
      </View>
    </View>
  );
}

function ProfileBio({
  text,
  expanded,
  onToggle,
}: {
  text: string;
  expanded: boolean;
  onToggle: () => void;
}) {
  const { t } = useTranslation("contacts");
  const [truncated, setTruncated] = useState(false);
  return (
    <View>
      <Ink
        accessibilityElementsHidden
        importantForAccessibility="no"
        style={styles.bioMeasure}
        onTextLayout={({ nativeEvent }) => {
          setTruncated(nativeEvent.lines.length > 4);
        }}
      >
        {text}
      </Ink>
      <Ink selectable numberOfLines={expanded ? undefined : 4}>
        {text}
      </Ink>
      {(truncated || expanded) && (
        <Pressable
          accessibilityRole="button"
          accessibilityState={{ expanded }}
          onPress={() => {
            tapFeedback();
            onToggle();
          }}
          style={styles.readMore}
        >
          <Ink kind="label" style={styles.linkText}>
            {t(expanded ? "profileShowLess" : "profileShowMore")}
          </Ink>
        </Pressable>
      )}
    </View>
  );
}

const styles = StyleSheet.create(({ colors, radius, space }) => ({
  banner: { backgroundColor: colors.selected },
  body: { paddingHorizontal: space.md, paddingBottom: space.xs, gap: space.xs },
  avatarRow: {
    marginTop: -32,
    flexDirection: "row",
    alignItems: "flex-end",
    gap: space.sm,
  },
  avatar: {
    padding: 3,
    borderRadius: radius.round,
    backgroundColor: colors.background,
  },
  favoriteButton: {
    width: 44,
    height: 44,
    alignItems: "center",
    justifyContent: "center",
    borderRadius: radius.round,
    borderWidth: 1,
    borderColor: colors.line,
    backgroundColor: colors.raised,
  },
  favoriteSelected: {
    borderColor: colors.accent,
    backgroundColor: colors.selected,
  },
  favoritePressed: { opacity: 0.72 },
  identity: { gap: 2 },
  identityLine: {
    flexDirection: "row",
    alignItems: "center",
    flexWrap: "wrap",
    gap: space.xs,
  },
  identityText: { flexShrink: 1 },
  name: { fontWeight: "700" },
  indicator: {
    width: 23,
    height: 23,
    alignItems: "center",
    justifyContent: "center",
    borderRadius: radius.round,
    backgroundColor: colors.selected,
  },
  link: {
    flexDirection: "row",
    alignItems: "center",
    alignSelf: "flex-start",
    gap: space.xs,
    minHeight: 30,
    maxWidth: "100%",
  },
  linkText: { color: colors.accent, flexShrink: 1 },
  readMore: {
    minHeight: 32,
    alignSelf: "flex-start",
    justifyContent: "center",
  },
  bioMeasure: { position: "absolute", top: 0, start: 0, end: 0, opacity: 0 },
}));
