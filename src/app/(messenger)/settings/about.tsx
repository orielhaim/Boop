import { ScreenHeader } from "@/components/navigation/screen-header";
import Constants from "expo-constants";
import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { Platform, Pressable, View } from "react-native";
import Animated, {
  useAnimatedStyle,
  useSharedValue,
  withSpring,
} from "react-native-reanimated";
import { StyleSheet } from "react-native-unistyles";
import { OpeningMark } from "@/components/opening/brand";
import { ProfileBannerArtwork } from "@/components/people/profile-banner-artwork";
import { BoopLinkRow } from "@/components/ui/boop-link-row";
import { motion, useTheme } from "@/theme";
import { useDialog } from "@/components/ui/dialog";
import { ListGroup, ListRow } from "@/components/ui/list-group";
import { Card, Ink, Screen, tapFeedback } from "@/components/ui/kit";
import { namespaces } from "@/i18n";
import { useChatsEnabled, useLocal } from "@/services/local-context";

function BrandCard() {
  const { t } = useTranslation(namespaces);
  const { reduceMotion } = useTheme();
  const arrival = useSharedValue(reduceMotion ? 1 : 0);
  useEffect(() => {
    arrival.set(reduceMotion ? 1 : withSpring(1, motion.settle));
  }, [arrival, reduceMotion]);
  const lift = useAnimatedStyle(() => ({
    transform: [
      { translateY: 16 * (1 - arrival.get()) },
      { rotate: `${(arrival.get() - 1) * 12}deg` },
      { scale: 0.74 + arrival.get() * 0.26 },
    ],
  }));
  return (
    <Card>
      <View style={styles.sky}>
        <ProfileBannerArtwork identityKey="Boop" />
        <Pressable
          accessible={!reduceMotion}
          accessibilityRole="button"
          accessibilityLabel={t("settings:replayLogo")}
          disabled={reduceMotion}
          onPressIn={() => arrival.set(withSpring(0.45, motion.press))}
          onPressOut={() =>
            arrival.set(withSpring(1, { ...motion.settle, damping: 12 }))
          }
          onPress={tapFeedback}
        >
          <Animated.View style={lift}>
            <OpeningMark />
          </Animated.View>
        </Pressable>
      </View>
      <View style={styles.heading}>
        <Ink kind="profileName" accessibilityRole="header">
          Boop
        </Ink>
        <Ink kind="label" muted style={styles.center}>
          {t("messenger:openingTagline")}
        </Ink>
      </View>
    </Card>
  );
}

export default function About() {
  const { t } = useTranslation(namespaces);
  const dialog = useDialog();
  const { calling, relays } = useLocal();
  const chatsEnabled = useChatsEnabled();
  const [notice, setNotice] = useState("");
  const [checking, setChecking] = useState(false);
  const config = Constants.expoConfig;
  const build =
    Platform.OS === "android"
      ? config?.android?.versionCode
      : config?.ios?.buildNumber;
  return (
    <Screen navigationHeader={<ScreenHeader title={t("settings:about")} />}>
      <BrandCard />
      <ListGroup>
        <ListRow
          title={t("settings:version")}
          value={config?.version ?? t("common:unknown")}
          icon="info"
        />
        <ListRow
          title={t("settings:build")}
          value={String(build ?? t("common:unknown"))}
          icon="settings"
        />
      </ListGroup>

      <ListGroup>
        <BoopLinkRow page="website" />
        <BoopLinkRow page="privacy" />
        <BoopLinkRow page="social" />
      </ListGroup>
      {__DEV__ ? (
        <ListGroup title={t("settings:development")}>
          <ListRow
            title={t("settings:chatCapabilities")}
            icon="chat"
            disabled={!chatsEnabled}
            onPress={async () => {
              const kit = await import("@kesha-antonov/react-native-chat");
              const capabilities = kit.getChatCapabilities();
              const available = Object.entries(capabilities)
                .flatMap(([name, enabled]) => (enabled ? [name] : []))
                .join(", ");
              setNotice(
                t("settings:chatCapabilitiesResult", {
                  capabilities: available || t("settings:noCapabilities"),
                }),
              );
            }}
          />
          <ListRow
            icon="phone"
            title={t(
              checking ? "settings:checkingCalls" : "settings:checkCalls",
            )}
            disabled={checking}
            onPress={async () => {
              setChecking(true);
              try {
                const probe = await import("@/core/calling/native-check");
                const call = calling.store.getState().call;
                const media = await calling.inspect()?.catch(() => undefined);
                const status = [
                  t(`settings:${await probe.checkNativeCalling()}`),
                  t("settings:callDiagnosticState", {
                    phase: call?.phase ?? "idle",
                    transport: relays.getStatus(),
                  }),
                  call?.phase === "connected"
                    ? t("settings:callDiagnosticOutput", {
                        output:
                          call.routing.selected ?? t("settings:systemManaged"),
                      })
                    : "",
                  media
                    ? t("settings:callDiagnosticMedia", {
                        ice: media.ice,
                        microphone: t(
                          media.microphone ? "common:on" : "common:off",
                        ),
                        remote: t(
                          media.remoteTrack
                            ? "settings:present"
                            : "settings:absent",
                        ),
                        sent: media.sentPackets,
                        received: media.receivedPackets,
                      })
                    : "",
                  call?.phase === "ended"
                    ? call.reason
                      ? t(`calls:${call.reason}`)
                      : call.outcome
                    : "",
                ]
                  .filter(Boolean)
                  .join("\n\n");
                void dialog.show({
                  title: t("settings:callingDiagnostics"),
                  message: status,
                  tone: "info",
                });
              } finally {
                setChecking(false);
              }
            }}
          />
        </ListGroup>
      ) : null}
      {notice ? <Ink accessibilityLiveRegion="polite">{notice}</Ink> : null}
    </Screen>
  );
}

const styles = StyleSheet.create(({ space }) => ({
  sky: {
    minHeight: 164,
    justifyContent: "center",
    alignItems: "center",
    overflow: "hidden",
  },
  heading: { padding: space.lg, alignItems: "center", gap: space.xs },
  center: { textAlign: "center" },
}));
