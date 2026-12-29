import { useCameraPermissions } from "expo-camera";
import { router } from "expo-router";
import { useEffect, useState, useSyncExternalStore } from "react";
import { useTranslation } from "react-i18next";
import { Linking, ScrollView } from "react-native";
import { StyleSheet } from "react-native-unistyles";
import { useCallAddress } from "@/components/calls/use-call-address";
import { useGlassTray } from "@/components/glassyui/glass-tray";
import { Action, Empty, Icon, Ink } from "@/components/ui/kit";
import { LoadingStatus } from "@/components/ui/loading-status";
import { QrViewfinder } from "@/components/ui/qr-viewfinder";
import { parsePublicIdentity } from "@/core/identity/keys";
import { namespaces } from "@/i18n";
import { useLocal } from "@/services/local-context";
import { useTheme } from "@/theme";

export function AddressScanner({
  open,
  forCall = false,
  close,
}: {
  open: boolean;
  forCall?: boolean;
  close: () => void;
}) {
  const { t } = useTranslation(namespaces);
  const { colors } = useTheme();
  const { lock } = useLocal();
  const { screen } = useGlassTray();
  const foreground = useSyncExternalStore(
    lock.subscribe,
    () => lock.getState().active,
  );
  const active =
    open && foreground && screen === (forCall ? "scanCall" : "scan");
  const call = useCallAddress();
  const [permission, request, check] = useCameraPermissions({ get: false });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  useEffect(() => {
    if (active)
      void check().catch(() => setError(t("contacts:requestCameraError")));
  }, [active, check, t]);

  async function allow() {
    if (busy || !active) return;
    setError("");
    setBusy(true);
    try {
      if (permission?.canAskAgain === false) await Linking.openSettings();
      else await request();
    } catch {
      setError(t("contacts:requestCameraError"));
    } finally {
      setBusy(false);
    }
  }

  function scan(data: string) {
    if (!active || busy) return false;
    if (forCall) {
      const failure = call(data);
      if (failure) {
        setError(
          t(
            failure === "contacts:invalidAddress"
              ? "contacts:invalidQr"
              : failure,
          ),
        );
        return false;
      }
    } else {
      const result = parsePublicIdentity(data);
      if (!result) {
        setError(t("contacts:invalidQr"));
        return false;
      }
      router.push({
        pathname: "/person/[key]",
        params: { key: result.key, reference: data },
      });
    }
    close();
    return true;
  }

  return (
    <ScrollView contentContainerStyle={styles.content}>
      {permission?.granted ? (
        <QrViewfinder enabled={active} onScan={scan} />
      ) : !permission && !error ? (
        <LoadingStatus label={t("common:checking")} />
      ) : (
        <Empty
          icon="faceId"
          title={t("contacts:scanTitle")}
          detail={t("contacts:cameraAccess")}
        >
          <Action
            disabled={busy}
            variant="prominent"
            onPress={() => void allow()}
          >
            <Icon
              name={permission?.canAskAgain === false ? "settings" : "photo"}
              color={colors.outgoingInk}
              size={20}
            />
            {t(
              permission?.canAskAgain === false
                ? "common:openDeviceSettings"
                : "contacts:allowCamera",
            )}
          </Action>
        </Empty>
      )}
      {(error || permission?.granted) && (
        <Ink
          accessibilityLiveRegion="polite"
          style={[styles.hint, !!error && styles.problem]}
          muted
        >
          {error || t("contacts:scanHint")}
        </Ink>
      )}
    </ScrollView>
  );
}

const styles = StyleSheet.create(({ space, colors }) => ({
  content: {
    padding: space.lg,
    minHeight: 244,
    justifyContent: "center",
    gap: space.md,
  },
  hint: { textAlign: "center" },
  problem: { color: colors.danger },
}));
