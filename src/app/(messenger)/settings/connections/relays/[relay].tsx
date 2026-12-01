import { router, useFocusEffect, useLocalSearchParams } from "expo-router";
import { useCallback, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { View } from "react-native";
import { StyleSheet } from "react-native-unistyles";
import { ScreenHeader } from "@/components/navigation/screen-header";
import { Icon, Ink, Screen } from "@/components/ui/kit";
import {
  ListGroup,
  ListRow,
  SettingsDescription,
} from "@/components/ui/list-group";
import { LoadingSkeleton } from "@/components/ui/loading-skeleton";
import { Switch } from "@/components/ui/switch";
import {
  RelayConfigurationFields,
  RelayStatus,
  useRelayManagement,
} from "@/components/ui/relay-settings";
import { checkRelayHealth, type RelayHealth } from "@/core/nostr/relay-health";
import { relayUrl } from "@/core/nostr/relays";
import { directionFor, namespaces, resolveLanguage } from "@/i18n";
import { formatDateTime, isolateText } from "@/i18n/format";
import { useLocal } from "@/services/local-context";
import { useTheme } from "@/theme";

const connectionLabels = {
  reachable: "connections:wizardReachable",
  unreachable: "connections:wizardUnreachable",
  timeout: "connections:wizardTimeout",
} as const;

const protocolLabels = {
  compatible: "connections:wizardProtocolCompatible",
  restricted: "connections:wizardProtocolRestricted",
  unverified: "connections:wizardProtocolUnverified",
} as const;

export default function RelayDetails() {
  const { t, i18n } = useTranslation(namespaces);
  const { relay: address } = useLocalSearchParams<{ relay: string }>();
  const { identity } = useLocal();
  const { colors } = useTheme();
  const language = resolveLanguage(i18n.resolvedLanguage);
  const management = useRelayManagement({ live: true });
  const relay = management.saved?.find(({ url }) => url === address);
  const [health, setHealth] = useState<RelayHealth>();
  const [healthError, setHealthError] = useState("");
  const [checking, setChecking] = useState(false);
  const request = useRef<AbortController | undefined>(undefined);
  useFocusEffect(
    useCallback(
      () => () => {
        request.current?.abort();
        request.current = undefined;
        setChecking(false);
      },
      [],
    ),
  );

  async function check() {
    if (!relay || !relay.enabled || request.current) return;
    const controller = new AbortController();
    request.current = controller;
    setHealthError("");
    setChecking(true);
    try {
      if (!(await management.checkAddress(relay.url)))
        throw new Error("RelayPolicy");
      if (controller.signal.aborted) return;
      const result = await checkRelayHealth(
        identity.publicKey,
        relay.url,
        controller.signal,
      );
      if (!controller.signal.aborted) setHealth(result);
    } catch (failure) {
      if (!controller.signal.aborted) {
        setHealth(undefined);
        setHealthError(
          t(
            failure instanceof Error && failure.message === "RelayPolicy"
              ? "connections:relayPolicy"
              : "connections:wizardCheckFailed",
          ),
        );
      }
    } finally {
      if (request.current === controller) {
        request.current = undefined;
        setChecking(false);
      }
    }
  }

  const header = <ScreenHeader title={t("connections:relayDetails")} />;
  if (!management.saved || !relay) {
    return (
      <Screen navigationHeader={header}>
        {!management.saved ? (
          <LoadingSkeleton label={t("connections:loading")} />
        ) : (
          <ListGroup>
            <ListRow title={t("connections:relayMissing")} />
          </ListGroup>
        )}
      </Screen>
    );
  }

  const chatState =
    relay.purposes.includes("chats") && relay.enabled
      ? management.nativeByUrl.get(relay.url)
      : undefined;
  const declaredInbox = management.lists?.inbox.some(
    (url) => relayUrl.safeParse(url).data === relay.url,
  );
  const blocked =
    management.lists &&
    !management.eligible.some(({ url }) => url === relay.url);
  const host = new URL(relay.url).host;

  return (
    <Screen navigationHeader={header}>
      <View style={styles.hero}>
        <View style={styles.heroRow}>
          <View style={styles.icon}>
            <Icon name="connection" size={22} color={colors.accent} />
          </View>
          <Ink
            kind="heading"
            accessibilityRole="header"
            style={styles.heroName}
          >
            {isolateText(host)}
          </Ink>
          <Switch
            accessibilityLabel={t("connections:enabledFor", { address: host })}
            checked={relay.enabled}
            rtl={directionFor(language) === "rtl"}
            disabled={management.busy || checking}
            onCheckedChange={(enabled) =>
              void management.commit({
                list: "featureRelay",
                relay: { ...relay, enabled },
              })
            }
          />
        </View>
        <View style={styles.heroDetails}>
          <Ink kind="description" muted selectable>
            {isolateText(relay.url)}
          </Ink>
          {relay.enabled && <RelayStatus status={management.summary(relay)} />}
        </View>
      </View>
      <RelayConfigurationFields
        relay={relay}
        management={management}
        disabled={management.busy}
        onChange={(next) =>
          void management.commit({ list: "featureRelay", relay: next })
        }
      />
      {(declaredInbox ||
        relay.purposes.includes("chats") ||
        relay.purposes.includes("calls")) && (
        <ListGroup>
          <ListRow
            title={t("connections:inbox")}
            detail={t(
              declaredInbox
                ? "connections:inboxPublishedHint"
                : "connections:inboxNotPublishedHint",
            )}
            detailLines={3}
            onPress={() =>
              router.push("/settings/connections/relays/published")
            }
          />
        </ListGroup>
      )}
      <ListGroup title={t("connections:diagnostics")}>
        {chatState?.lastAttempt ? (
          <ListRow
            title={t("connections:lastAttempt")}
            value={formatDateTime(chatState.lastAttempt * 1_000, language)}
          />
        ) : null}
        {health && (
          <>
            <ListRow
              title={t("connections:connectivity")}
              value={t(connectionLabels[health.connectivity])}
            />
            <ListRow
              title={t("connections:protocol")}
              value={t(protocolLabels[health.protocol])}
            />
            {health.latencyMs !== undefined && (
              <ListRow
                title={t("connections:wizardLatency")}
                value={t("connections:latencyValue", {
                  ms: Math.round(health.latencyMs),
                })}
              />
            )}
          </>
        )}
        <ListRow
          icon="info"
          title={t(
            checking
              ? "connections:wizardChecking"
              : "connections:wizardCheckAction",
          )}
          disabled={checking || !relay.enabled || !!blocked}
          showChevron={false}
          onPress={() => void check()}
        />
        <ListRow
          icon="refresh"
          title={t(
            management.retrying
              ? "connections:retryingRelay"
              : "connections:reconnectRelay",
          )}
          disabled={management.busy || !management.canReconnect(relay)}
          showChevron={false}
          onPress={() => void management.reconnect(relay)}
        />
      </ListGroup>
      <ListGroup>
        <ListRow
          icon="edit"
          title={t("connections:editAddress")}
          onPress={() =>
            router.push({
              pathname: "/settings/connections/relays/add",
              params: { replace: relay.url },
            })
          }
        />
      </ListGroup>
      {blocked && (
        <SettingsDescription>
          {t("connections:relayPolicy")}
        </SettingsDescription>
      )}
      {!!healthError && (
        <SettingsDescription>{healthError}</SettingsDescription>
      )}
      {!!management.error && (
        <SettingsDescription>{management.error}</SettingsDescription>
      )}
      <ListGroup title={t("connections:destructiveActions")}>
        <ListRow
          leading={<Icon name="trash" color={colors.danger} />}
          title={t("connections:remove")}
          detail={t("connections:removeLocalHint")}
          disabled={management.busy}
          showChevron={false}
          onPress={() =>
            void management
              .confirm(
                t("connections:removeConfirm"),
                isolateText(relay.url),
                t("common:remove"),
                "danger",
                { list: "removeFeatureRelay", url: relay.url },
              )
              .then((removed) => {
                if (removed) router.dismissTo("/settings/connections");
              })
          }
        />
      </ListGroup>
    </Screen>
  );
}

const styles = StyleSheet.create(({ colors, space, radius }) => ({
  hero: {
    gap: space.xs,
    paddingHorizontal: space.xs,
    paddingVertical: space.sm,
  },
  heroRow: { flexDirection: "row", alignItems: "center", gap: space.md },
  heroName: { flex: 1 },
  heroDetails: { paddingStart: 44 + space.md, gap: space.xs },
  icon: {
    width: 44,
    height: 44,
    borderRadius: radius.round,
    alignItems: "center",
    justifyContent: "center",
    backgroundColor: colors.selected,
  },
}));
