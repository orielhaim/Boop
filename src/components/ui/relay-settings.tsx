import { useIsFocused } from "expo-router";
import { useRef, useState, useSyncExternalStore } from "react";
import { useTranslation } from "react-i18next";
import { View } from "react-native";
import { StyleSheet } from "react-native-unistyles";
import { GlassInput } from "@/components/glassyui/glass-input";
import { useSocialRelayConnections } from "@/components/social/use-window";
import { useDialog } from "@/components/ui/dialog";
import { Action, Icon } from "@/components/ui/kit";
import {
  ListGroup,
  ListRow,
  PreferenceToggle,
  SettingsDescription,
} from "@/components/ui/list-group";
import { marmotRelays, type MarmotRelayLists } from "@/core/marmot/native";
import type { RelayEdit } from "@/core/nostr/account-relays";
import {
  relayPurposes,
  type FeatureRelay,
  type RelayPurpose,
} from "@/core/nostr/config";
import { relayUrl } from "@/core/nostr/relays";
import { namespaces, resolveLanguage } from "@/i18n";
import { formatDateTime, isolateText } from "@/i18n/format";
import { useFeatureConfiguration, useLocal } from "@/services/local-context";
import { useTheme } from "@/theme";

const statusLabels = {
  connected: "connections:connected",
  connecting: "connections:connecting",
  offline: "connections:disconnected",
  unknown: "common:unknown",
  disabled: "common:off",
  blocked: "common:unavailable",
} as const;

const editErrors = {
  InboxLimit: "connections:maxInbox",
  InboxVerification: "connections:inboxUnverified",
  RelayPolicy: "connections:relayPolicy",
  RelayRequired: "connections:generalRequired",
  RelayLimit: "connections:relayLimit",
  RelayDuplicate: "connections:duplicate",
} as const;

const capabilities = ["read", "write", "discovery"] as const;
const declarations = ["general", "inbox"] as const;
type Declaration = (typeof declarations)[number];
type Status = keyof typeof statusLabels;
type Panel = { kind: "add" } | { kind: "details" | "edit"; url: string };
type Commit = (edit: RelayEdit) => Promise<boolean>;

function editError(error: unknown) {
  if (!(error instanceof Error)) return "connections:saveError";
  return (
    Object.entries(editErrors).find(([code]) => code === error.message)?.[1] ??
    "connections:saveError"
  );
}

const normalize = (url: string) => relayUrl.safeParse(url).data ?? url;
const hasCapability = ({ read, write, discovery }: FeatureRelay) =>
  read || write || discovery;

export function RelaySettings() {
  const { t, i18n } = useTranslation(namespaces);
  const dialog = useDialog();
  const focused = useIsFocused();
  const { accountRelays, relays, marmotSession } = useLocal();
  const { enabled } = useFeatureConfiguration();
  const { colors } = useTheme();
  const {
    lists,
    relays: saved,
    eligible,
    incomingCalls,
    liveness: nativeStates,
  } = useSyncExternalStore(accountRelays.subscribe, accountRelays.snapshot);
  const callStates = useSyncExternalStore(
    relays.subscribe,
    relays.getRelayStates,
  );
  const runtime = useSyncExternalStore(
    marmotSession.subscribe,
    marmotSession.status,
  );
  const socialStates = useSocialRelayConnections(
    focused &&
      enabled.social &&
      eligible.some(
        (relay) => relay.purposes.includes("social") && hasCapability(relay),
      ),
  );
  const [panel, setPanel] = useState<Panel>();
  const [showAdvanced, setShowAdvanced] = useState(false);
  const [error, setError] = useState("");
  const pending = useRef(false);
  const [busy, setBusy] = useState(false);
  const nativeByUrl = new Map(
    nativeStates.map((state) => [normalize(state.url), state]),
  );
  const eligibleUrls = new Set(eligible.map(({ url }) => url));
  const activeRelays = eligible.filter(hasCapability);
  const configuredPurposes = new Set(
    activeRelays.flatMap(({ purposes }) => purposes),
  );
  const emptyPurposes = relayPurposes.filter(
    (purpose) => !configuredPurposes.has(purpose),
  );

  async function run(work: () => Promise<void>) {
    if (pending.current) return false;
    pending.current = true;
    setBusy(true);
    setError("");
    try {
      await work();
      return true;
    } finally {
      pending.current = false;
      setBusy(false);
    }
  }

  function commit(edit: RelayEdit) {
    return run(async () => {
      await accountRelays.edit(edit);
    });
  }

  async function confirm(
    title: string,
    message: string,
    label: string,
    tone: "primary" | "danger",
    edit: RelayEdit,
  ) {
    setError("");
    const result = await dialog.show({
      title,
      message,
      actions: [
        { label: t("common:cancel"), tone: "cancel" },
        {
          label,
          tone,
          run: async () => {
            try {
              await commit(edit);
            } catch (failure) {
              setError(t(editError(failure)));
              throw failure;
            }
          },
        },
      ],
    });
    return result === 1;
  }

  async function reconnect() {
    try {
      await run(async () => {
        if (enabled.calls) {
          for (const { url, purposes } of activeRelays)
            if (purposes.includes("calls")) relays.reconnect(url);
        }
        if (!enabled.chats || !configuredPurposes.has("chats")) return;
        if (runtime === "failed") await marmotSession.retry();
        if (runtime !== "ready") return;
        const chatUrls = new Set(
          activeRelays
            .filter(({ purposes }) => purposes.includes("chats"))
            .map(({ url }) => url),
        );
        const targets = nativeStates.filter(({ url }) =>
          chatUrls.has(normalize(url)),
        );
        const outcomes = await Promise.allSettled(
          targets.map(({ url }) => marmotRelays.reconnect(url)),
        );
        if (outcomes.some(({ status }) => status === "rejected"))
          setError(t("connections:reconnectError"));
      });
    } catch {
      setError(t("connections:reconnectError"));
    }
  }

  function relayStatus(relay: FeatureRelay, purpose: RelayPurpose): Status {
    const { url } = relay;
    if (!lists) return "unknown";
    if (!eligibleUrls.has(url)) return "blocked";
    if (!enabled[purpose] || !hasCapability(relay)) return "disabled";
    if (purpose === "chats") {
      return runtime === "ready"
        ? (nativeByUrl.get(url)?.status ?? "unknown")
        : "unknown";
    }
    if (purpose === "calls") return callStates[url] ?? "unknown";
    const connected = socialStates.get(url);
    if (connected === undefined) return "unknown";
    return connected ? "connected" : "offline";
  }

  function disclosure(open: boolean) {
    return (
      <Icon
        name={open ? "collapse" : "expand"}
        size={18}
        color={colors.muted}
      />
    );
  }

  return (
    <>
      <ListGroup title={t("connections:relays")}>
        {saved?.map((relay) => {
          const { url, purposes } = relay;
          const open = panel?.kind !== "add" && panel?.url === url;
          const states = purposes.map((purpose) => ({
            purpose,
            status: relayStatus(relay, purpose),
          }));
          const first = states[0]?.status ?? "disabled";
          const summary = states.every(({ status }) => status === first)
            ? statusLabels[first]
            : "connections:mixedStatus";
          const flags = capabilities.filter((key) => relay[key]);
          const chatState =
            purposes.includes("chats") && runtime === "ready"
              ? nativeByUrl.get(url)
              : undefined;

          return (
            <View key={url}>
              <ListRow
                title={isolateText(url)}
                detail={
                  purposes.length
                    ? purposes
                        .map((purpose) => t(`connections:${purpose}`))
                        .join(" · ")
                    : t("connections:noPurposes")
                }
                value={t(summary)}
                trailing={disclosure(open)}
                expanded={open}
                disabled={busy}
                onPress={() => {
                  setError("");
                  setPanel(open ? undefined : { kind: "details", url });
                }}
              />
              {open && panel.kind === "edit" ? (
                <RelayEditor
                  relay={relay}
                  saved={saved}
                  busy={busy}
                  commit={commit}
                  onClose={(updatedUrl) =>
                    setPanel({ kind: "details", url: updatedUrl ?? url })
                  }
                />
              ) : open ? (
                <View style={styles.detail}>
                  {states.map(({ purpose, status }) => (
                    <ListRow
                      key={purpose}
                      title={t(`connections:${purpose}`)}
                      value={t(statusLabels[status])}
                    />
                  ))}
                  <ListRow
                    title={t("connections:capabilities")}
                    value={
                      flags.length
                        ? flags
                            .map((flag) => t(`connections:${flag}`))
                            .join(" · ")
                        : t("connections:noCapabilities")
                    }
                  />
                  {lists && !eligibleUrls.has(url) ? (
                    <SettingsDescription>
                      {t("connections:relayPolicy")}
                    </SettingsDescription>
                  ) : null}
                  {chatState?.lastAttempt ? (
                    <ListRow
                      title={t("connections:lastAttempt")}
                      value={formatDateTime(
                        chatState.lastAttempt * 1_000,
                        resolveLanguage(i18n.resolvedLanguage),
                      )}
                    />
                  ) : null}
                  <ListRow
                    title={t("connections:edit")}
                    icon="edit"
                    disabled={busy}
                    onPress={() => setPanel({ kind: "edit", url })}
                  />
                  <ListRow
                    title={t("connections:remove")}
                    icon="trash"
                    disabled={busy}
                    onPress={() => {
                      void confirm(
                        t("connections:removeConfirm"),
                        isolateText(url),
                        t("common:remove"),
                        "danger",
                        { list: "removeFeatureRelay", url },
                      ).then((removed) => {
                        if (removed) setPanel(undefined);
                      });
                    }}
                  />
                </View>
              ) : null}
            </View>
          );
        })}
        {!saved ? (
          <ListRow title={t("connections:loading")} />
        ) : saved.length === 0 ? (
          <ListRow title={t("connections:empty")} />
        ) : null}
        <View>
          <ListRow
            title={t("connections:add")}
            icon="add"
            trailing={disclosure(panel?.kind === "add")}
            expanded={panel?.kind === "add"}
            disabled={busy || !saved}
            onPress={() => {
              setError("");
              setPanel(panel?.kind === "add" ? undefined : { kind: "add" });
            }}
          />
          {panel?.kind === "add" && (
            <RelayEditor
              busy={busy}
              saved={saved}
              commit={commit}
              onClose={(url) =>
                setPanel(url ? { kind: "details", url } : undefined)
              }
            />
          )}
        </View>
        <ListRow
          title={t("connections:reconnect")}
          icon="refresh"
          disabled={
            busy ||
            (!(configuredPurposes.has("calls") && enabled.calls) &&
              !(configuredPurposes.has("chats") && enabled.chats))
          }
          onPress={() => void reconnect()}
          showChevron={false}
        />
      </ListGroup>
      {saved && lists && emptyPurposes.length ? (
        <SettingsDescription>
          {t("connections:noPurposeRelays", {
            purposes: emptyPurposes
              .map((purpose) => t(`connections:${purpose}`))
              .join(", "),
          })}
        </SettingsDescription>
      ) : null}
      <ListGroup>
        <ListRow
          title={t("connections:restoreDefaults")}
          disabled={busy || !saved}
          onPress={() => {
            void confirm(
              t("connections:restoreConfirm"),
              t("connections:restoreHint"),
              t("connections:restore"),
              "primary",
              { list: "restoreFeatureRelays" },
            ).then((restored) => {
              if (restored) setPanel(undefined);
            });
          }}
        />
        <ListRow
          title={t("connections:advanced")}
          detail={t("connections:advancedSummary")}
          trailing={disclosure(showAdvanced)}
          expanded={showAdvanced}
          disabled={busy}
          onPress={() => setShowAdvanced(!showAdvanced)}
        />
      </ListGroup>
      {showAdvanced && (
        <PublishedRelays
          lists={lists}
          busy={busy}
          incomingCalls={incomingCalls}
          commit={async (edit) => {
            try {
              return await commit(edit);
            } catch (failure) {
              setError(t(editError(failure)));
              return false;
            }
          }}
          confirm={confirm}
        />
      )}
      {error ? <SettingsDescription>{error}</SettingsDescription> : null}
      {busy ? (
        <SettingsDescription>{t("connections:saving")}</SettingsDescription>
      ) : null}
    </>
  );
}

function RelayEditor({
  relay,
  saved,
  busy,
  commit,
  onClose,
}: {
  relay?: FeatureRelay;
  saved?: readonly FeatureRelay[];
  busy: boolean;
  commit: Commit;
  onClose: (url?: string) => void;
}) {
  const { t } = useTranslation(namespaces);
  const [draft, setDraft] = useState<FeatureRelay>(
    relay ?? {
      url: "",
      purposes: [],
      read: true,
      write: true,
      discovery: false,
    },
  );
  const [error, setError] = useState("");

  async function save() {
    if (busy) return;
    setError("");
    const result = relayUrl.safeParse(draft.url.trim());
    if (!result.success) {
      setError(t("connections:invalidUrl"));
      return;
    }
    const url = result.data;
    if (url !== relay?.url && saved?.some((row) => row.url === url)) {
      setError(t("connections:duplicate"));
      return;
    }
    try {
      if (
        await commit({
          list: "featureRelay",
          relay: { ...draft, url },
          replace: relay && url !== relay.url ? relay.url : undefined,
        })
      )
        onClose(url);
    } catch (failure) {
      setError(t(editError(failure)));
    }
  }

  return (
    <View style={styles.detail}>
      <View style={styles.input}>
        <RelayAddress
          value={draft.url}
          disabled={busy}
          onChange={(url) => {
            setDraft((previous) => ({ ...previous, url }));
            setError("");
          }}
        />
      </View>
      {relayPurposes.map((purpose) => (
        <PreferenceToggle
          key={purpose}
          title={t(`connections:${purpose}`)}
          detail={
            purpose === "social" ? t("connections:socialHint") : undefined
          }
          value={draft.purposes.includes(purpose)}
          disabled={busy}
          onChange={(value) => {
            setDraft((previous) => ({
              ...previous,
              purposes: value
                ? relayPurposes.filter(
                    (item) =>
                      item === purpose || previous.purposes.includes(item),
                  )
                : previous.purposes.filter((item) => item !== purpose),
            }));
            setError("");
          }}
        />
      ))}
      <View style={styles.editorDivider} />
      {capabilities.map((capability) => (
        <PreferenceToggle
          key={capability}
          title={t(`connections:${capability}`)}
          value={draft[capability]}
          disabled={busy}
          onChange={(value) =>
            setDraft((previous) => ({ ...previous, [capability]: value }))
          }
        />
      ))}
      {error ? <SettingsDescription>{error}</SettingsDescription> : null}
      <View style={styles.actions}>
        <Action variant="soft" disabled={busy} onPress={() => onClose()}>
          {t("common:cancel")}
        </Action>
        <Action
          variant="prominent"
          disabled={busy || !draft.url.trim()}
          onPress={() => void save()}
        >
          {t(relay ? "common:save" : "connections:addAction")}
        </Action>
      </View>
    </View>
  );
}

function RelayAddress({
  value,
  disabled,
  onChange,
}: {
  value: string;
  disabled: boolean;
  onChange: (value: string) => void;
}) {
  const { t } = useTranslation(namespaces);
  return (
    <GlassInput
      label={t("connections:address")}
      placeholder="wss://relay.example"
      value={value}
      editable={!disabled}
      onChangeText={onChange}
      autoCapitalize="none"
      style={styles.addressInput}
      autoCorrect={false}
      keyboardType="url"
      maxLength={2048}
    />
  );
}

function PublishedRelays({
  lists,
  busy,
  incomingCalls,
  commit,
  confirm,
}: {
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
  const { t } = useTranslation(namespaces);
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
      <ListGroup title={t("connections:publishedRelays")}>
        {addresses.map((url) => (
          <View key={url}>
            <ListRow title={isolateText(url)} />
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

const styles = StyleSheet.create(({ space, colors }) => ({
  detail: {
    borderTopWidth: StyleSheet.hairlineWidth,
    borderTopColor: colors.line,
    paddingVertical: space.sm,
  },
  input: { padding: space.lg, gap: space.sm },
  addressInput: { writingDirection: "ltr", textAlign: "left" },
  editorDivider: {
    backgroundColor: colors.line,
    height: StyleSheet.hairlineWidth,
    marginHorizontal: space.lg,
  },
  actions: {
    padding: space.lg,
    flexDirection: "row",
    flexWrap: "wrap",
    justifyContent: "flex-end",
    gap: space.sm,
  },
}));
