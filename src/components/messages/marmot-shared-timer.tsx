import { randomUUID } from "expo-crypto";
import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { ScrollView, View } from "react-native";
import { StyleSheet } from "react-native-unistyles";
import { GlassInput } from "@/components/glassyui/glass-input";
import { DialogModal, useDialog } from "@/components/ui/dialog";
import { Action, Icon, Ink, Screen } from "@/components/ui/kit";
import { PreferenceToggle } from "@/components/ui/list-group";
import {
  cancelAppReminder,
  scheduleAppReminder,
} from "@/core/messaging/special-messages/reminders";
import {
  encodeSharedTimerControl,
  encodeSharedTimerCreate,
  encodeSharedTimerJoin,
  encodeSharedTimerLeave,
  formatStopwatchMs,
  type SharedTimerState,
} from "@/core/messaging/special-messages/shared-timer";
import { namespaces } from "@/i18n";
import { radius, space, useTheme } from "@/theme";
import { useMarmotError } from "./use-marmot-error";

const alarmPresets = [
  { key: "5m", minutes: 5 },
  { key: "15m", minutes: 15 },
  { key: "1h", minutes: 60 },
  { key: "24h", minutes: 1440 },
] as const;

export function MarmotSharedTimerComposer({
  cancel,
  canSend,
  onSend,
}: {
  cancel: () => void;
  canSend: () => boolean;
  onSend: (body: string) => Promise<unknown>;
}) {
  return (
    <DialogModal
      animationType="slide"
      presentationStyle="pageSheet"
      onRequestClose={cancel}
    >
      <MarmotSharedTimerComposerContent
        cancel={cancel}
        canSend={canSend}
        onSend={onSend}
      />
    </DialogModal>
  );
}

function MarmotSharedTimerComposerContent({
  cancel,
  canSend,
  onSend,
}: {
  cancel: () => void;
  canSend: () => boolean;
  onSend: (body: string) => Promise<unknown>;
}) {
  const { t } = useTranslation(namespaces);
  const error = useMarmotError();
  const dialog = useDialog();

  const [mode, setMode] = useState<"stopwatch" | "alarm">("stopwatch");
  const [title, setTitle] = useState("");
  const [autoStart, setAutoStart] = useState(true);
  const [minutesText, setMinutesText] = useState("15");
  const [working, setWorking] = useState(false);

  const alarmMinutes = Number(minutesText);
  const validAlarm =
    mode !== "alarm" ||
    (/^\d{1,4}$/.test(minutesText.trim()) &&
      alarmMinutes >= 1 &&
      alarmMinutes <= 10_080);

  const valid = Boolean(title.trim()) && validAlarm;

  async function create() {
    if (working || !canSend() || !valid) return;
    const payload = encodeSharedTimerCreate({
      id: randomUUID(),
      mode,
      title: title.trim(),
      targetAtMs:
        mode === "alarm" ? Date.now() + alarmMinutes * 60_000 : null,
      autoStart: mode === "stopwatch" ? autoStart : true,
    });
    setWorking(true);
    try {
      await onSend(payload);
      cancel();
    } catch (reason) {
      dialog.show({ title: error(reason), tone: "error" });
    } finally {
      setWorking(false);
    }
  }

  return (
    <Screen>
      <ScrollView
        contentContainerStyle={styles.scrollContent}
        keyboardShouldPersistTaps="handled"
      >
        <Ink kind="title">{t("messages:marmot.newSharedTimer")}</Ink>

        <View style={styles.modeRow}>
          <Action
            size="sm"
            variant={mode === "stopwatch" ? "prominent" : "soft"}
            style={styles.modeButton}
            onPress={() => setMode("stopwatch")}
          >
            {t("messages:marmot.timerModeStopwatch")}
          </Action>
          <Action
            size="sm"
            variant={mode === "alarm" ? "prominent" : "soft"}
            style={styles.modeButton}
            onPress={() => setMode("alarm")}
          >
            {t("messages:marmot.timerModeAlarm")}
          </Action>
        </View>

        <GlassInput
          label={t("messages:marmot.timerTitle")}
          value={title}
          onChangeText={setTitle}
          maxLength={120}
        />

        {mode === "stopwatch" ? (
          <PreferenceToggle
            title={t("messages:marmot.timerAutoStart")}
            value={autoStart}
            onChange={setAutoStart}
          />
        ) : (
          <View style={styles.alarmSection}>
            <Ink kind="label">{t("messages:marmot.timerAlarmIn")}</Ink>
            <View style={styles.chipsRow}>
              {alarmPresets.map((preset) => (
                <Action
                  key={preset.key}
                  size="sm"
                  variant={
                    minutesText === String(preset.minutes) ? "prominent" : "soft"
                  }
                  onPress={() => setMinutesText(String(preset.minutes))}
                >
                  {t(`messages:marmot.pollDuration.${preset.key}`)}
                </Action>
              ))}
            </View>
            <GlassInput
              label={t("messages:marmot.timerCustomMinutes")}
              value={minutesText}
              onChangeText={setMinutesText}
              keyboardType="number-pad"
              maxLength={4}
            />
          </View>
        )}

        <View style={styles.footerActions}>
          <Action
            onPress={() => void create()}
            disabled={working || !valid || !canSend()}
          >
            {mode === "stopwatch"
              ? t("messages:marmot.sendStopwatch")
              : t("messages:marmot.sendAlarm")}
          </Action>
          <Action variant="ghost" onPress={cancel} disabled={working}>
            {t("common:cancel")}
          </Action>
        </View>
      </ScrollView>
    </Screen>
  );
}

export function MarmotSharedTimer({
  timer,
  names,
  canSend,
  onSendSpecial,
}: {
  timer: SharedTimerState;
  names: ReadonlyMap<string, string>;
  canSend: () => boolean;
  onSendSpecial: (body: string, reply: string) => Promise<unknown>;
}) {
  const { t } = useTranslation(namespaces);
  const { colors } = useTheme();
  const error = useMarmotError();
  const dialog = useDialog();
  const [busy, setBusy] = useState(false);
  const [nowMs, setNowMs] = useState(Date.now);

  useEffect(() => {
    if (!timer.running) return;
    const interval = setInterval(
      () => setNowMs(Date.now()),
      timer.mode === "stopwatch" ? 100 : 1_000,
    );
    return () => clearInterval(interval);
  }, [timer.mode, timer.running]);

  useEffect(() => {
    const reminderId = `alarm:${timer.timerId}`;
    if (
      timer.mode === "alarm" &&
      timer.joined &&
      timer.running &&
      timer.targetAtMs &&
      timer.targetAtMs > Date.now()
    ) {
      scheduleAppReminder(
        {
          id: reminderId,
          title: t("messages:marmot.timerModeAlarm"),
          body: timer.title,
          triggerAtSec: Math.floor(timer.targetAtMs / 1_000),
        },
        (triggered) => {
          dialog.show({
            title: triggered.title,
            message: triggered.body,
            tone: "info",
          });
        },
      );
      return () => cancelAppReminder(reminderId);
    }
    cancelAppReminder(reminderId);
    return undefined;
  }, [
    dialog,
    t,
    timer.joined,
    timer.mode,
    timer.running,
    timer.targetAtMs,
    timer.timerId,
    timer.title,
  ]);

  const elapsedMs =
    timer.accumulatedMs +
    (timer.running && timer.startedAtMs != null
      ? Math.max(0, nowMs - timer.startedAtMs)
      : 0);

  const remainingMs =
    timer.targetAtMs != null ? Math.max(0, timer.targetAtMs - nowMs) : 0;

  const participantNames = timer.participants
    .slice(0, 4)
    .map((key) => names.get(key) ?? `${key.slice(0, 6)}…`)
    .join(", ");

  async function sendEvent(body: string) {
    if (!canSend() || busy) return;
    setBusy(true);
    try {
      await onSendSpecial(body, timer.messageId);
    } catch (reason) {
      dialog.show({ title: error(reason), tone: "error" });
    } finally {
      setBusy(false);
    }
  }

  return (
    <View style={[styles.card, { borderColor: colors.line }]}>
      <View style={styles.headerRow}>
        <Icon
          name={timer.mode === "alarm" ? "bell" : "time"}
          size={16}
          color={colors.accent}
        />
        <Ink kind="label" style={styles.titleText}>
          {timer.title}
        </Ink>
      </View>

      <Ink kind="title" style={styles.clockDisplay}>
        {timer.mode === "stopwatch"
          ? formatStopwatchMs(elapsedMs)
          : remainingMs > 0
            ? formatStopwatchMs(remainingMs).replace(/\.\d$/, "")
            : timer.running
              ? t("messages:marmot.timerRinging")
              : t("messages:marmot.timerDismissed")}
      </Ink>

      {timer.mode === "alarm" && timer.targetAtMs && (
        <Ink kind="caption">
          {new Date(timer.targetAtMs).toLocaleTimeString([], {
            hour: "2-digit",
            minute: "2-digit",
          })}
        </Ink>
      )}

      <Ink kind="caption">
        {t("messages:marmot.timerParticipants", {
          count: timer.participants.length,
        })}
        {participantNames ? ` · ${participantNames}` : ""}
      </Ink>

      <View style={styles.controlsRow}>
        <Action
          size="sm"
          variant={timer.joined ? "soft" : "prominent"}
          disabled={busy || !canSend()}
          onPress={() =>
            void sendEvent(
              timer.joined
                ? encodeSharedTimerLeave(timer.timerId)
                : encodeSharedTimerJoin(timer.timerId),
            )
          }
        >
          {timer.joined
            ? t("messages:marmot.timerLeave")
            : t("messages:marmot.timerJoin")}
        </Action>

        {timer.joined && timer.mode === "stopwatch" && (
          <>
            <Action
              size="sm"
              variant="soft"
              disabled={busy || !canSend()}
              onPress={() =>
                void sendEvent(
                  encodeSharedTimerControl({
                    timerId: timer.timerId,
                    action: timer.running ? "pause" : "start",
                    atMs: Date.now(),
                    elapsedMs: timer.running ? elapsedMs : undefined,
                  }),
                )
              }
            >
              {timer.running
                ? t("messages:marmot.timerPause")
                : t("messages:marmot.timerStart")}
            </Action>
            {timer.running && (
              <Action
                size="sm"
                variant="soft"
                disabled={busy || !canSend()}
                onPress={() =>
                  void sendEvent(
                    encodeSharedTimerControl({
                      timerId: timer.timerId,
                      action: "lap",
                      atMs: Date.now(),
                      elapsedMs,
                    }),
                  )
                }
              >
                {t("messages:marmot.timerLap")}
              </Action>
            )}
            <Action
              size="sm"
              variant="ghost"
              disabled={busy || !canSend()}
              onPress={() =>
                void sendEvent(
                  encodeSharedTimerControl({
                    timerId: timer.timerId,
                    action: "reset",
                    atMs: Date.now(),
                  }),
                )
              }
            >
              {t("messages:marmot.timerReset")}
            </Action>
          </>
        )}

        {timer.joined && timer.mode === "alarm" && (
          <>
            <Action
              size="sm"
              variant="soft"
              disabled={busy || !canSend()}
              onPress={() =>
                void sendEvent(
                  encodeSharedTimerControl({
                    timerId: timer.timerId,
                    action: "snooze",
                    atMs: Date.now(),
                    nextTargetAtMs: Date.now() + 5 * 60_000,
                  }),
                )
              }
            >
              {t("messages:marmot.timerSnooze")}
            </Action>
            {timer.running && (
              <Action
                size="sm"
                variant="ghost"
                disabled={busy || !canSend()}
                onPress={() =>
                  void sendEvent(
                    encodeSharedTimerControl({
                      timerId: timer.timerId,
                      action: "pause",
                      atMs: Date.now(),
                    }),
                  )
                }
              >
                {t("messages:marmot.timerDismiss")}
              </Action>
            )}
          </>
        )}
      </View>

      {timer.laps.length > 0 && (
        <View style={[styles.lapsBox, { borderColor: colors.line }]}>
          {timer.laps.slice(-4).map((lap, index) => (
            <Ink key={`${lap.sender}-${index}`} kind="caption">
              #{timer.laps.length - Math.min(4, timer.laps.length) + index + 1}{" "}
              · {names.get(lap.sender) ?? `${lap.sender.slice(0, 6)}…`} ·{" "}
              {formatStopwatchMs(lap.elapsedMs)}
            </Ink>
          ))}
        </View>
      )}
    </View>
  );
}

const styles = StyleSheet.create({
  scrollContent: {
    gap: space.sm,
    paddingBottom: space.xl,
  },
  modeRow: {
    flexDirection: "row",
    gap: space.xs,
  },
  modeButton: {
    flex: 1,
  },
  alarmSection: {
    gap: space.xs,
  },
  chipsRow: {
    flexDirection: "row",
    flexWrap: "wrap",
    gap: space.xs,
  },
  footerActions: {
    gap: space.xs,
    marginTop: space.sm,
  },
  card: {
    padding: space.sm,
    gap: space.xs,
    borderRadius: radius.md,
    borderWidth: StyleSheet.hairlineWidth,
    minWidth: 230,
  },
  headerRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
  },
  titleText: {
    flexShrink: 1,
  },
  clockDisplay: {
    fontVariant: ["tabular-nums"],
  },
  controlsRow: {
    flexDirection: "row",
    flexWrap: "wrap",
    gap: space.xs,
    marginTop: 2,
  },
  lapsBox: {
    borderTopWidth: StyleSheet.hairlineWidth,
    paddingTop: space.xs,
    gap: 2,
  },
});
