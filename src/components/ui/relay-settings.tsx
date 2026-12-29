import { setStringAsync } from "expo-clipboard";
import { router, useFocusEffect, useIsFocused } from "expo-router";
import { useCallback, useRef, useState, useSyncExternalStore } from "react";
import { useTranslation } from "react-i18next";
import {
  AccessibilityInfo,
  Pressable,
  View,
  type TextInputProps,
} from "react-native";
import { StyleSheet } from "react-native-unistyles";
import Animated, { FadeIn, ZoomIn } from "react-native-reanimated";
import Svg, { Path } from "react-native-svg";
import { BoopLogo } from "@/components/ui/boop-logo";
import {
  summarizeConnections,
  type RelayStatus as Status,
} from "@/core/nostr/relay-status";
import { GlassInput } from "@/components/glassyui/glass-input";
import { GlassSheet } from "@/components/glassyui/glass-sheet";
import { ScreenHeader } from "@/components/navigation/screen-header";
import {
  useSocialRelayConnections,
  useSocialSession,
} from "@/components/social/use-window";
import { useDialog } from "@/components/ui/dialog";
import { Action, Icon, Ink, Screen, tapFeedback } from "@/components/ui/kit";
import {
  ListGroup,
  ListRow,
  PreferenceToggle,
  SettingsDescription,
} from "@/components/ui/list-group";
import { LoadingSkeleton } from "@/components/ui/loading-skeleton";
import { Switch } from "@/components/ui/switch";
import {
  useMarmotQuery,
  useMarmotRefresh,
} from "@/components/messages/use-marmot-query";
import { marmotRelays, type MarmotRelayLists } from "@/core/marmot/native";
import { marmotErrorCode } from "@/core/marmot/errors";
import type {
  MarmotRelayHealth,
  MarmotRelayRepairProposal,
} from "@/core/marmot/relay-contract";
import type { RelayEdit } from "@/core/nostr/account-relays";
import {
  relayPurposes,
  type FeatureRelay,
  type RelayPurpose,
} from "@/core/nostr/config";
import { relayUrl } from "@/core/nostr/relays";
import { reconnectSocialRelay } from "@/core/social/native";
import { directionFor, namespaces, resolveLanguage } from "@/i18n";
import { formatDateTime, isolateText } from "@/i18n/format";
import { useFeatureConfiguration, useLocal } from "@/services/local-context";
import { useTheme } from "@/theme";

const statusLabels = {
  connected: "connections:connected",
  connecting: "connections:connecting",
  offline: "connections:disconnected",
  unknown: "connections:notObserved",
  disabled: "connections:notInUse",
  blocked: "common:unavailable",
  mixed: "connections:mixedStatus",
} as const satisfies Record<Status, string>;

const editErrors = {
  InboxLimit: "connections:maxInbox",
  InboxVerification: "connections:inboxUnverified",
  RelayPolicy: "connections:relayPolicy",
  RelayRequired: "connections:generalRequired",
  RelayLimit: "connections:relayLimit",
  RelayDuplicate: "connections:duplicate",
} as const;

export const relayPermissions = ["read", "write", "discovery"] as const;
const declarations = ["general", "inbox"] as const;
type Declaration = (typeof declarations)[number];
type Commit = (edit: RelayEdit) => Promise<boolean>;

const normalize = (url: string) => relayUrl.safeParse(url).data ?? url;
const hasCapability = ({ read, write, discovery }: FeatureRelay) =>
  read || write || discovery;

export function useRelayManagement({ live = false } = {}) {
  const { t } = useTranslation(namespaces);
  const dialog = useDialog();
  const focused = useIsFocused();
  const { accountRelays, relays, marmotSession, identity } = useLocal();
  const { enabled } = useFeatureConfiguration();
  const {
    lists,
    relays: saved,
    eligible,
    incomingCalls,
    liveness,
  } = useSyncExternalStore(accountRelays.subscribe, accountRelays.snapshot);
  const callStates = useSyncExternalStore(
    relays.subscribe,
    relays.getRelayStates,
  );
  const runtime = useSyncExternalStore(
    marmotSession.subscribe,
    marmotSession.status,
  );
  const { session } = useSocialSession();
  const socialStates = useSocialRelayConnections(
    live && focused && enabled.social,
  );
  const pending = useRef(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [retrying, setRetrying] = useState<string>();
  const nativeByUrl = new Map(
    liveness.map((state) => [normalize(state.url), state]),
  );
  const activeUrls = new Set(
    eligible.filter(({ enabled }) => enabled).map(({ url }) => url),
  );
  const missingPurposes = relayPurposes.filter(
    (purpose) =>
      enabled[purpose] &&
      !eligible.some(
        (relay) =>
          relay.enabled &&
          hasCapability(relay) &&
          relay.purposes.includes(purpose),
      ),
  );

  async function run(
    work: () => Promise<void>,
    reconnect = false,
    rethrow = false,
  ) {
    if (pending.current) return false;
    pending.current = true;
    setBusy(true);
    setError("");
    try {
      await work();
      return true;
    } catch (failure) {
      const code = failure instanceof Error ? failure.message : "";
      const key = Object.entries(editErrors).find(
        ([name]) => name === code,
      )?.[1];
      setError(
        t(
          reconnect
            ? "connections:retryFailed"
            : (key ?? "connections:saveError"),
        ),
      );
      if (rethrow) throw failure;
      return false;
    } finally {
      pending.current = false;
      setBusy(false);
    }
  }

  function commit(edit: RelayEdit) {
    return run(() => accountRelays.edit(edit));
  }

  async function confirm(
    title: string,
    message: string,
    label: string,
    tone: "primary" | "danger",
    edit: RelayEdit,
  ) {
    let saved = false;
    await dialog.show({
      title,
      message,
      actions: [
        { label: t("common:cancel"), tone: "cancel" },
        {
          label,
          tone,
          run: async () => {
            saved = await run(() => accountRelays.edit(edit), false, true);
          },
        },
      ],
    });
    return saved;
  }

  function status(relay: FeatureRelay, purpose: RelayPurpose): Status {
    if (
      !relay.enabled ||
      !relay.purposes.includes(purpose) ||
      !enabled[purpose] ||
      !hasCapability(relay)
    )
      return "disabled";
    if (!lists) return "unknown";
    if (!activeUrls.has(relay.url)) return "blocked";
    if (purpose === "chats")
      return runtime === "ready"
        ? (nativeByUrl.get(relay.url)?.status ?? "unknown")
        : "unknown";
    if (purpose === "calls") return callStates[relay.url] ?? "unknown";
    const connected = socialStates.get(relay.url);
    return connected === undefined
      ? "unknown"
      : connected
        ? "connected"
        : "offline";
  }

  function summary(relay: FeatureRelay): Status {
    return summarizeConnections(
      relay.purposes.map((purpose) => status(relay, purpose)),
    );
  }

  function canReconnect(relay: FeatureRelay) {
    return (
      activeUrls.has(relay.url) &&
      hasCapability(relay) &&
      relay.purposes.some((purpose) => enabled[purpose])
    );
  }

  async function reconnect(relay: FeatureRelay) {
    if (!canReconnect(relay) || pending.current) return false;
    setRetrying(relay.url);
    return run(async () => {
      const targets: Promise<unknown>[] = [];
      if (relay.purposes.includes("chats") && enabled.chats) {
        if (runtime === "failed") targets.push(marmotSession.retry());
        else if (runtime === "ready")
          targets.push(
            marmotRelays.reconnect(
              identity.publicKey,
              nativeByUrl.get(relay.url)?.url ?? relay.url,
            ),
          );
      }
      if (relay.purposes.includes("calls") && enabled.calls)
        relays.reconnect(relay.url);
      if (relay.purposes.includes("social") && enabled.social) {
        if (session) targets.push(reconnectSocialRelay(session, relay.url));
        else targets.push(Promise.reject(new Error("SocialSessionClosed")));
      }
      const results = await Promise.allSettled(targets);
      if (results.some((result) => result.status === "rejected"))
        throw new Error("RelayReconnect");
    }, true).finally(() => setRetrying(undefined));
  }

  return {
    saved,
    lists,
    eligible,
    incomingCalls,
    busy,
    error,
    retrying,
    nativeByUrl,
    missingPurposes,
    status,
    summary,
    canReconnect,
    reconnect,
    commit,
    confirm,
    checkAddress: accountRelays.checkAddress,
  };
}

export type RelayManagement = ReturnType<typeof useRelayManagement>;

const purposeIcons = {
  chats: "chat",
  calls: "phone",
  social: "social",
} as const;
const appear = ZoomIn.duration(215);
const reveal = FadeIn.duration(160);

function ConnectionMap({
  relays,
  status,
  rtl,
}: {
  relays: readonly FeatureRelay[];
  status: RelayManagement["status"];
  rtl: boolean;
}) {
  const { t } = useTranslation(namespaces);
  const { colors, reduceMotion } = useTheme();
  const { enabled } = useFeatureConfiguration();
  const branches = relayPurposes.map((purpose, index) => {
    const state = summarizeConnections(
      relays.map((relay) => status(relay, purpose)),
    );
    const ready = state === "connected";
    const key =
      state === "disabled" && !enabled[purpose]
        ? "common:off"
        : state === "unknown"
          ? "common:unknown"
          : statusLabels[state];
    const x = rtl ? 250 - 100 * index : 50 + 100 * index;
    const color = ready
      ? colors.positive
      : state === "blocked" || state === "offline"
        ? colors.danger
        : state === "mixed" || state === "connecting"
          ? colors.accent
          : colors.muted;
    return { purpose, state, color, ready, x, label: t(key) };
  });
  return (
    <View style={styles.network}>
      <View
        style={styles.routes}
        importantForAccessibility="no-hide-descendants"
        accessibilityElementsHidden
      >
        <Svg
          width="100%"
          height="100%"
          viewBox="0 0 300 82"
          preserveAspectRatio="none"
        >
          {branches.map(({ purpose, ready, x, color }) => (
            <Path
              key={purpose}
              d={`M150 22 C150 61 ${x} 32 ${x} 82`}
              fill="none"
              stroke={color}
              strokeOpacity={ready ? 0.7 : 0.35}
              strokeWidth={ready ? 1.8 : 1.2}
              strokeLinecap="round"
              strokeDasharray={ready ? undefined : "3 5"}
            />
          ))}
        </Svg>
        <View style={styles.hub}>
          <BoopLogo size={48} />
        </View>
      </View>
      <View style={styles.services}>
        {branches.map(({ purpose, state, color, label }) => (
          <View
            key={purpose}
            style={styles.branch}
            accessible
            accessibilityLabel={`${t(`connections:${purpose}`)}, ${label}`}
          >
            <Animated.View
              key={state}
              entering={reduceMotion ? undefined : appear}
              style={[styles.node, { borderColor: color + "38" }]}
            >
              <Icon
                name={purposeIcons[purpose]}
                color={color}
                weight="duotone"
                size={23}
              />
            </Animated.View>
            <Ink kind="control" style={styles.center}>
              {t(`connections:${purpose}`)}
            </Ink>
            <Animated.View
              key={label}
              entering={reduceMotion ? undefined : reveal}
            >
              <Ink kind="caption" style={[styles.center, { color }]}>
                {label}
              </Ink>
            </Animated.View>
          </View>
        ))}
      </View>
    </View>
  );
}

export function RelayStatus({ status }: { status: Status }) {
  const { t } = useTranslation(namespaces);
  const { colors } = useTheme();
  return (
    <View style={styles.status}>
      <View
        style={[
          styles.dot,
          {
            backgroundColor:
              status === "connected"
                ? colors.positive
                : status === "connecting" || status === "mixed"
                  ? colors.accent
                  : status === "blocked"
                    ? colors.danger
                    : colors.muted,
          },
        ]}
      />
      <Ink kind="description" muted>
        {t(statusLabels[status])}
      </Ink>
    </View>
  );
}

export function RelaySettings() {
  const { t, i18n } = useTranslation(namespaces);
  const { colors } = useTheme();
  const { identity } = useLocal();
  const healthQuery = useMarmotQuery(marmotRelays.health, "relayHealthChanged");
  const selection = useMarmotQuery(
    marmotRelays.selectedOnly,
    "relayHealthChanged",
  );
  const management = useRelayManagement({ live: true });
  const {
    saved,
    lists,
    missingPurposes,
    busy,
    error,
    commit,
    summary,
    reconnect,
    canReconnect,
    confirm,
  } = management;
  const [menu, setMenu] = useState<{ url: string; removing: boolean }>();
  const [copyFailed, setCopyFailed] = useState(false);
  const rtl = directionFor(resolveLanguage(i18n.resolvedLanguage)) === "rtl";
  const selected = saved?.find(({ url }) => url === menu?.url);
  useFocusEffect(useCallback(() => () => setMenu(undefined), []));

  if (!saved) return <LoadingSkeleton label={t("connections:loading")} />;

  return (
    <>
      <ConnectionMap relays={saved} status={management.status} rtl={rtl} />
      <ListGroup title={t("connections:relays")}>
        {saved.map((relay) => {
          const host = new URL(relay.url);
          const address =
            host.host + (host.pathname === "/" ? "" : host.pathname);
          const purposes = relay.purposes.length
            ? relay.purposes
                .map((purpose) => t(`connections:${purpose}`))
                .join(" · ")
            : t("connections:noPurposes");
          const openMenu = () => {
            tapFeedback();
            setCopyFailed(false);
            setMenu({ url: relay.url, removing: false });
          };
          const openRelay = () => {
            tapFeedback();
            router.push({
              pathname: "/settings/connections/relays/[relay]",
              params: { relay: relay.url },
            });
          };
          return (
            <View key={relay.url} style={styles.relayRow}>
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={address}
                accessibilityHint={
                  relay.enabled
                    ? `${t(statusLabels[summary(relay)])}. ${purposes}`
                    : purposes
                }
                accessibilityActions={[
                  { name: "longpress", label: t("connections:relayActions") },
                ]}
                onAccessibilityAction={({ nativeEvent }) => {
                  if (nativeEvent.actionName === "longpress") openMenu();
                }}
                onLongPress={openMenu}
                onPress={openRelay}
                style={({ pressed }) => [
                  styles.relayLink,
                  pressed && { backgroundColor: colors.pressed },
                ]}
              >
                <View style={styles.relayText}>
                  <Ink kind="rowTitle" numberOfLines={2}>
                    {isolateText(address)}
                  </Ink>
                  {relay.enabled && <RelayStatus status={summary(relay)} />}
                  <Ink kind="description" muted>
                    {purposes}
                  </Ink>
                </View>
              </Pressable>
              <Switch
                accessibilityLabel={t("connections:enabledFor", { address })}
                checked={relay.enabled}
                disabled={busy}
                rtl={rtl}
                onCheckedChange={(enabled) =>
                  void commit({
                    list: "featureRelay",
                    relay: { ...relay, enabled },
                  })
                }
              />
              <Pressable
                accessible={false}
                importantForAccessibility="no-hide-descendants"
                onPress={openRelay}
                onLongPress={openMenu}
                style={styles.relayChevron}
              >
                <Icon name="next" size={16} color={colors.muted} />
              </Pressable>
            </View>
          );
        })}
        {saved.length === 0 && <ListRow title={t("connections:empty")} />}
        <ListRow
          title={t("connections:add")}
          icon="add"
          showChevron={false}
          onPress={() => router.push("/settings/connections/relays/add")}
        />
      </ListGroup>
      {lists && missingPurposes.length > 0 && (
        <SettingsDescription>
          {t("connections:noPurposeRelays", {
            purposes: missingPurposes
              .map((purpose) => t(`connections:${purpose}`))
              .join(", "),
          })}
        </SettingsDescription>
      )}
      {selection.active && (
        <ListGroup>
          {selection.value === undefined ? (
            <ListRow
              title={t(
                selection.error ? "common:retry" : "connections:loading",
              )}
              disabled={selection.busy}
              onPress={selection.refresh}
            />
          ) : (
            <PreferenceToggle
              title={t("connections:selectedRelaysOnly")}
              detail={t("connections:selectedRelaysOnlyHelp")}
              value={selection.value}
              disabled={selection.busy}
              onChange={(value) =>
                void selection.run(async () => {
                  await marmotRelays.setSelectedOnly(identity.publicKey, value);
                  return marmotRelays.selectedOnly(identity.publicKey);
                })
              }
            />
          )}
          {selection.error && (
            <SettingsDescription>
              {t("connections:saveError")}
            </SettingsDescription>
          )}
        </ListGroup>
      )}
      {healthQuery.active && (
        <RelayHealthPanel key={identity.publicKey} query={healthQuery} />
      )}
      <ListGroup>
        <ListRow
          title={t("connections:advanced")}
          icon="filters"
          detail={t("connections:advancedSummary")}
          onPress={() => router.push("/settings/connections/relays/published")}
        />
        <ListRow
          title={t("connections:restoreDefaults")}
          icon="rewind"
          showChevron={false}
          disabled={busy}
          onPress={() =>
            void confirm(
              t("connections:restoreConfirm"),
              t("connections:restoreHint"),
              t("connections:restore"),
              "primary",
              { list: "restoreFeatureRelays" },
            )
          }
        />
      </ListGroup>
      {error && <SettingsDescription>{error}</SettingsDescription>}
      {management.retrying && (
        <SettingsDescription>
          {t("connections:retryingRelay")}
        </SettingsDescription>
      )}
      {copyFailed && (
        <SettingsDescription>{t("connections:copyFailed")}</SettingsDescription>
      )}
      <GlassSheet
        title={selected ? isolateText(selected.url) : undefined}
        open={!!selected}
        onOpenChange={(open) => {
          if (!open) setMenu(undefined);
        }}
      >
        {selected && (
          <>
            {menu?.removing ? (
              <>
                <Ink>{t("connections:removeConfirm")}</Ink>
                <Action
                  variant="prominent"
                  disabled={busy}
                  onPress={() =>
                    void commit({
                      list: "removeFeatureRelay",
                      url: selected.url,
                    }).then((removed) => {
                      if (removed) setMenu(undefined);
                    })
                  }
                >
                  {t("connections:remove")}
                </Action>
                <Action
                  variant="soft"
                  onPress={() =>
                    setMenu({ url: selected.url, removing: false })
                  }
                >
                  {t("common:cancel")}
                </Action>
                {error && <SettingsDescription>{error}</SettingsDescription>}
              </>
            ) : (
              <>
                <ListRow
                  icon="refresh"
                  title={t("connections:reconnectRelay")}
                  disabled={busy || !canReconnect(selected)}
                  showChevron={false}
                  onPress={() => {
                    setMenu(undefined);
                    void reconnect(selected);
                  }}
                />
                <ListRow
                  icon="copy"
                  title={t("connections:copyAddress")}
                  showChevron={false}
                  onPress={() => {
                    setMenu(undefined);
                    void setStringAsync(selected.url).then(
                      (copied) => {
                        if (copied)
                          AccessibilityInfo.announceForAccessibility(
                            t("connections:addressCopied"),
                          );
                        else setCopyFailed(true);
                      },
                      () => setCopyFailed(true),
                    );
                  }}
                />
                <ListRow
                  leading={
                    <Icon name="trash" size={20} color={colors.danger} />
                  }
                  title={t("connections:remove")}
                  showChevron={false}
                  onPress={() => setMenu({ url: selected.url, removing: true })}
                />
              </>
            )}
          </>
        )}
      </GlassSheet>
    </>
  );
}

function RelayHealthPanel({
  query,
}: {
  query: ReturnType<typeof useMarmotQuery<MarmotRelayHealth>>;
}) {
  const { t, i18n } = useTranslation(namespaces);
  const { identity, accountRelays, isCurrent } = useLocal();
  const account = identity.publicKey;
  const health = query.value;
  const [repair, setRepair] = useState<MarmotRelayRepairProposal>();
  const [working, setWorking] = useState(false);
  const [error, setError] = useState("");
  const [failed, setFailed] = useState<"inbox" | "general">();
  const [reviewRequired, setReviewRequired] = useState(false);
  const probing =
    health?.rows.some((row) => row.checking) ||
    query.error === "RelayCheckRunning";
  useMarmotRefresh(query, probing ? 1_500 : undefined);
  async function review() {
    if (working || !isCurrent()) return;
    setWorking(true);
    setError("");
    try {
      const proposal = await marmotRelays.proposeRepair(account);
      if (!isCurrent()) return;
      setReviewRequired(false);
      setFailed(undefined);
      setRepair(proposal);
    } catch {
      setError(t("connections:relayHealthUnavailable"));
    } finally {
      setWorking(false);
    }
  }
  async function apply() {
    if (working || !isCurrent() || !repair || reviewRequired) return;
    setWorking(true);
    setError("");
    try {
      const outcome = await accountRelays.repair(repair);
      if (!isCurrent()) return;
      await query.run(async () => outcome.health);
      if (outcome.inboxError || outcome.nip65Error) {
        setFailed(outcome.inboxError ? "inbox" : "general");
        setError(
          t(
            outcome.inboxPublished
              ? "connections:relayRepairNip65Failed"
              : "connections:relayRepairInboxFailed",
          ),
        );
        setReviewRequired(true);
      } else if (outcome.inboxPublished || outcome.nip65Published) {
        setRepair(undefined);
      } else {
        setError(t("connections:saveError"));
        setReviewRequired(true);
      }
    } catch (failure) {
      const code = marmotErrorCode(failure);
      setError(
        t(
          code === "StaleRelayRepairProposal"
            ? "connections:staleRelayRepair"
            : failure instanceof Error &&
                failure.message === "InboxVerification"
              ? "connections:inboxUnverified"
              : failure instanceof Error && failure.message === "RelayPolicy"
                ? "connections:relayPolicy"
                : "connections:saveError",
        ),
      );
      setReviewRequired(true);
      query.refresh();
    } finally {
      setWorking(false);
    }
  }
  const rolesLabel = (roles: readonly ("inbox" | "read" | "write")[]) =>
    roles.map((role) => t(`connections:relayRole.${role}`)).join(", ");
  const changes = repair
    ? [
        ...repair.inboxChanges.map((change) => ({
          list: "inbox" as const,
          change,
        })),
        ...repair.nip65Changes.map((change) => ({
          list: "general" as const,
          change,
        })),
      ]
    : [];
  return (
    <ListGroup title={t("connections:relayHealth")}>
      {!health ? (
        <ListRow
          title={t(
            query.error
              ? "connections:relayHealthUnavailable"
              : "connections:loading",
          )}
          icon={query.error ? "warning" : undefined}
        />
      ) : (
        <>
          {health.warnings
            .filter((warning) => !warning.dismissed)
            .map((warning) => (
              <View
                key={`${warning.kind}:${warning.affectedRelaysFingerprint}`}
              >
                <ListRow
                  icon={
                    warning.severity === "critical" ? "warning" : "connection"
                  }
                  title={t(`connections:relayWarning.${warning.kind}`)}
                  detail={
                    warning.relays.map((url) => isolateText(url)).join("\n") ||
                    undefined
                  }
                  detailLines={6}
                />
                {warning.severity !== "critical" && (
                  <Action
                    variant="soft"
                    disabled={working || query.busy}
                    onPress={() =>
                      void query.run(() =>
                        marmotRelays.dismiss(
                          account,
                          warning.kind,
                          warning.affectedRelaysFingerprint,
                        ),
                      )
                    }
                  >
                    {t("connections:dismissRelayWarning")}
                  </Action>
                )}
              </View>
            ))}
          {health.warnings.some((warning) => warning.dismissed) && (
            <Action
              variant="soft"
              disabled={working || query.busy}
              onPress={() =>
                void query.run(() => marmotRelays.clearDismissed(account))
              }
            >
              {t("connections:showDismissedRelayWarnings")}
            </Action>
          )}
          {health.rows.map((row) => (
            <ListRow
              key={row.url}
              title={isolateText(row.url)}
              detail={[
                rolesLabel(row.roles),
                t(statusLabels[row.liveness]),
                t(`connections:relayHealthState.${row.state}`),
                t(`connections:nip11Status.${row.capabilities.nip11Status}`),
                row.checkedAtUnix
                  ? formatDateTime(
                      row.checkedAtUnix * 1000,
                      resolveLanguage(i18n.resolvedLanguage),
                    )
                  : undefined,
                row.consecutiveFailures > 0
                  ? t("connections:relayConsecutiveFailures", {
                      count: row.consecutiveFailures,
                    })
                  : undefined,
                row.unhealthySinceUnix
                  ? t("connections:relayUnhealthySince", {
                      time: formatDateTime(
                        row.unhealthySinceUnix * 1000,
                        resolveLanguage(i18n.resolvedLanguage),
                      ),
                    })
                  : undefined,
                row.lastHealthyUnix
                  ? t("connections:relayLastHealthy", {
                      time: formatDateTime(
                        row.lastHealthyUnix * 1000,
                        resolveLanguage(i18n.resolvedLanguage),
                      ),
                    })
                  : undefined,
                ...[
                  row.capabilities.name,
                  row.capabilities.software,
                  row.capabilities.version,
                ].map((value) => (value ? isolateText(value) : undefined)),
                row.capabilities.effectiveMaxEventBytes == null
                  ? undefined
                  : t("connections:relayEventLimit", {
                      bytes: row.capabilities.effectiveMaxEventBytes,
                    }),
                row.capabilities.maxContentLength == null
                  ? undefined
                  : t("connections:relayContentLimit", {
                      bytes: row.capabilities.maxContentLength,
                    }),
                row.capabilities.minPowDifficulty == null
                  ? undefined
                  : t("connections:relayPow", {
                      difficulty: row.capabilities.minPowDifficulty,
                    }),
                row.capabilities.authRequired
                  ? t("connections:relayAuthRequired")
                  : undefined,
                row.capabilities.paymentRequired
                  ? t("connections:relayPaymentRequired")
                  : undefined,
                row.capabilities.restrictedWrites
                  ? t("connections:relayRestrictedWrites")
                  : undefined,
                row.capabilities.supportsNegentropy
                  ? t("connections:relayNegentropy")
                  : undefined,
              ]
                .filter(Boolean)
                .join(" · ")}
              detailLines={12}
            />
          ))}
          <Action
            variant="soft"
            disabled={
              working || query.busy || health.rows.some((row) => row.checking)
            }
            onPress={() =>
              void query.run(() => marmotRelays.health(account, true))
            }
          >
            {t("connections:checkRelays")}
          </Action>
          {query.error && (
            <SettingsDescription>
              {t(
                query.error === "RelayWarningNotDismissible"
                  ? "connections:relayWarningRequired"
                  : query.error === "RelayCheckRunning"
                    ? "connections:inboxAlreadyChecking"
                    : "connections:relayHealthUnavailable",
              )}
            </SettingsDescription>
          )}
          <Action
            variant="soft"
            disabled={working || query.busy}
            onPress={() => void review()}
          >
            {t("connections:reviewRelayRepair")}
          </Action>
          {repair && (
            <View>
              <ListRow
                title={t(`connections:relayRepairMode.${repair.mode}`)}
              />
              {changes
                .filter(({ list }) => !failed || list === failed)
                .map(({ list, change }, index) => (
                  <View key={`${list}:${index}`}>
                    <ListRow
                      title={`${t(`connections:${list}`)} · ${t(`connections:relayRepairDisposition.${change.disposition}`)} · ${rolesLabel(change.roles)}`}
                      detail={
                        change.reason
                          ? t(`connections:relayRepairReason.${change.reason}`)
                          : undefined
                      }
                      detailLines={3}
                    />
                    <Ink selectable>
                      {isolateText(JSON.stringify(change.rawFields))}
                    </Ink>
                  </View>
                ))}
              {repair.mode === "applicable" && !reviewRequired && (
                <>
                  <SettingsDescription>
                    {t("connections:relayRepairConsent")}
                  </SettingsDescription>
                  <Action
                    disabled={working || query.busy}
                    onPress={() => void apply()}
                  >
                    {t("connections:applyRelayRepair")}
                  </Action>
                </>
              )}
              <Action
                variant="soft"
                disabled={working}
                onPress={() => {
                  setRepair(undefined);
                  setError("");
                }}
              >
                {t("common:cancel")}
              </Action>
            </View>
          )}
          {error && <SettingsDescription>{error}</SettingsDescription>}
        </>
      )}
    </ListGroup>
  );
}

export function RelayConfigurationFields({
  relay,
  disabled,
  onChange,
  management,
}: {
  relay: FeatureRelay;
  disabled?: boolean;
  onChange: (relay: FeatureRelay) => void;
  management?: RelayManagement;
}) {
  const { t, i18n } = useTranslation(namespaces);
  const rtl = directionFor(resolveLanguage(i18n.resolvedLanguage)) === "rtl";
  return (
    <>
      <ListGroup title={t("connections:purposes")}>
        {relayPurposes.map((purpose) => {
          const assigned = relay.purposes.includes(purpose);
          const status =
            management && assigned && relay.enabled
              ? t(statusLabels[management.status(relay, purpose)])
              : undefined;
          return (
            <PreferenceToggle
              key={purpose}
              icon={purposeIcons[purpose]}
              title={t(`connections:${purpose}`)}
              detail={status}
              value={assigned}
              disabled={disabled}
              rtl={rtl}
              onChange={(value) =>
                onChange({
                  ...relay,
                  purposes: relayPurposes.filter((item) =>
                    item === purpose ? value : relay.purposes.includes(item),
                  ),
                })
              }
            />
          );
        })}
      </ListGroup>
      <ListGroup title={t("connections:localPermissions")}>
        {relayPermissions.map((permission) => (
          <PreferenceToggle
            key={permission}
            title={t(`connections:${permission}`)}
            detail={t(`connections:${permission}Hint`)}
            value={relay[permission]}
            disabled={disabled}
            rtl={rtl}
            onChange={(value) => onChange({ ...relay, [permission]: value })}
          />
        ))}
        {relay.purposes.includes("calls") && (
          <PreferenceToggle
            title={t("connections:callInbox")}
            detail={t("connections:callInboxHint")}
            value={relay.inbox}
            disabled={disabled}
            rtl={rtl}
            onChange={(value) => onChange({ ...relay, inbox: value })}
          />
        )}
      </ListGroup>
    </>
  );
}

export function RelayAddress({
  value,
  disabled,
  onChange,
  onSubmitEditing,
}: {
  value: string;
  disabled?: boolean;
  onChange: (value: string) => void;
  onSubmitEditing?: TextInputProps["onSubmitEditing"];
}) {
  const { t } = useTranslation(namespaces);
  return (
    <GlassInput
      label={t("connections:address")}
      placeholder="wss://relay.example"
      value={value}
      editable={!disabled}
      onChangeText={onChange}
      onSubmitEditing={onSubmitEditing}
      returnKeyType={onSubmitEditing ? "go" : "done"}
      autoCapitalize="none"
      style={styles.addressInput}
      autoCorrect={false}
      keyboardType="url"
      maxLength={2048}
    />
  );
}

export function PublishedRelaySettings() {
  const { t } = useTranslation(namespaces);
  const { lists, busy, error, incomingCalls, commit, confirm, eligible } =
    useRelayManagement();
  return (
    <Screen
      keyboardAware
      navigationHeader={
        <ScreenHeader title={t("connections:publishedRelays")} />
      }
    >
      <PublishedRelays
        {...{ lists, busy, incomingCalls, commit, confirm, eligible }}
      />
      {error && <SettingsDescription>{error}</SettingsDescription>}
    </Screen>
  );
}
function PublishedRelays({
  eligible,
  lists,
  busy,
  incomingCalls,
  commit,
  confirm,
}: {
  eligible: FeatureRelay[];
  lists: MarmotRelayLists | undefined;
  busy: boolean;
  incomingCalls: boolean;
  commit: Commit;
  confirm: (
    title: string,
    message: string,
    label: string,
    tone: "primary" | "danger",
    edit: RelayEdit,
  ) => Promise<boolean>;
}) {
  const { t, i18n } = useTranslation(namespaces);
  const { identity } = useLocal();
  const language = resolveLanguage(i18n.resolvedLanguage);
  const query = useMarmotQuery(marmotRelays.health, "relayHealthChanged");
  const snapshot = query.active ? query.value : undefined;
  const health = snapshot && {
    published: snapshot.inboxList === "published",
    rows: snapshot.rows.filter((row) => row.roles.includes("inbox")),
    warnings: snapshot.warnings.filter(
      (warning) => !warning.dismissed && warning.kind.includes("inbox"),
    ),
  };
  const reading = new Set(
    eligible
      .filter((r) => r.enabled && r.read && r.purposes.includes("chats"))
      .map((r) => normalize(r.url)),
  );
  const byUrl = new Map(health?.rows.map((row) => [normalize(row.url), row]));
  const checkable = health?.rows.some(
    (row) => reading.has(normalize(row.url)) && row.state !== "not_allowed",
  );
  // RelayHealthChanged omits checking and timestamps. A successful probe
  // can finish with the same state and leave no event to clear its spinner.
  const probing = query.error
    ? query.error === "RelayCheckRunning"
    : health?.rows.some((row) => row.checking);
  const checking = query.phase === "command" || probing;
  useMarmotRefresh(query, probing ? 1_500 : undefined);
  function inboxDetail(url: string) {
    const row = byUrl.get(url);
    if (!row) return;
    if (!reading.has(url) && row.state !== "not_allowed")
      return t("connections:inboxLocalOff");
    if (row.checking && probing) return t("connections:inboxChecking");
    const state = t(`connections:inboxStatus.${row.state}`);
    const reason =
      row.fault && (row.state === "failing" || row.state === "not_allowed")
        ? t(`connections:inboxFault.${row.fault}`)
        : undefined;
    const time = row.checkedAtUnix
      ? formatDateTime(row.checkedAtUnix * 1000, language)
      : undefined;
    return [state, reason, time].filter(Boolean).join(" · ");
  }
  const [input, setInput] = useState("");
  const [error, setError] = useState("");
  const published = {
    general: new Set(lists?.general.map(normalize)),
    inbox: new Set(lists?.inbox.map(normalize)),
  };
  const addresses = [
    ...new Set([...published.general, ...published.inbox]),
  ].sort();

  function apply(list: Declaration, url: string, enabled: boolean) {
    if (list === "inbox" && !enabled && published.inbox.size === 1) {
      return confirm(
        t("connections:disableLast"),
        t("connections:disableLastHint"),
        t("connections:disableInbox"),
        "danger",
        { list: "incomingCalls", enabled: false },
      );
    }
    return confirm(
      t(
        enabled ? "connections:publishConfirm" : "connections:unpublishConfirm",
      ),
      `${t(`connections:${list}`)}\n${isolateText(url)}`,
      t(enabled ? "connections:publish" : "common:remove"),
      enabled ? "primary" : "danger",
      { list, url, enabled },
    );
  }

  async function publish(list: Declaration) {
    const result = relayUrl.safeParse(input.trim());
    if (!result.success) {
      setError(t("connections:invalidUrl"));
      return;
    }
    if (published[list].has(result.data)) {
      setError(t("connections:alreadyPublished"));
      return;
    }
    if (await apply(list, result.data, true)) setInput("");
  }

  return (
    <>
      <SettingsDescription>{t("connections:advancedHelp")}</SettingsDescription>
      {query.active && (
        <ListGroup title={t("connections:inviteDelivery")}>
          {health && !health.published && (
            <ListRow icon="connection" title={t("connections:inboxUnknown")} />
          )}
          {health?.warnings.map(({ kind: warning }) => (
            <ListRow
              key={warning}
              icon={warning === "single_inbox_relay" ? "connection" : "warning"}
              title={t(`connections:relayWarning.${warning}`)}
            />
          ))}
          {health?.published &&
            !checkable &&
            health.rows.some((row) => row.state !== "not_allowed") && (
              <ListRow
                icon="warning"
                title={t("connections:inboxLocalOff")}
                detail={t("connections:inboxLocalHelp")}
                detailLines={4}
              />
            )}
          {!health &&
            (query.error ? (
              <ListRow
                icon="refresh"
                title={t("common:retry")}
                onPress={query.refresh}
                disabled={query.busy}
              />
            ) : (
              <ListRow title={t("connections:loading")} />
            ))}
          {checkable && (
            <ListRow
              icon="refresh"
              title={t(
                checking
                  ? "connections:inboxChecking"
                  : "connections:inboxCheck",
              )}
              detail={t("connections:inboxCheckHelp")}
              detailLines={4}
              disabled={busy || checking}
              onPress={() =>
                void query.run(() =>
                  marmotRelays.health(identity.publicKey, true),
                )
              }
            />
          )}
          {query.error && (
            <ListRow
              icon="warning"
              title={t(
                query.error === "RelayCheckRunning"
                  ? "connections:inboxAlreadyChecking"
                  : "connections:inboxUnverified",
              )}
            />
          )}
        </ListGroup>
      )}
      <ListGroup title={t("connections:publishedRelays")}>
        {addresses.map((url) => (
          <View key={url}>
            <ListRow
              title={isolateText(url)}
              detail={inboxDetail(url)}
              detailLines={3}
            />
            {declarations.map((list) => (
              <PreferenceToggle
                key={list}
                title={t(`connections:${list}`)}
                value={published[list].has(url)}
                disabled={
                  busy ||
                  (list === "inbox" &&
                    published.inbox.size === 1 &&
                    published.inbox.has(url) &&
                    !incomingCalls)
                }
                onChange={(value) => void apply(list, url, value)}
              />
            ))}
          </View>
        ))}
        {!addresses.length && (
          <ListRow
            title={t(lists ? "connections:nonePublished" : "common:unknown")}
          />
        )}
        <View style={styles.input}>
          <RelayAddress
            value={input}
            disabled={busy || !lists}
            onChange={(value) => {
              setInput(value);
              setError("");
            }}
          />
          {error ? <SettingsDescription>{error}</SettingsDescription> : null}
          <Action
            disabled={busy || !lists || !input.trim()}
            onPress={() => void publish("general")}
          >
            {t("connections:publishGeneral")}
          </Action>
          <Action
            disabled={busy || !lists || !input.trim()}
            onPress={() => void publish("inbox")}
          >
            {t("connections:publishInbox")}
          </Action>
        </View>
        <PreferenceToggle
          title={t("connections:incomingCalls")}
          value={incomingCalls}
          disabled={busy}
          onChange={(enabled) =>
            void commit({ list: "incomingCalls", enabled })
          }
        />
      </ListGroup>
    </>
  );
}

const styles = StyleSheet.create(({ space, colors, radius, glass }) => ({
  network: {
    width: "100%",
    alignSelf: "center",
    maxWidth: 440,
    paddingTop: space.xs,
  },
  routes: { height: 82, alignItems: "center" },
  hub: {
    position: "absolute",
    top: 0,
    boxShadow: glass.shadow,
    borderRadius: radius.control,
    backgroundColor: colors.grouped,
  },
  services: { flexDirection: "row" },
  branch: { flex: 1, alignItems: "center", gap: 2 },
  center: { textAlign: "center" },
  node: {
    width: 44,
    height: 44,
    alignItems: "center",
    justifyContent: "center",
    backgroundColor: colors.grouped,
    borderRadius: radius.round,
    borderWidth: 1,
    marginBottom: space.xs,
  },
  relayRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: space.sm,
  },
  relayLink: {
    flex: 1,
    flexDirection: "row",
    alignItems: "center",
    minHeight: 76,
    paddingStart: space.lg,
    paddingVertical: space.sm,
    gap: space.sm,
    borderRadius: 12,
  },
  relayText: { flex: 1, gap: 2 },
  relayChevron: {
    minWidth: 44,
    alignSelf: "stretch",
    alignItems: "center",
    justifyContent: "center",
  },
  status: { flexDirection: "row", alignItems: "center", gap: space.sm },
  dot: { width: 7, height: 7, borderRadius: 4 },
  input: { padding: space.lg, gap: space.sm },
  addressInput: { writingDirection: "ltr", textAlign: "left" },
}));
