import { ScreenHeader } from "@/components/navigation/screen-header";
import { useFocusEffect } from "expo-router";
import { protectSecrets } from "@/core/security/native-auth";
import { useCallback, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { AppState, View } from "react-native";
import { StyleSheet } from "react-native-unistyles";
import { useDialog } from "@/components/ui/dialog";
import { GlassInput } from "@/components/glassyui/glass-input";
import {
  SettingsDescription,
  ListGroup,
  ListRow,
} from "@/components/ui/list-group";
import { Action, Ink, Screen } from "@/components/ui/kit";
import {
  type MarmotBackupState,
  type MarmotRecoveryWords,
} from "@/core/marmot/native";
import { marmotErrorCode } from "@/core/marmot/errors";
import { namespaces } from "@/i18n";
import { useLocal } from "@/services/local-context";

export default function MarmotBackups() {
  const { t } = useTranslation(namespaces);
  const dialog = useDialog();
  const { backups, lock, marmotSession } = useLocal();
  const [state, setState] = useState<MarmotBackupState>();
  const [setup, setSetup] = useState<{
    positions: MarmotRecoveryWords["positions"];
    words?: string[];
  }>();
  const [first, setFirst] = useState("");
  const [second, setSecond] = useState("");
  const [restore, setRestore] = useState("");
  const [protection, setProtection] = useState<"waiting" | "failed" | "ready">(
    "waiting",
  );
  const protectedScreen = protection === "ready";
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState("");
  const screen = useRef<object>(null);
  const job = useRef(false);
  const confirming = useRef(false);
  const clear = useCallback(() => {
    confirming.current = false;
    setFirst("");
    setSecond("");
    setRestore("");
    setSetup(undefined);
  }, []);

  useFocusEffect(
    useCallback(() => {
      const token = {};
      screen.current = token;
      let stopBackupWatch: (() => void) | undefined;
      let startingBackupWatch = false;
      const release = protectSecrets(
        () => setProtection("ready"),
        () => setProtection("failed"),
      );
      const available = () =>
        screen.current === token &&
        AppState.currentState === "active" &&
        !lock.getState().locked;
      async function refreshOnce() {
        if (!available()) return;
        try {
          await marmotSession.ready();
          const next = await backups.read();
          if (available()) setState(next);
        } catch {
          if (available()) setNotice(t("messages:marmot.accountError"));
        }
      }
      async function observe() {
        if (startingBackupWatch || stopBackupWatch) return;
        startingBackupWatch = true;
        try {
          await marmotSession.ready();
          if (!available()) {
            startingBackupWatch = false;
            return;
          }
          const stop = backups.observe(
            (next) => {
              if (!available()) return;
              setState(next);
              setNotice("");
            },
            () => {
              startingBackupWatch = false;
              stopBackupWatch = undefined;
              if (available()) setNotice(t("messages:marmot.accountError"));
            },
          );
          if (screen.current === token) {
            startingBackupWatch = false;
            stopBackupWatch = stop;
          } else {
            startingBackupWatch = false;
            stop();
          }
        } catch {
          startingBackupWatch = false;
          if (available()) setNotice(t("messages:marmot.accountError"));
        }
      }
      const cancelSecret = () => {
        if (confirming.current) void backups.cancel().catch(() => undefined);
        clear();
      };
      const app = AppState.addEventListener("change", (next) => {
        if (next !== "active") cancelSecret();
        else {
          void refreshOnce();
          void observe();
        }
      });
      const locked = lock.subscribe((state, previous) => {
        if (state.locked === previous.locked) return;
        if (state.locked) cancelSecret();
        else {
          void refreshOnce();
          void observe();
        }
      });
      void observe();
      return () => {
        screen.current = null;
        stopBackupWatch?.();
        stopBackupWatch = undefined;
        app.remove();
        locked();
        setProtection("waiting");
        cancelSecret();
        release();
      };
    }, [backups, clear, lock, marmotSession, t]),
  );

  async function perform(work: (available: () => boolean) => Promise<void>) {
    const token = screen.current;
    const foreground = lock.foregroundGuard();
    const available = () =>
      token &&
      foreground() &&
      screen.current === token &&
      AppState.currentState === "active" &&
      !lock.getState().locked;
    if (job.current || !available()) return;
    job.current = true;
    setBusy(true);
    setNotice("");
    try {
      await work(() => Boolean(available()));
      const next = await backups.read();
      if (available()) setState(next);
    } catch (error) {
      if (available()) {
        const code = marmotErrorCode(error);
        if (code === "RecoverySetupExpired") clear();
        setNotice(
          t(
            code === "RecoveryMismatch"
              ? "messages:marmot.recoveryMismatch"
              : code === "InvalidRecoveryPhrase"
                ? "messages:marmot.invalidRecoveryPhrase"
                : code === "RecoverySetupExpired"
                  ? "messages:marmot.recoveryExpired"
                  : "messages:marmot.operationError",
          ),
        );
      }
    } finally {
      job.current = false;
      setBusy(false);
    }
  }

  return (
    <Screen
      keyboardAware
      navigationHeader={<ScreenHeader title={t("messages:marmot.backups")} />}
    >
      <SettingsDescription>
        {t("messages:marmot.backupScope")}
      </SettingsDescription>
      <SettingsDescription>
        {t("messages:marmot.backupConsent")}
      </SettingsDescription>
      {state && (
        <ListGroup>
          <ListRow
            title={t("messages:marmot.backups")}
            value={t(state.enabled ? "common:on" : "common:off")}
          />
          {state.enabled && (
            <ListRow
              title={t("messages:marmot.backupWriter")}
              value={t(state.thisDeviceWrites ? "common:on" : "common:off")}
            />
          )}
        </ListGroup>
      )}
      {protectedScreen && state && !setup && !state.enabled && (
        <Action
          disabled={busy}
          onPress={() =>
            void perform(async (available) => {
              const words = await backups.begin();
              if (available()) {
                confirming.current = true;
                setSetup(words);
              } else await backups.cancel();
            })
          }
        >
          {t("messages:marmot.beginBackup")}
        </Action>
      )}
      {protectedScreen && setup && (
        <ListGroup>
          {setup.words ? (
            <View style={styles.content}>
              <Ink>{t("messages:marmot.keepRecoveryWords")}</Ink>
              <View style={styles.phrase}>
                {setup.words.map((word, index) => (
                  <View key={index} style={styles.entry} accessible>
                    <Ink kind="caption" muted>
                      {index + 1}.
                    </Ink>
                    <Ink kind="rowTitle" style={styles.word}>
                      {word}
                    </Ink>
                  </View>
                ))}
              </View>
              <Action
                disabled={busy}
                onPress={() => setSetup({ positions: setup.positions })}
              >
                {t("messages:marmot.savedRecoveryWords")}
              </Action>
            </View>
          ) : (
            <View style={styles.content}>
              <Ink>{t("messages:marmot.checkRecoveryWords")}</Ink>
              {setup.positions.map((position, index) => (
                <GlassInput
                  key={position}
                  label={t("messages:marmot.confirmRecoveryWord", { position })}
                  value={index === 0 ? first : second}
                  onChangeText={index === 0 ? setFirst : setSecond}
                  secureTextEntry
                  autoCapitalize="none"
                  autoCorrect={false}
                  spellCheck={false}
                  autoComplete="off"
                  importantForAutofill="no"
                  editable={!busy}
                  maxLength={32}
                  textContentType="none"
                />
              ))}
              <Action
                disabled={busy || !first.trim() || !second.trim()}
                onPress={() =>
                  void perform(async () => {
                    const answers = [first.trim(), second.trim()] as const;
                    setFirst("");
                    setSecond("");
                    await backups.confirm(...answers);
                    clear();
                  })
                }
              >
                {t("messages:marmot.enableBackups")}
              </Action>
            </View>
          )}
          <Action
            disabled={busy}
            onPress={() => {
              clear();
              void perform(async () => backups.cancel());
            }}
          >
            {t("common:cancel")}
          </Action>
        </ListGroup>
      )}
      {state?.enabled && (
        <>
          <Action
            disabled={busy || !state.thisDeviceWrites}
            onPress={() =>
              void perform(async (available) => {
                const result = await backups.runDue();
                if (available())
                  setNotice(
                    t(
                      result === "finished_attempt"
                        ? "messages:marmot.backupAttemptFinished"
                        : "messages:marmot.backupNotDue",
                    ),
                  );
              })
            }
          >
            {t("messages:marmot.backupNow")}
          </Action>
          <Action
            disabled={busy}
            onPress={() =>
              void dialog.show({
                title: t("messages:marmot.disableBackups"),
                message: t("messages:marmot.previousBackupsRemain"),
                tone: "danger",
                dismissible: false,
                actions: [
                  { label: t("common:cancel"), tone: "cancel" },
                  {
                    label: t("common:done"),
                    tone: "danger",
                    onSelect: () => void perform(async () => backups.disable()),
                  },
                ],
              })
            }
          >
            {t("messages:marmot.disableBackups")}
          </Action>
        </>
      )}
      {protectedScreen && !setup && state && (
        <ListGroup title={t("messages:marmot.restoreBackup")}>
          <SettingsDescription>
            {t("messages:marmot.restoreScope")}
          </SettingsDescription>
          {state.operation &&
          (state.phase === "discovering" || state.phase === "restoring") ? (
            <Action
              disabled={busy}
              onPress={() => {
                const operation = state.operation;
                if (operation)
                  void perform(async () => backups.cancelRestore(operation));
              }}
            >
              {t("common:cancel")}
            </Action>
          ) : (
            <>
              <GlassInput
                label={t("messages:marmot.recoveryWords")}
                value={restore}
                onChangeText={setRestore}
                spellCheck={false}
                autoComplete="off"
                importantForAutofill="no"
                textContentType="none"
                editable={!busy}
                secureTextEntry
                autoCapitalize="none"
                autoCorrect={false}
              />
              <Action
                disabled={busy || !restore.trim()}
                onPress={() =>
                  void perform(async () => {
                    const value = restore.trim().split(/\s+/u).join(" ");
                    setRestore("");
                    await backups.restore(value);
                  })
                }
              >
                {t("messages:marmot.restoreBackup")}
              </Action>
            </>
          )}
          {(state.failed > 0 || state.skipped > 0) && (
            <Ink kind="caption" muted>
              {t("messages:marmot.restoreTotals", {
                failed: state.failed,
                skipped: state.skipped,
              })}
            </Ink>
          )}
          {state.phase !== "idle" && (
            <Ink accessibilityLiveRegion="polite">
              {t(`messages:marmot.backup_${state.phase}`, {
                count: state.imported,
              })}
            </Ink>
          )}
        </ListGroup>
      )}
      {protection === "failed" && (
        <Ink accessibilityLiveRegion="polite">
          {t("security:screenProtectionFailed")}
        </Ink>
      )}
      {notice && <Ink accessibilityLiveRegion="polite">{notice}</Ink>}
    </Screen>
  );
}

const styles = StyleSheet.create((theme) => ({
  content: { gap: theme.space.md, padding: theme.space.lg },
  phrase: {
    direction: "ltr",
    flexDirection: "row",
    flexWrap: "wrap",
    rowGap: theme.space.sm,
  },
  entry: {
    flexGrow: 1,
    flexBasis: 128,
    flexDirection: "row",
    gap: theme.space.xs,
    alignItems: "baseline",
  },
  word: { writingDirection: "ltr", textAlign: "left", flexShrink: 1 },
}));
