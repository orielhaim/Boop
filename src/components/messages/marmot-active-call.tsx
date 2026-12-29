import { router, useNavigation } from "expo-router";
import {
  type ComponentProps,
  createContext,
  type ReactNode,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { useTranslation } from "react-i18next";
import { Pressable, View } from "react-native";
import { StyleSheet } from "react-native-unistyles";
import { useStore } from "zustand";
import { useDialog } from "@/components/ui/dialog";
import {
  Action,
  Card,
  Icon,
  IconButton,
  Ink,
  tapFeedback,
} from "@/components/ui/kit";
import { discoverGroupCall } from "@/core/calling/group-presence";
import type { useGroupCallWindow } from "./marmot-window";
import { namespaces } from "@/i18n";
import { useLocal } from "@/services/local-context";
import { space, useTheme } from "@/theme";

type GroupCallStart = { disabled: boolean; onPress: () => void };
type ProfileCallPresentation = { shortcut?: ReactNode; status?: ReactNode };
const GroupCallStartContext = createContext<GroupCallStart | null>(null);

export function GroupCallHeaderButton({
  canDispatch,
}: {
  canDispatch: () => boolean;
}) {
  const { t } = useTranslation(namespaces);
  const dialog = useDialog();
  const start = useContext(GroupCallStartContext);
  return (
    <IconButton
      icon="phone"
      tone="plain"
      label={t("messages:marmot.startGroupCall")}
      disabled={!start || start.disabled}
      onPress={() => {
        if (!start || start.disabled || !canDispatch()) return;
        void dialog.show({
          title: t("messages:marmot.confirmGroupCall"),
          message: t("messages:marmot.confirmGroupCallHint"),
          actions: [
            { label: t("common:cancel"), tone: "cancel" },
            {
              label: t("calls:startCall"),
              tone: "primary",
              onSelect: () => {
                if (canDispatch()) start.onPress();
              },
            },
          ],
        });
      }}
    />
  );
}

export function MarmotActiveCall({
  group,
  members,
  discovery,
  canStart,
  enabled = true,
  profile,
  header,
}: {
  group: string;
  members?: readonly { id: string; name?: string | null; label?: string }[];
  discovery: ReturnType<typeof useGroupCallWindow>;
  canStart: boolean;
  enabled?: boolean;
  profile?: (call: ProfileCallPresentation) => ReactNode;
  header?: ReactNode;
}) {
  const { t } = useTranslation(namespaces);
  const dialog = useDialog();
  const navigation = useNavigation();
  const { colors } = useTheme();
  const { calling, privacy, lock, marmotChats } = useLocal();
  const sameChat = (id?: string) =>
    id !== undefined && marmotChats.conversationKey(id) === group;
  const state = useStore(calling.store);
  const lockState = useSyncExternalStore(lock.subscribe, lock.getState);
  const announcements = discovery.snapshot?.announcements;
  const privacyRevision = useSyncExternalStore(
    privacy.subscribe,
    privacy.revision,
  );
  const current =
    state.call && sameChat(state.call.groupId) && state.call.phase !== "ended"
      ? state.call
      : undefined;
  const pending = useRef<string>(undefined);
  const unavailable = state.unavailableGroupCall;
  const lobby = sameChat(state.groupLobby?.groupId)
    ? state.groupLobby
    : undefined;
  const [discovered, setDiscovered] =
    useState<ReturnType<typeof discoverGroupCall>>();
  const roster = useMemo(
    () =>
      new Map(
        members?.map((member) => [member.id, member.label || member.name]),
      ),
    [members],
  );
  useEffect(() => {
    let active = true;
    let timeout: ReturnType<typeof setTimeout> | undefined;
    function update() {
      if (!active) return;
      const next =
        enabled && !lockState.locked && lockState.active
          ? discoverGroupCall(
              announcements ?? [],
              (key) => roster.has(key) && !privacy.isBlocked(key),
            )
          : undefined;
      setDiscovered(next);
      if (next)
        timeout = setTimeout(update, Math.max(1, next.expiresAt - Date.now()));
    }
    queueMicrotask(update);
    return () => {
      active = false;
      clearTimeout(timeout);
    };
  }, [
    enabled,
    lockState.active,
    lockState.locked,
    announcements,
    privacy,
    privacyRevision,
    roster,
  ]);

  useEffect(() => {
    if (
      !enabled ||
      !current ||
      current.id !== pending.current ||
      lockState.locked
    )
      return;
    pending.current = undefined;
    router.push({
      pathname: "/call/[key]",
      params: { key: current.peerKey, callId: current.id },
    });
  }, [current, enabled, lockState.locked]);
  useEffect(() => {
    if (!enabled || !unavailable || pending.current !== unavailable.callId)
      return;
    pending.current = undefined;
    if (!lockState.locked)
      dialog.show({
        title: t("messages:marmot.groupCallUnavailable"),
        tone: "error",
      });
  }, [dialog, enabled, lockState.locked, t, unavailable]);

  const startGroupCall = useCallback(() => {
    const window = discovery.window?.getState();
    const currentLock = lock.getState();
    if (
      !navigation.isFocused() ||
      currentLock.locked ||
      !currentLock.active ||
      window?.status !== "ready"
    )
      return;
    const latest = discoverGroupCall(
      window.snapshot.announcements,
      (key) => roster.has(key) && !privacy.isBlocked(key),
    );
    const unavailable = calling.store.getState().unavailableGroupCall;
    if (
      latest &&
      (unavailable?.callId !== latest.call || unavailable.at < latest.updatedAt)
    )
      return;
    void calling.startGroup(marmotChats.currentGroup(group)).then((started) => {
      if (started)
        pending.current = calling.store.getState().groupLobby?.callId;
      else
        dialog.show({
          title: t("messages:marmot.groupCallStartFailed"),
          tone: "error",
        });
    });
  }, [
    calling,
    dialog,
    discovery.window,
    group,
    lock,
    marmotChats,
    navigation,
    privacy,
    roster,
    t,
  ]);

  if (lockState.locked) return null;
  if (!enabled) return profile?.({}) ?? null;
  const active =
    discovered &&
    (unavailable?.callId !== discovered.call ||
      unavailable.at < discovered.updatedAt)
      ? discovered
      : undefined;
  const full =
    active &&
    state.fullGroupCall?.callId === active.call &&
    state.fullGroupCall.at >= active.updatedAt;
  const isJoining = sameChat(state.joining?.groupId);
  if (!current && !lobby && !active && !isJoining) {
    const start: GroupCallStart = {
      disabled:
        !canStart ||
        !announcements ||
        Boolean(
          state.groupLobby ||
          state.joining ||
          (state.call && state.call.phase !== "ended"),
        ),
      onPress: startGroupCall,
    };
    if (profile)
      return profile({
        shortcut: (
          <GroupShortcut
            icon="phone"
            label={t("messages:marmot.shortcutCall")}
            description={t("calls:startCall")}
            {...start}
          />
        ),
      });
    if (header)
      return (
        <GroupCallStartContext.Provider value={canStart ? start : null}>
          {header}
        </GroupCallStartContext.Provider>
      );
    if (!canStart) return null;
    return (
      <View style={styles.row}>
        <Action size="sm" {...start}>
          {t("calls:startCall")}
        </Action>
      </View>
    );
  }
  const names = (
    current
      ? state.participants.map(({ key }) => key)
      : active
        ? active.members
        : []
  )
    .map((key) => roster.get(key))
    .filter(Boolean);
  const actionLabel = current
    ? t("messages:marmot.returnToCall")
    : lobby
      ? t("calls:end")
      : full
        ? t("messages:marmot.groupCallFull")
        : isJoining
          ? t("messages:marmot.joiningGroupCall")
          : t("messages:marmot.joinGroupCall");
  const action = {
    disabled:
      !current &&
      (isJoining ||
        !!full ||
        Boolean(state.groupLobby && !lobby) ||
        Boolean(state.call && state.call.phase !== "ended")),
    onPress: () => {
      if (!navigation.isFocused() || lock.getState().locked) return;
      if (current) {
        router.push({
          pathname: "/call/[key]",
          params: { key: current.peerKey, callId: current.id },
        });
      } else if (lobby) {
        calling.end();
      } else if (
        active &&
        active.expiresAt > Date.now() &&
        !lock.getState().locked
      ) {
        pending.current = active.call;
        void calling.join(
          marmotChats.currentGroup(group),
          active.call,
          active.routes,
        );
      }
    },
  };
  const status = (
    <View
      style={[
        styles.row,
        profile && styles.profileRow,
        { backgroundColor: colors.selected },
      ]}
    >
      <Icon name="audio" color={colors.accent} />
      <View style={styles.label}>
        <Ink>{t("messages:marmot.activeGroupCall")}</Ink>
        {names.length > 0 && (
          <Ink kind="caption" numberOfLines={1}>
            {names.join(", ")}
          </Ink>
        )}
      </View>
      {!profile && (
        <Action size="sm" {...action}>
          {actionLabel}
        </Action>
      )}
    </View>
  );
  if (profile)
    return profile({
      shortcut: (
        <GroupShortcut
          icon={lobby ? "hangup" : "phone"}
          label={actionLabel}
          description={actionLabel}
          {...action}
        />
      ),
      status,
    });
  return (
    <>
      <GroupCallStartContext.Provider value={null}>
        {header}
      </GroupCallStartContext.Provider>
      {status}
    </>
  );
}

export function GroupShortcut({
  icon,
  label,
  description,
  disabled,
  onPress,
}: {
  icon: ComponentProps<typeof Icon>["name"];
  label: string;
  description: string;
  disabled?: boolean;
  onPress: () => void;
}) {
  const { colors } = useTheme();
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={description}
      accessibilityState={{ disabled }}
      disabled={disabled}
      onPress={() => {
        tapFeedback();
        onPress();
      }}
      style={({ pressed }) => [
        styles.shortcut,
        pressed && { backgroundColor: colors.selected },
        disabled && { opacity: 0.5 },
      ]}
    >
      <Icon name={icon} size={22} />
      <Ink kind="caption" style={styles.shortcutLabel}>
        {label}
      </Ink>
    </Pressable>
  );
}

export function GroupShortcuts({ children }: { children: ReactNode }) {
  return <Card style={styles.shortcuts}>{children}</Card>;
}
const styles = StyleSheet.create({
  shortcuts: { flexDirection: "row" },
  shortcut: {
    flex: 1,
    minHeight: 60,
    alignItems: "center",
    justifyContent: "center",
    gap: space.xs,
    padding: space.sm,
  },
  shortcutLabel: { fontWeight: "600", textAlign: "center" },
  row: {
    flexDirection: "row",
    alignItems: "center",
    gap: 10,
    paddingVertical: 6,
    paddingHorizontal: 12,
    margin: 8,
    borderRadius: 14,
  },
  label: { flex: 1, minWidth: 0 },
  profileRow: { margin: 0 },
});
