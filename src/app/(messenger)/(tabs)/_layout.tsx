import {
  DockTabButton,
  ExpandableDock,
  type DockItem,
} from "@/components/navigation/expandable-dock";
import {
  animateDockSelection,
  DockMinimizeProvider,
  useDockMotion,
} from "@/components/navigation/dock-motion";
import { router, useIsFocused } from "expo-router";
import { TabTrigger, useTabsWithTriggers } from "expo-router/ui";
import { DirectionalTabs } from "@/components/navigation/directional-tabs";
import { dockPhysicalOrder } from "@/components/navigation/dock-geometry";
import {
  resolveTabPressTarget,
  tabActionMotion,
  type TabFrame,
} from "@/components/navigation/tab-travel";
import { TabFabVisibility } from "@/components/navigation/tab-fab-visibility";
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useState,
} from "react";
import { useTranslation } from "react-i18next";
import { StyleSheet, View } from "react-native";
import { useKeyboardState } from "react-native-keyboard-controller";
import Animated, {
  useAnimatedStyle,
  useDerivedValue,
  useSharedValue,
} from "react-native-reanimated";
import { useScreenAnimation } from "react-native-screen-transitions";
import { scheduleOnUI } from "react-native-worklets";
import { Icon, tapFeedback } from "@/components/ui/kit";
import { CountBadge } from "@/components/kinetik/count-badge";
import { MorphFab } from "@/components/ui/molecules/morph-fab";
import { ScreenInsets } from "@/components/ui/screen-insets";
import { useIdentitySheet } from "@/components/people/identity-sheet";
import { useSocialTermsAccepted } from "@/components/social/terms";
import { PersonAvatar } from "@/components/people/person-avatar";
import { usePerson } from "@/components/people/use-person";
import {
  TabBarInsetProvider,
  useTabBarBottomOffset,
} from "@/components/ui/tab-bar-insets";
import { useAccountMarmotWindow } from "@/components/messages/marmot-window";
import { useMarmotChatLists } from "@/components/messages/marmot-chat-lists";
import { marmot } from "@/core/marmot/native";
import { directionFor, namespaces, resolveLanguage } from "@/i18n";
import { useFeatureNavigation, useLocal } from "@/services/local-context";
import {
  featureHrefs,
  featureNavigation,
  type FeatureDestination,
} from "@/core/features/navigation";
import { useTheme } from "@/theme";
import { themes } from "@/theme/tokens";
import {
  GlassBackdropProvider,
  GlassBackdropTarget,
} from "@/components/glassyui/lib/glass-backdrop";

export default function TabLayout() {
  return (
    <DockMinimizeProvider>
      <DockNavigator />
    </DockMinimizeProvider>
  );
}

function DockNavigator() {
  const dockMotion = useDockMotion();
  const { pageIntent } = dockMotion;
  const focused = useIsFocused();
  const bottomOffset = useTabBarBottomOffset();
  const keyboardVisible = useKeyboardState((state) => state.isVisible);
  const { t, i18n } = useTranslation(namespaces);
  const direction = directionFor(resolveLanguage(i18n.resolvedLanguage));
  const { colors, reduceMotion, theme } = useTheme();
  const { features, identity, initialProfile } = useLocal();
  const {
    name: accountName,
    photo,
    profile: accountProfile,
  } = usePerson(identity.publicKey, false);
  const dockMaterial = themes[theme].glass.dock;
  const layout = useFeatureNavigation();
  const chatsEnabled = layout.primary.includes("chats");
  const showIdentitySheet = useIdentitySheet();
  const [chatsVisible, setChatsVisible] = useState(true);
  const { inbox, inboxEmpty } = useMarmotChatLists();
  const chatsCanShowFab =
    chatsVisible && Boolean(inbox.snapshot) && !inboxEmpty;
  const { snapshot } = useAccountMarmotWindow(
    marmot.openAttention,
    chatsEnabled,
  );
  const unread = snapshot?.count ?? 0;
  const messages: DockItem = {
    name: "chats",
    label: t("common:chats"),
    renderIcon: ({ tint, size }) => (
      <View style={styles.icon}>
        <Icon
          name="chat"
          size={size}
          color={tint}
          weight={tint === colors.accent ? "fill" : "regular"}
        />
      </View>
    ),
    renderIconOverlay: () => (
      <View style={{ direction }}>
        <CountBadge
          count={unread}
          size="compact"
          ringColor={dockMaterial.opaque}
        >
          <View style={styles.icon} />
        </CountBadge>
      </View>
    ),
  };
  const people: DockItem = {
    name: "people",
    label: t("messenger:people"),
    renderIcon: ({ tint, size }) => (
      <Icon
        name="people"
        size={size}
        color={tint}
        weight={tint === colors.accent ? "fill" : "regular"}
      />
    ),
  };
  const calls: DockItem = {
    name: "calls",
    label: t("navigation:calls"),
    renderIcon: ({ tint, size }) => (
      <Icon
        name="phone"
        size={size}
        color={tint}
        weight={tint === colors.accent ? "fill" : "regular"}
      />
    ),
  };
  const social: DockItem = {
    name: "social",
    label: t("navigation:social"),
    renderIcon: ({ tint, size }) => (
      <Icon
        name="social"
        size={size}
        color={tint}
        weight={tint === colors.accent ? "fill" : "regular"}
      />
    ),
  };
  const items = { chats: messages, calls, people, social };
  const primary = useMemo(
    () =>
      direction === "rtl" ? [...layout.primary].reverse() : layout.primary,
    [direction, layout.primary],
  );
  const order = useMemo(
    () =>
      dockPhysicalOrder(
        layout.primary,
        layout.social !== undefined,
        layout.socialPlacement,
        direction === "rtl",
      ),
    [direction, layout],
  );
  const triggers = useMemo(
    () => [
      ...[
        ...new Set([
          layout.launchTab,
          ...layout.primary,
          ...(layout.social ? [layout.social] : []),
        ]),
      ].map((name) => ({
        type: "internal" as const,
        name,
        href: featureHrefs[name],
      })),
      { type: "internal" as const, name: "index", href: "/" as const },
    ],
    [layout],
  );
  const { state, navigation, NavigationContent } = useTabsWithTriggers({
    triggers,
  });
  const activeRoute = state.routes[state.index];
  const active = activeRoute?.name;
  const tabFrame = useSharedValue<TabFrame>({ to: active, sign: 1 });
  const tabProgress = useSharedValue(1);
  const stackAnimation = useScreenAnimation();
  const settingsCovered = useDerivedValue(() => {
    const next = stackAnimation.get()?.next;
    return (
      next?.route.name === "settings" && next.progress >= 1 && !next.closing
    );
  });

  useLayoutEffect(() => {
    if (!focused || active !== "index") return;
    // Replace the launch route within this navigator so the stack keeps
    // exactly one mounted tab scene.
    navigation.dispatchSync({
      type: "REPLACE",
      payload: {
        name: layout.launchTab,
        params:
          typeof layout.launchHref === "object"
            ? layout.launchHref.params
            : undefined,
      },
      target: state.key,
    });
  }, [
    active,
    focused,
    layout.launchHref,
    layout.launchTab,
    navigation,
    state.key,
  ]);

  useEffect(() => {
    if (layout.callsInsidePeople) return;
    const people = state.routes.find(({ name }) => name === "people");
    if (
      !people?.params ||
      !("section" in people.params) ||
      people.params.section !== "calls"
    )
      return;
    navigation.dispatchSync({
      type: "SET_PARAMS",
      payload: { params: { section: undefined } },
      source: people.key,
      target: state.key,
    });
  }, [layout.callsInsidePeople, navigation, state]);

  const selectTab = useCallback(
    (name: string) => {
      function cancelSelection() {
        scheduleOnUI(() => {
          "worklet";
          if (pageIntent.get() !== name) return;
          pageIntent.set(undefined);
          animateDockSelection(
            dockMotion,
            dockMotion.selectedIndex.get(),
            reduceMotion,
          );
        });
      }
      const destination = order.find((id) => id === name);
      if (!destination || !navigation.isFocused()) return cancelSelection();
      const currentLayout = featureNavigation(features.getSnapshot());
      if (
        destination === "social"
          ? currentLayout.social !== "social"
          : !currentLayout.primary.includes(destination)
      )
        return cancelSelection();
      const current = navigation.getState();
      const target = resolveTabPressTarget(
        current,
        name,
        featureHrefs[destination],
      );
      if (!target) return cancelSelection();
      const event = navigation.emit({
        type: "tabPress",
        target: target.eventTarget,
        canPreventDefault: true,
      });
      if (event.defaultPrevented || target.selected) return cancelSelection();
      navigation.dispatchSync({
        type: "JUMP_TO",
        payload: { name },
        target: current.key,
      });
      tapFeedback();
    },
    [dockMotion, features, navigation, order, pageIntent, reduceMotion],
  );

  function tab(name: FeatureDestination) {
    const item = items[name];
    return (
      <TabTrigger key={name} name={name} asChild>
        <DockTabButton
          item={item}
          index={primary.findIndex((id) => id === name)}
          accessibilityLabel={
            name === "chats" && unread > 0
              ? `${item.label}, ${t("messages:attentionCount", { count: unread })}`
              : item.label
          }
        />
      </TabTrigger>
    );
  }
  const dock = (
    <ExpandableDock
      items={primary.map((id) => items[id])}
      socialItem={layout.social ? social : undefined}
      socialChild={layout.social ? tab("social") : undefined}
      socialPlacement={layout.socialPlacement}
      socialActive={active === "social"}
      primaryLabel={t("navigation:showPrimaryTabs")}
      bottomOffset={bottomOffset}
      hidden={focused && keyboardVisible}
      interactive={focused}
      settingsCovered={settingsCovered}
      closeLabel={t("common:close")}
      direction={direction}
      accountName={accountName}
      accountAvatar={
        <PersonAvatar
          publicKey={identity.publicKey}
          name={accountName}
          photo={photo}
          hasName={Boolean(accountProfile?.name || initialProfile.name)}
          size="dock"
        />
      }
      accountLabel={t("navigation:accountActions")}
      settingsLabel={t("navigation:settings")}
      qrLabel={t("navigation:accountQr")}
      onSettingsPress={() => router.push("/settings")}
      onQrPress={() => showIdentitySheet("qr")}
      onTabSelect={selectTab}
    >
      {primary.map(tab)}
    </ExpandableDock>
  );
  const params = activeRoute?.params;
  const callsActive =
    (active === "calls" && layout.primary.includes("calls")) ||
    (active === "people" &&
      layout.callsInsidePeople &&
      params &&
      "section" in params &&
      params.section === "calls");
  const socialActive = active === "social" && layout.social === "social";
  const socialTermsAccepted = useSocialTermsAccepted();
  const fabTabs = useMemo(
    () => [
      ...layout.primary.filter((name) => name !== "chats" || chatsCanShowFab),
      ...(layout.social && socialTermsAccepted ? [layout.social] : []),
    ],
    [chatsCanShowFab, layout.primary, layout.social, socialTermsAccepted],
  );
  const hideFabForKeyboard = focused && keyboardVisible;
  const fabInteractive =
    focused && !hideFabForKeyboard && fabTabs.some((name) => name === active);
  const fabMotion = useAnimatedStyle(() => {
    const tab = tabActionMotion(tabFrame.get(), tabProgress.get(), fabTabs);
    const cover = Math.max(
      0,
      Math.min(1, stackAnimation.get()?.next?.progress ?? 0),
    );
    return {
      opacity: hideFabForKeyboard ? 0 : tab.opacity * (1 - cover),
      transform: [{ translateX: `${tab.x}%` }],
    };
  });
  const actionColor = colors.outgoingInk;
  const scanAction = {
    label: t("contacts:scanQr"),
    icon: <Icon name="qr" color={actionColor} />,
    onSelect: () =>
      router.push(
        callsActive
          ? { pathname: "/scan", params: { action: "call" } }
          : "/scan",
      ),
  };
  const fabProps =
    active === "people" || callsActive
      ? {
          mode: "menu" as const,
          label: callsActive
            ? t("calls:newCall")
            : t("contacts:contactActions"),
          actions: callsActive
            ? [
                scanAction,
                {
                  label: t("calls:enterId"),
                  icon: <Icon name="keyboard" color={actionColor} />,
                  onSelect: () => router.push("/dial-address"),
                },
              ]
            : [
                {
                  label: t("navigation:addContact"),
                  icon: <Icon name="addPerson" color={actionColor} />,
                  onSelect: () => router.push("/add-contact"),
                },
                scanAction,
              ],
        }
      : socialActive
        ? {
            mode: "action" as const,
            label: t("social:compose"),
            onPress: () => router.push("/social-compose"),
          }
        : {
            mode: "action" as const,
            label: t("chatKit:labels.chatListNewChat"),
            onPress: () => showIdentitySheet("newConversation"),
          };

  return (
    <GlassBackdropProvider>
      <TabBarInsetProvider bottomOffset={keyboardVisible ? null : bottomOffset}>
        <View style={styles.navigator}>
          <NavigationContent>
            <TabFabVisibility.Provider value={{ setChatsVisible }}>
              <GlassBackdropTarget>
                <DirectionalTabs
                  active={active}
                  focused={focused}
                  frame={tabFrame}
                  progress={tabProgress}
                  order={order}
                  warmRoutes={order}
                  style={{ direction }}
                  reduceMotion={reduceMotion}
                />
              </GlassBackdropTarget>
            </TabFabVisibility.Provider>
            <ScreenInsets
              edges={["left", "right"]}
              pointerEvents="box-none"
              style={StyleSheet.absoluteFill}
            >
              <Animated.View
                pointerEvents={fabInteractive ? "box-none" : "none"}
                accessibilityElementsHidden={!fabInteractive}
                importantForAccessibility={
                  fabInteractive ? "auto" : "no-hide-descendants"
                }
                style={[styles.fabContent, fabMotion]}
              >
                <MorphFab
                  {...fabProps}
                  interactive={fabInteractive}
                  closeLabel={t("common:close")}
                  rtl={direction === "rtl"}
                  trigger={
                    <Icon name="add" size={29} color={colors.outgoingInk} />
                  }
                />
              </Animated.View>
            </ScreenInsets>
            {dock}
          </NavigationContent>
        </View>
      </TabBarInsetProvider>
    </GlassBackdropProvider>
  );
}

const styles = StyleSheet.create({
  navigator: { flex: 1, direction: "ltr" },
  fabContent: { flex: 1 },
  icon: {
    width: 21,
    height: 21,
    alignItems: "center",
    justifyContent: "center",
  },
});
