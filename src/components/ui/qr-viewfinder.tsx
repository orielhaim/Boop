import { CameraView, type BarcodeSettings } from "expo-camera";
import { useIsFocused, useNavigation } from "expo-router";
import {
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { useTranslation } from "react-i18next";
import { ActivityIndicator, View } from "react-native";
import Animated, {
  Easing,
  useAnimatedStyle,
  useSharedValue,
  withTiming,
} from "react-native-reanimated";
import Svg, { Path } from "react-native-svg";
import { StyleSheet } from "react-native-unistyles";
import { namespaces } from "@/i18n";
import { useLocal } from "@/services/local-context";
import { useTheme } from "@/theme";
import { mediaMaterial } from "@/theme/tokens";
import { Action, Icon, Ink, tapFeedback } from "./kit";

const qrOnly: BarcodeSettings = { barcodeTypes: ["qr"] };

function Target() {
  const { reduceMotion } = useTheme();
  const sweep = useSharedValue(0);
  useEffect(() => {
    sweep.set(
      reduceMotion
        ? 1
        : withTiming(1, { duration: 940, easing: Easing.inOut(Easing.quad) }),
    );
  }, [reduceMotion, sweep]);
  const scan = useAnimatedStyle(() => ({
    top: `${17 + 66 * sweep.get()}%`,
    opacity: Math.sin(Math.PI * sweep.get()),
  }));

  return (
    <View pointerEvents="none" style={StyleSheet.absoluteFill}>
      <Svg width="100%" height="100%" viewBox="0 0 320 320">
        <Path
          d="M0 0H320V320H0Z M72 50H248Q270 50 270 72V248Q270 270 248 270H72Q50 270 50 248V72Q50 50 72 50Z"
          fill={mediaMaterial.canvas}
          fillOpacity={0.46}
          fillRule="evenodd"
        />
        <Path
          d="M50 92V72Q50 50 72 50H92 M228 50H248Q270 50 270 72V92 M270 228V248Q270 270 248 270H228 M92 270H72Q50 270 50 248V228"
          fill="none"
          strokeWidth={4}
          strokeLinecap="round"
          stroke={mediaMaterial.ink}
        />
      </Svg>
      {!reduceMotion && <Animated.View style={[styles.sweep, scan]} />}
    </View>
  );
}

// Callers decide what constitutes a valid scan. Never retain QR payloads here,
// including when the viewfinder is used to import a private identity key.
export function QrViewfinder({
  enabled = true,
  onScan,
}: {
  enabled?: boolean;
  onScan: (data: string) => boolean;
}) {
  const focused = useIsFocused();
  const { lock } = useLocal();
  const interactive = useSyncExternalStore(lock.subscribe, () => {
    const state = lock.getState();
    return state.active && !state.locked;
  });
  return (
    <View style={styles.preview}>
      {enabled && focused && interactive && <CameraSession onScan={onScan} />}
    </View>
  );
}

function CameraSession({ onScan }: { onScan: (data: string) => boolean }) {
  const { t } = useTranslation(namespaces);
  const { lock, isCurrent } = useLocal();
  const navigation = useNavigation();
  const [state, setState] = useState<"opening" | "ready" | "failed">("opening");
  const nextRead = useRef(0);
  useLayoutEffect(() => {
    nextRead.current = 0;
    return () => {
      nextRead.current = Infinity;
    };
  }, []);
  if (state === "failed")
    return (
      <View style={styles.failure}>
        <Icon name="cameraOff" size={38} color={mediaMaterial.ink} />
        <Ink style={styles.message} accessibilityLiveRegion="polite">
          {t("contacts:cameraUnavailable")}
        </Ink>
        <Action onPress={() => setState("opening")}>{t("common:retry")}</Action>
      </View>
    );
  return (
    <>
      <CameraView
        style={StyleSheet.absoluteFill}
        barcodeScannerSettings={qrOnly}
        onCameraReady={() => setState("ready")}
        onMountError={() => setState("failed")}
        onBarcodeScanned={({ data }) => {
          const now = Date.now();
          if (now < nextRead.current || !isCurrent() || !navigation.isFocused())
            return;
          const current = lock.getState();
          if (current.locked || !current.active) return;
          nextRead.current = now + 800;
          if (onScan(data)) {
            nextRead.current = Infinity;
            tapFeedback();
          }
        }}
      />
      {state === "opening" ? (
        <ActivityIndicator color={mediaMaterial.ink} />
      ) : (
        <Target />
      )}
    </>
  );
}

const styles = StyleSheet.create(({ radius, space }) => ({
  preview: {
    width: "100%",
    maxWidth: 480,
    aspectRatio: 1,
    alignSelf: "center",
    borderRadius: radius.card,
    overflow: "hidden",
    backgroundColor: mediaMaterial.canvas,
    alignItems: "center",
    justifyContent: "center",
  },
  sweep: {
    position: "absolute",
    left: "19%",
    right: "19%",
    height: 2,
    borderRadius: radius.round,
    backgroundColor: mediaMaterial.accent,
    boxShadow: "0px 0px 8px #B0DDFF",
  },
  failure: { alignItems: "center", padding: space.lg, gap: space.md },
  message: { color: mediaMaterial.ink, textAlign: "center" },
}));
