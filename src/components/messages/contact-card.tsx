import { useTheme as useChatTheme } from "@kesha-antonov/react-native-chat";
import { setStringAsync } from "expo-clipboard";
import { router } from "expo-router";
import {
  memo,
  useCallback,
  useEffect,
  useState,
  useSyncExternalStore,
} from "react";
import { useTranslation } from "react-i18next";
import {
  AccessibilityInfo,
  ActivityIndicator,
  Pressable,
  View,
  useWindowDimensions,
} from "react-native";
import Animated, { FadeIn, FadeOut } from "react-native-reanimated";
import { StyleSheet } from "react-native-unistyles";
import { useContactAddition } from "@/components/people/contact-addition";
import { PersonAvatar } from "@/components/people/person-avatar";
import { usePersonIdentity } from "@/components/people/use-person";
import { Icon, Ink, tapFeedback } from "@/components/ui/kit";
import { CompactAction } from "@/components/ui/messenger-ui";
import { useAvatar } from "@/core/avatars/use-avatar";
import { toNpub } from "@/core/identity/keys";
import { namespaces } from "@/i18n";
import {
  useChatsEnabled,
  useFeatureEnabled,
  useLocal,
} from "@/services/local-context";
import { motion, useTheme } from "@/theme";

const enter = FadeIn.duration(motion.image);
const exit = FadeOut.duration(motion.quickFade);

type CardProps = {
  group: string;
  message: string;
  publicKey: string;
  rtl: boolean;
  outgoing: boolean;
  authorizeQueued?: () => boolean;
};

export const ContactCard = memo(function ContactCard({
  group,
  message,
  publicKey,
  rtl,
  outgoing,
  authorizeQueued,
}: CardProps) {
  const { t } = useTranslation(namespaces);
  const { colors, reduceMotion } = useTheme();
  const { colors: chat } = useChatTheme();
  const foreground = outgoing ? chat.outgoingText : chat.incomingText;
  const secondary = outgoing ? chat.outgoingMeta : chat.incomingMeta;
  const { width } = useWindowDimensions();
  const { identity, avatars, marmotViewport, features, privacy } = useLocal();
  const add = useContactAddition();
  const chats = useChatsEnabled();
  const calls = useFeatureEnabled("calls");
  const self = identity.publicKey === publicKey;
  const blocked = useSyncExternalStore(privacy.subscribe, () =>
    privacy.isBlocked(publicKey),
  );
  const allowed = useCallback(
    () =>
      authorizeQueued
        ? authorizeQueued()
        : marmotViewport.authorizeContact(group, message, publicKey),
    [authorizeQueued, group, marmotViewport, message, publicKey],
  );
  const visible = useSyncExternalStore(
    marmotViewport.subscribe,
    () =>
      !authorizeQueued &&
      marmotViewport.isContactVisible(group, message, publicKey),
  );
  const key = blocked ? "" : publicKey;
  const { contact, profile, name } = usePersonIdentity(key);
  const photo = useAvatar(key, false);
  useEffect(() => {
    if (!authorizeQueued && key && visible && allowed() && !self)
      return avatars.watch(key, false, false, allowed);
  }, [allowed, authorizeQueued, avatars, key, self, visible]);
  const action = useSyncExternalStore(
    useCallback(
      (notify) => (key ? avatars.subscribe(key, notify) : () => {}),
      [avatars, key],
    ),
    () =>
      !authorizeQueued && key && !self && !photo
        ? avatars.photoAction(key)
        : undefined,
  );
  const loading = action === "loading";
  const [copied, setCopied] = useState(false);
  useEffect(() => {
    if (!copied) return;
    const timer = setTimeout(() => setCopied(false), 1500);
    return () => clearTimeout(timer);
  }, [copied]);
  const address = toNpub(publicKey);
  const label = blocked
    ? t("contacts:unavailable")
    : self
      ? t("messages:self")
      : contact?.name || profile?.name
        ? name
        : t("messages:sharedContact");
  const handle = profile?.handle?.replace(/^@+/, "");
  const reachable = !blocked && !self;
  const openProfile = () => {
    if (!allowed()) return;
    tapFeedback();
    router.push({ pathname: "/person/[key]", params: { key: publicKey } });
  };
  async function copy() {
    if (!allowed()) return;
    tapFeedback();
    const ok = await setStringAsync(address).catch(() => false);
    if (!allowed()) return;
    setCopied(ok);
    AccessibilityInfo.announceForAccessibility(
      t(ok ? "contacts:identifierCopied" : "contacts:identifierCopyFailed"),
    );
  }
  return (
    <View
      style={[
        styles.card,
        {
          width: Math.min(282, Math.floor(width * 0.71)),
          direction: rtl ? "rtl" : "ltr",
        },
      ]}
    >
      <View style={styles.identity}>
        <Pressable
          disabled={blocked || loading}
          accessibilityRole="button"
          accessibilityState={{ busy: loading, disabled: blocked || loading }}
          accessibilityLabel={
            loading
              ? t("messages:loadingContactPhoto")
              : action
                ? t("messages:downloadContactPhoto", { name: label })
                : t("contacts:openProfile", { name: label })
          }
          onPress={
            action
              ? () => {
                  if (allowed()) {
                    tapFeedback();
                    avatars.requestPhoto(publicKey, allowed);
                  }
                }
              : openProfile
          }
        >
          <PersonAvatar
            publicKey={publicKey}
            name={name}
            photo={photo}
            hasName={Boolean(contact?.name || profile?.name)}
            size="lg"
          />
          {action && (
            <Animated.View
              key={action}
              entering={reduceMotion ? undefined : enter}
              exiting={reduceMotion ? undefined : exit}
              style={styles.badge}
            >
              {loading ? (
                <ActivityIndicator size="small" color={colors.outgoingInk} />
              ) : (
                <Icon name="download" size={15} color={colors.outgoingInk} />
              )}
            </Animated.View>
          )}
        </Pressable>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={t("contacts:openProfile", { name: label })}
          disabled={blocked}
          style={styles.name}
          onPress={openProfile}
        >
          <Ink kind="rowTitle" style={{ color: foreground }} numberOfLines={1}>
            {label}
          </Ink>
          {handle && handle !== label && (
            <Ink kind="caption" style={{ color: secondary }} numberOfLines={1}>
              @{handle}
            </Ink>
          )}
          {!blocked && (
            <Ink
              kind="caption"
              style={[styles.address, { color: secondary }]}
              numberOfLines={1}
            >
              {address.slice(0, 10)}…{address.slice(-6)}
            </Ink>
          )}
        </Pressable>
        {!blocked && (
          <Pressable
            style={styles.copy}
            accessibilityRole="button"
            accessibilityLabel={t("contacts:copyIdentifier")}
            accessibilityValue={{ text: address }}
            onPress={() => void copy()}
          >
            <Icon
              name={copied ? "check" : "copy"}
              size={17}
              color={copied ? foreground : secondary}
            />
          </Pressable>
        )}
      </View>
      {reachable && !contact && (
        <CompactAction
          style={styles.add}
          icon="addPerson"
          label={t("contacts:addToContacts")}
          onPress={() => add(publicKey, name, allowed)}
        />
      )}
      {reachable && (calls || chats) && (
        <View style={styles.actions}>
          {calls && (
            <CompactAction
              style={styles.action}
              icon="phone"
              label={t("messages:call")}
              onPress={() => {
                if (allowed() && features.getSnapshot().enabled.calls)
                  router.push({
                    pathname: "/call/[key]",
                    params: { key: publicKey },
                  });
              }}
            />
          )}
          {chats && (
            <CompactAction
              style={styles.action}
              icon="chat"
              label={t("contacts:message")}
              onPress={() => {
                if (allowed() && features.getSnapshot().enabled.chats)
                  router.push({
                    pathname: "/chat/[key]",
                    params: { key: publicKey },
                  });
              }}
            />
          )}
        </View>
      )}
    </View>
  );
});

const styles = StyleSheet.create(({ colors, radius, space }) => ({
  card: {
    maxWidth: "100%",
    paddingHorizontal: space.sm,
    paddingTop: space.sm,
    paddingBottom: space.xs,
    gap: space.sm,
  },
  identity: { flexDirection: "row", alignItems: "center", gap: space.sm },
  name: { flex: 1, minHeight: 48, justifyContent: "center" },
  address: { writingDirection: "ltr", fontVariant: ["tabular-nums"] },
  copy: {
    width: 40,
    height: 48,
    alignItems: "center",
    justifyContent: "center",
  },
  badge: {
    position: "absolute",
    bottom: -1,
    end: -1,
    width: 26,
    height: 26,
    borderRadius: radius.round,
    backgroundColor: colors.outgoing,
    borderWidth: 2,
    borderColor: colors.grouped,
    alignItems: "center",
    justifyContent: "center",
  },
  actions: { flexDirection: "row", gap: space.sm },
  add: {
    minHeight: 44,
    alignSelf: "stretch",
    backgroundColor: colors.selected,
  },
  action: {
    flex: 1,
    minHeight: 44,
    paddingHorizontal: space.xs,
    backgroundColor: colors.selected,
  },
}));
