import * as Clipboard from "expo-clipboard";
import { useEffect, useState, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { Platform, Share, useWindowDimensions, View } from "react-native";
import { StyleSheet } from "react-native-unistyles";
import { AnimatedQRCode } from "react-native-animated-codes";
import { Action, Icon, IconButton, Ink } from "@/components/ui/kit";
import { namespaces } from "@/i18n";
import { useTheme } from "@/theme";
import { ProfileBannerArtwork } from "./profile-banner-artwork";

export function AddressSheetContent({
  address,
  showQr,
  onShowQr,
  details,
}: {
  address: string;
  showQr: boolean;
  onShowQr?: () => void;
  details?: ReactNode;
}) {
  const { t } = useTranslation(namespaces);
  const { colors, reduceMotion } = useTheme();
  const [notice, setNotice] = useState<"copied" | "copyError" | "shareError">();
  const { width, height } = useWindowDimensions();
  const codeSize = Math.round(
    Math.min(232, Math.max(144, width - 124), Math.max(144, height * 0.35)),
  );
  const uri = `nostr:${address}`;

  useEffect(() => {
    if (notice !== "copied") return;
    const clear = setTimeout(() => setNotice(undefined), 2400);
    return () => clearTimeout(clear);
  }, [notice]);

  async function copy() {
    try {
      setNotice(
        (await Clipboard.setStringAsync(address)) ? "copied" : "copyError",
      );
    } catch {
      setNotice("copyError");
    }
  }

  return (
    <View style={styles.body}>
      {details}
      {showQr && (
        <View style={styles.panel}>
          <ProfileBannerArtwork identityKey={address} />
          <View style={styles.paper}>
            <AnimatedQRCode
              value={uri}
              size={codeSize}
              quietZone={4}
              borderRadius={12}
              animation={reduceMotion ? "none" : "ripple"}
              dotTransition="grow"
              delay={0}
              duration={460}
              color="#151C43"
              backgroundColor="#FFFFFF"
              accessibilityLabel={t("settings:addressQr")}
            />
          </View>
        </View>
      )}
      <Ink
        selectable
        kind="caption"
        textBreakStrategy="balanced"
        style={[styles.address, showQr && styles.center]}
      >
        {address}
      </Ink>
      <View style={styles.actions}>
        <Action
          variant="prominent"
          accessibilityLiveRegion="polite"
          onPress={() => void copy()}
          style={styles.copy}
        >
          <Icon
            name={notice === "copied" ? "check" : "copy"}
            size={19}
            color={colors.outgoingInk}
          />
          {t(
            notice === "copied"
              ? "settings:addressCopied"
              : "settings:copyAddress",
          )}
        </Action>
        {!showQr && onShowQr && (
          <IconButton
            icon="qr"
            label={t("settings:addressQr")}
            onPress={onShowQr}
            style={styles.share}
          />
        )}
        <IconButton
          icon="share"
          label={t("settings:shareAddress")}
          onPress={() => {
            setNotice(undefined);
            void Share.share({ message: uri }).catch(() =>
              setNotice("shareError"),
            );
          }}
          style={styles.share}
        />
      </View>
      {notice && notice !== "copied" && (
        <Ink
          kind="caption"
          style={styles.notice}
          accessibilityLiveRegion="polite"
        >
          {t(
            notice === "copyError"
              ? "settings:copyAddressError"
              : "common:dialogActionFailed",
          )}
        </Ink>
      )}
    </View>
  );
}

const styles = StyleSheet.create(({ space, radius, glass }) => ({
  body: { gap: space.md, padding: space.md },
  address: {
    writingDirection: "ltr",
    textAlign: "left",
    fontFamily: Platform.select({ android: "monospace", ios: "Menlo" }),
  },
  center: { textAlign: "center", maxWidth: 274, alignSelf: "center" },
  panel: {
    borderRadius: radius.card,
    overflow: "hidden",
    alignItems: "center",
    paddingVertical: space.xl,
  },
  paper: {
    backgroundColor: "#FFFFFF",
    borderRadius: radius.group,
    padding: space.sm,
    boxShadow: glass.shadow,
  },
  copy: { flex: 1, alignSelf: "center" },
  actions: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "center",
    gap: space.sm,
  },
  share: { width: 48, height: 48 },
  notice: { alignSelf: "center", textAlign: "center" },
}));
