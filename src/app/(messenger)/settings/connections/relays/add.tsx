import { useCallback, useRef, useState } from "react";
import { router, useFocusEffect, useLocalSearchParams } from "expo-router";
import { useTranslation } from "react-i18next";
import { BackHandler, Keyboard, View } from "react-native";
import Animated, { FadeIn, ReduceMotion } from "react-native-reanimated";
import { StyleSheet } from "react-native-unistyles";
import { ScreenHeader } from "@/components/navigation/screen-header";
import {
  RelayAddress,
  RelayConfigurationFields,
  useRelayManagement,
  type RelayManagement,
} from "@/components/ui/relay-settings";
import { Action, Icon, Ink, Screen } from "@/components/ui/kit";
import { SettingsDescription } from "@/components/ui/list-group";
import { LoadingStatus } from "@/components/ui/loading-status";
import { LoadingSkeleton } from "@/components/ui/loading-skeleton";
import { checkRelayHealth, type RelayHealth } from "@/core/nostr/relay-health";
import type { FeatureRelay } from "@/core/nostr/config";
import { relayUrl } from "@/core/nostr/relays";
import { namespaces } from "@/i18n";
import { isolateText } from "@/i18n/format";
import { space, useTheme } from "@/theme";
import { useLocal } from "@/services/local-context";
import { SocialBridgeError } from "@/core/social/errors";

const steps = ["address", "check", "configure", "review"] as const;
const enterStep = FadeIn.duration(160).reduceMotion(ReduceMotion.System);
type Step = (typeof steps)[number];
type CheckState = "idle" | "checking" | "complete" | "failed" | "blocked";

const stepKeys = {
  address: "connections:wizardStepAddress",
  check: "connections:wizardStepCheck",
  configure: "connections:wizardStepConfigure",
  review: "connections:wizardStepReview",
} as const satisfies Record<Step, string>;

const healthKeys = {
  connectivity: {
    reachable: "connections:wizardReachable",
    unreachable: "connections:wizardUnreachable",
    timeout: "connections:wizardTimeout",
  },
  protocol: {
    compatible: "connections:wizardProtocolCompatible",
    restricted: "connections:wizardProtocolRestricted",
    unverified: "connections:wizardProtocolUnverified",
  },
} as const;

export default function AddRelay() {
  const { t } = useTranslation(namespaces);
  const management = useRelayManagement();
  const params = useLocalSearchParams<{ replace?: string | string[] }>();
  const replacementParam = Array.isArray(params.replace)
    ? params.replace[0]
    : params.replace;
  const url = relayUrl.safeParse(replacementParam).data;
  const original = management.saved?.find((relay) => relay.url === url);
  if (!management.saved || (replacementParam && !original)) {
    return (
      <Screen
        navigationHeader={
          <ScreenHeader
            title={t(
              replacementParam
                ? "connections:edit"
                : "connections:addRelayTitle",
            )}
          />
        }
      >
        {management.saved ? (
          <SettingsDescription>
            {t("connections:relayMissing")}
          </SettingsDescription>
        ) : (
          <LoadingSkeleton label={t("connections:loading")} />
        )}
      </Screen>
    );
  }
  return (
    <RelayWizard
      key={original?.url}
      original={original}
      management={management}
    />
  );
}

function RelayWizard({
  original,
  management,
}: {
  original?: FeatureRelay;
  management: RelayManagement;
}) {
  const { t } = useTranslation(namespaces);
  const { colors, reduceMotion } = useTheme();
  const { identity } = useLocal();
  const replaceTarget = original?.url;
  const [step, setStep] = useState<Step>("address");
  const [relay, setRelay] = useState<FeatureRelay>(
    original ?? {
      url: "",
      enabled: true,
      purposes: [],
      read: true,
      write: true,
      discovery: false,
      inbox: true,
    },
  );
  const [checkState, setCheckState] = useState<CheckState>("idle");
  const [health, setHealth] = useState<RelayHealth>();
  const [localError, setLocalError] = useState("");
  const controller = useRef<AbortController | undefined>(undefined);
  const stepIndex = steps.indexOf(step);

  useFocusEffect(
    useCallback(
      () => () => {
        controller.current?.abort();
        controller.current = undefined;
        setCheckState((current) => (current === "checking" ? "idle" : current));
      },
      [],
    ),
  );

  const goBack = useCallback(() => {
    if (management.busy) return;
    controller.current?.abort();
    controller.current = undefined;
    setCheckState((current) => (current === "checking" ? "idle" : current));
    setLocalError("");
    if (stepIndex > 0) {
      setStep(steps[stepIndex - 1]);
      return;
    }
    router.back();
  }, [management.busy, stepIndex]);

  useFocusEffect(
    useCallback(() => {
      const subscription = BackHandler.addEventListener(
        "hardwareBackPress",
        () => {
          if (stepIndex === 0 && !management.busy) return false;
          goBack();
          return true;
        },
      );
      return () => subscription.remove();
    }, [goBack, management.busy, stepIndex]),
  );

  function validateAddress() {
    setLocalError("");
    if (!management.saved) {
      setLocalError(t("connections:loading"));
      return false;
    }
    const result = relayUrl.safeParse(relay.url.trim());
    if (!result.success) {
      setLocalError(t("connections:invalidUrl"));
      return false;
    }
    if (
      management.saved.some(
        ({ url }) => url === result.data && url !== replaceTarget,
      )
    ) {
      setLocalError(t("connections:duplicate"));
      return false;
    }
    setRelay((current) => ({ ...current, url: result.data }));
    return true;
  }

  async function runCheck() {
    if (!validateAddress()) return;
    const url = relayUrl.parse(relay.url.trim());
    controller.current?.abort();
    const nextController = new AbortController();
    controller.current = nextController;
    setCheckState("checking");
    setHealth(undefined);
    setLocalError("");
    try {
      const allowed = await management.checkAddress(url);
      if (nextController.signal.aborted) return;
      if (!allowed) {
        setCheckState("blocked");
        setLocalError(t("connections:relayPolicy"));
        return;
      }
      const result = await checkRelayHealth(
        identity.publicKey,
        url,
        nextController.signal,
      );
      if (nextController.signal.aborted) return;
      setHealth(result);
      setCheckState("complete");
    } catch (failure) {
      if (nextController.signal.aborted) return;
      const unsafe =
        failure instanceof SocialBridgeError &&
        failure.code === "SocialUnsafeRelay";
      setCheckState(unsafe ? "blocked" : "failed");
      setLocalError(
        management.error ||
          t(
            unsafe
              ? "connections:relayPolicy"
              : "connections:wizardCheckFailed",
          ),
      );
    } finally {
      if (controller.current === nextController) controller.current = undefined;
    }
  }

  function openCheck() {
    if (!validateAddress()) return;
    Keyboard.dismiss();
    setStep("check");
    if (checkState === "idle" || checkState === "blocked") void runCheck();
  }

  async function save() {
    if (!validateAddress()) {
      setStep("address");
      return;
    }
    setLocalError("");
    try {
      const saved = await management.commit({
        list: "featureRelay",
        relay: { ...relay, url: relayUrl.parse(relay.url.trim()) },
        replace:
          replaceTarget && replaceTarget !== relayUrl.parse(relay.url.trim())
            ? replaceTarget
            : undefined,
      });
      if (saved) router.dismissTo("/settings/connections");
    } catch {
      setLocalError(management.error || t("connections:saveError"));
    }
  }

  const error = localError || management.error;
  const canAdvanceCheck = checkState === "complete" || checkState === "failed";

  return (
    <Screen
      keyboardAware
      navigationHeader={
        <ScreenHeader
          onBack={goBack}
          title={t(
            replaceTarget ? "connections:edit" : "connections:addRelayTitle",
          )}
        />
      }
    >
      <View style={styles.content}>
        <View
          accessibilityRole="progressbar"
          accessibilityValue={{ min: 1, max: steps.length, now: stepIndex + 1 }}
          style={styles.progress}
        >
          {steps.map((item, index) => (
            <View
              key={item}
              style={[
                styles.progressSegment,
                {
                  backgroundColor:
                    index <= stepIndex ? colors.accent : colors.line,
                },
              ]}
            />
          ))}
        </View>
        <Ink kind="description" muted style={styles.stepLabel}>
          {t(stepKeys[step])} · {stepIndex + 1}/{steps.length}
        </Ink>

        <Animated.View
          key={step}
          entering={reduceMotion ? undefined : enterStep}
        >
          {step === "address" ? (
            <View style={styles.panel}>
              <View
                style={[styles.iconTile, { backgroundColor: colors.selected }]}
              >
                <Icon name="add" size={22} color={colors.accent} />
              </View>
              <Ink kind="heading">{t("connections:address")}</Ink>
              <SettingsDescription>
                {t("connections:wizardAddressHelp")}
              </SettingsDescription>
              {!management.saved ? (
                <SettingsDescription>
                  {t("connections:loading")}
                </SettingsDescription>
              ) : null}
              <RelayAddress
                value={relay.url}
                onChange={(url) => {
                  setRelay((current) => ({ ...current, url }));
                  setHealth(undefined);
                  setCheckState("idle");
                  setLocalError("");
                }}
                onSubmitEditing={openCheck}
              />
              {error ? (
                <SettingsDescription>{error}</SettingsDescription>
              ) : null}
            </View>
          ) : null}

          {step === "check" ? (
            <View style={styles.panel}>
              <View
                style={[styles.iconTile, { backgroundColor: colors.selected }]}
              >
                <Icon name="refresh" size={22} color={colors.accent} />
              </View>
              <Ink kind="heading">{t("connections:wizardCheckTitle")}</Ink>
              <SettingsDescription>
                {t("connections:wizardCheckHelp")}
              </SettingsDescription>
              <View style={[styles.addressCard, { borderColor: colors.line }]}>
                <Icon name="connection" size={17} color={colors.muted} />
                <Ink style={styles.addressText}>{isolateText(relay.url)}</Ink>
              </View>
              {checkState === "checking" ? (
                <LoadingStatus label={t("connections:wizardChecking")} />
              ) : null}
              {health ? <HealthResults health={health} /> : null}
              {error ? (
                <SettingsDescription>{error}</SettingsDescription>
              ) : null}
              <Action
                variant="soft"
                disabled={checkState === "checking" || management.busy}
                onPress={() => void runCheck()}
              >
                {t(
                  checkState === "idle"
                    ? "connections:wizardCheckAction"
                    : "connections:wizardCheckAgain",
                )}
              </Action>
            </View>
          ) : null}

          {step === "configure" ? (
            <View style={styles.panel}>
              <View
                style={[styles.iconTile, { backgroundColor: colors.selected }]}
              >
                <Icon name="settings" size={22} color={colors.accent} />
              </View>
              <Ink kind="heading">{t("connections:wizardConfigureTitle")}</Ink>
              <SettingsDescription>
                {t("connections:wizardConfigureHelp")}
              </SettingsDescription>
              <RelayConfigurationFields
                relay={relay}
                onChange={setRelay}
                disabled={management.busy}
              />
            </View>
          ) : null}

          {step === "review" ? (
            <View style={styles.panel}>
              <View
                style={[styles.iconTile, { backgroundColor: colors.selected }]}
              >
                <Icon name="check" size={22} color={colors.accent} />
              </View>
              <Ink kind="heading">{t("connections:wizardReviewTitle")}</Ink>
              <View style={[styles.reviewCard, { borderColor: colors.line }]}>
                <Ink kind="control" muted>
                  {t("connections:wizardReviewAddress")}
                </Ink>
                <Ink style={styles.addressText}>{isolateText(relay.url)}</Ink>
                <View
                  style={[
                    styles.reviewDivider,
                    { backgroundColor: colors.line },
                  ]}
                />
                <Ink kind="control" muted>
                  {t("connections:wizardReviewUses")}
                </Ink>
                <Ink>
                  {relay.purposes.length
                    ? relay.purposes
                        .map((purpose) => t(`connections:${purpose}`))
                        .join(" · ")
                    : t("connections:noPurposes")}
                </Ink>
                {relay.purposes.includes("calls") && (
                  <Ink kind="description" muted>
                    {t("connections:callInbox")} ·{" "}
                    {t(relay.inbox ? "common:on" : "common:off")}
                  </Ink>
                )}
                <View
                  style={[
                    styles.reviewDivider,
                    { backgroundColor: colors.line },
                  ]}
                />
                <Ink kind="control" muted>
                  {t("connections:wizardReviewCapabilities")}
                </Ink>
                <Ink>
                  {(["read", "write", "discovery"] as const)
                    .filter((capability) => relay[capability])
                    .map((capability) => t(`connections:${capability}`))
                    .join(" · ") || t("connections:noCapabilities")}
                </Ink>
              </View>
              {health ? <HealthResults health={health} compact /> : null}
              {error ? (
                <SettingsDescription>{error}</SettingsDescription>
              ) : null}
            </View>
          ) : null}
        </Animated.View>

        <View style={styles.actions}>
          <Action variant="soft" disabled={management.busy} onPress={goBack}>
            {t(stepIndex === 0 ? "common:cancel" : "connections:wizardBack")}
          </Action>
          {step === "address" ? (
            <Action
              variant="prominent"
              disabled={
                !relay.url.trim() || !management.saved || management.busy
              }
              onPress={openCheck}
            >
              {t("connections:wizardContinue")}
            </Action>
          ) : null}
          {step === "check" ? (
            <Action
              variant="prominent"
              disabled={!canAdvanceCheck || management.busy}
              onPress={() => setStep("configure")}
            >
              {t(
                checkState === "failed" ||
                  (health &&
                    (health.connectivity !== "reachable" ||
                      health.protocol !== "compatible"))
                  ? "connections:wizardContinueOffline"
                  : "connections:wizardContinue",
              )}
            </Action>
          ) : null}
          {step === "configure" ? (
            <Action
              variant="prominent"
              disabled={management.busy}
              onPress={() => setStep("review")}
            >
              {t("connections:wizardContinue")}
            </Action>
          ) : null}
          {step === "review" ? (
            <Action
              variant="prominent"
              disabled={management.busy}
              onPress={() => void save()}
            >
              {t(
                management.busy
                  ? "connections:wizardSaving"
                  : "connections:wizardSave",
              )}
            </Action>
          ) : null}
        </View>
      </View>
    </Screen>
  );
}

function HealthResults({
  health,
  compact = false,
}: {
  health: RelayHealth;
  compact?: boolean;
}) {
  const { t } = useTranslation(namespaces);
  const { colors } = useTheme();
  return (
    <View style={[styles.healthCard, { borderColor: colors.line }]}>
      <HealthRow
        label={t("connections:connectivity")}
        value={t(healthKeys.connectivity[health.connectivity])}
        success={health.connectivity === "reachable"}
      />
      <HealthRow
        label={t("connections:protocol")}
        value={t(healthKeys.protocol[health.protocol])}
        success={health.protocol === "compatible"}
      />
      {!compact && health.latencyMs !== undefined ? (
        <HealthRow
          label={t("connections:wizardLatency")}
          value={t("connections:latencyValue", {
            ms: Math.round(health.latencyMs),
          })}
        />
      ) : null}
      {!compact && (
        <HealthRow
          label={t("connections:wizardUnverifiedAccess")}
          value={t("connections:wizardNotTested")}
        />
      )}
    </View>
  );
}

function HealthRow({
  label,
  value,
  success,
}: {
  label: string;
  value: string;
  success?: boolean;
}) {
  const { colors } = useTheme();
  return (
    <View style={styles.healthRow}>
      {success !== undefined && (
        <Icon
          name={success ? "checkCircle" : "warning"}
          size={18}
          color={success ? colors.positive : colors.warning}
        />
      )}
      <Ink kind="control" muted style={styles.healthLabel}>
        {label}
      </Ink>
      <Ink kind="control" style={styles.healthValue}>
        {value}
      </Ink>
    </View>
  );
}

const styles = StyleSheet.create(({ colors }) => ({
  content: {
    gap: space.md,
  },
  progress: { flexDirection: "row", gap: 5, paddingTop: space.md },
  progressSegment: { flex: 1, height: 4, borderRadius: 2 },
  stepLabel: { marginTop: -space.xs },
  panel: { gap: space.md, paddingTop: space.sm },
  iconTile: {
    width: 44,
    height: 44,
    borderRadius: 14,
    alignItems: "center",
    justifyContent: "center",
    marginBottom: space.xs,
  },
  addressCard: {
    flexDirection: "row",
    alignItems: "center",
    gap: space.sm,
    minHeight: 48,
    paddingHorizontal: space.md,
    borderWidth: StyleSheet.hairlineWidth,
    borderRadius: 16,
    backgroundColor: colors.grouped,
  },
  addressText: { flex: 1, textAlign: "auto" },
  healthCard: {
    borderWidth: StyleSheet.hairlineWidth,
    borderRadius: 16,
    paddingHorizontal: space.md,
    paddingVertical: space.xs,
  },
  healthRow: {
    minHeight: 40,
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: space.md,
  },
  healthLabel: { flex: 1 },
  healthValue: { maxWidth: "55%", textAlign: "auto" },
  reviewCard: {
    borderWidth: StyleSheet.hairlineWidth,
    borderRadius: 18,
    padding: space.md,
    gap: space.xs,
  },
  reviewDivider: { height: StyleSheet.hairlineWidth, marginVertical: space.xs },
  actions: {
    flexDirection: "row",
    flexWrap: "wrap",
    justifyContent: "space-between",
    gap: space.sm,
    paddingTop: space.lg,
  },
}));
