import { ScreenHeader } from "@/components/navigation/screen-header";
import { reloadAppAsync } from "expo";
import { useCameraPermissions } from "expo-camera";
import { randomUUID } from "expo-crypto";
import { getDocumentAsync } from "expo-document-picker";
import { File, Paths } from "expo-file-system";
import * as Authentication from "expo-local-authentication";
import { useFocusEffect, useLocalSearchParams } from "expo-router";
import { protectSecrets } from "@/core/security/native-auth";
import { shareAsync } from "expo-sharing";
import { useCallback, useRef, useState, type ComponentRef } from "react";
import { useTranslation } from "react-i18next";
import {
  ActivityIndicator,
  AppState,
  Keyboard,
  Linking,
  View,
} from "react-native";
import { StyleSheet } from "react-native-unistyles";
import { PersonAvatar } from "@/components/people/person-avatar";
import { QrViewfinder } from "@/components/ui/qr-viewfinder";
import {
  ListGroup,
  ListRow,
  SettingsDescription,
} from "@/components/ui/list-group";
import { useTheme } from "@/theme";
import { useDialog } from "@/components/ui/dialog";
import { GlassInput } from "@/components/glassyui/glass-input";
import { Action, Card, Icon, Ink, Screen } from "@/components/ui/kit";
import { marmotAccounts } from "@/core/marmot/native";
import { backupKind, readIdentityBackup } from "@/core/identity/backup";
import { marmotErrorCode } from "@/core/marmot/errors";
import { toNpub } from "@/core/identity/keys";
import { namespaces } from "@/i18n";
import { useLocal } from "@/services/local-context";

const paint = () => new Promise<void>((resolve) => setTimeout(resolve, 32));
const secretInput = {
  secureTextEntry: true,
  autoCapitalize: "none",
  autoCorrect: false,
  spellCheck: false,
  autoComplete: "off",
  importantForAutofill: "no",
  maxLength: 512,
} as const;

function IdentityCard({
  label,
  publicKey,
}: {
  label: string;
  publicKey: string;
}) {
  return (
    <Card style={styles.identity}>
      <View
        importantForAccessibility="no-hide-descendants"
        accessibilityElementsHidden
      >
        <PersonAvatar publicKey={publicKey} name={label} hasName={false} />
      </View>
      <View style={styles.address}>
        <Ink kind="label">{label}</Ink>
        <Ink kind="caption" style={styles.key} selectable>
          {toNpub(publicKey)}
        </Ink>
      </View>
    </Card>
  );
}

export default function IdentityKeys() {
  const { t } = useTranslation(namespaces);
  const dialog = useDialog();
  const { mode } = useLocalSearchParams<{ mode?: string }>();
  const exporting = mode === "export";
  const { identity, lock, isCurrent, replaceIdentity } = useLocal();
  const [protectedWindow, setProtectedWindow] = useState(false);
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState("");
  const [rawKey, setRawKey] = useState("");
  const [input, setInput] = useState("");
  const [password, setPassword] = useState("");
  const [confirmation, setConfirmation] = useState("");
  const [candidate, setCandidate] = useState<{
    token: string;
    publicKey: string;
  } | null>(null);
  const importToken = useRef<string>(undefined);
  const [scan, setScan] = useState(false);
  const [permission, requestPermission] = useCameraPermissions({ get: false });
  const { colors } = useTheme();
  const confirmField = useRef<ComponentRef<typeof GlassInput>>(null);
  const longEnough = exporting && password.normalize("NFKC").length >= 16;
  const matches = longEnough && password === confirmation;
  const encrypted = !exporting && backupKind(input) === "encrypted";
  const canCheck = !!input.trim() && (!encrypted || !!password);
  const focus = useRef(0);
  const working = useRef(false);
  useFocusEffect(
    useCallback(() => {
      focus.current++;
      const release = protectSecrets(
        () => setProtectedWindow(true),
        () => setStatus(t("security:screenProtectionFailed")),
      );
      const clear = () => {
        setInput("");
        setPassword("");
        setRawKey("");
        setConfirmation("");
        setCandidate(null);
        if (importToken.current)
          void marmotAccounts
            .discardImport(importToken.current)
            .catch(() => undefined);
        importToken.current = undefined;
        setScan(false);
      };
      const state = AppState.addEventListener("change", (next) => {
        if (next !== "active") clear();
      });
      return () => {
        focus.current++;
        setProtectedWindow(false);
        clear();
        state.remove();
        release();
      };
    }, [t]),
  );

  async function perform(action: (live: () => boolean) => Promise<void>) {
    if (
      working.current ||
      !protectedWindow ||
      !isCurrent() ||
      !lock.getState().active ||
      lock.getState().locked
    )
      return;
    working.current = true;
    setBusy(true);
    setStatus("");
    const token = focus.current;
    const current = () => focus.current === token && isCurrent();
    const live = () =>
      current() &&
      AppState.currentState === "active" &&
      !lock.getState().locked;
    try {
      await action(live);
    } catch (error) {
      if (current())
        setStatus(
          t(
            marmotErrorCode(error) === "BackupCost"
              ? "security:backupCost"
              : "security:backupFailed",
          ),
        );
    } finally {
      working.current = false;
      setBusy(false);
    }
  }

  function share() {
    if (!matches) {
      setStatus(t("security:passwordsMismatch"));
      return;
    }
    void perform(async (live) => {
      const foreground = lock.foregroundGuard();
      const level = await Authentication.getEnrolledLevelAsync();
      if (!live() || !foreground()) return;
      if (level !== Authentication.SecurityLevel.NONE) {
        const confirmed = await lock.confirmSensitive(async () => {
          const result = await Authentication.authenticateAsync({
            promptMessage: t("security:exportIdentityKey"),
            biometricsSecurityLevel: "strong",
            cancelLabel: t("common:cancel"),
          });
          return result.success;
        });
        if (!confirmed) return;
      }
      const authorized = lock.foregroundGuard();
      await paint();
      if (!live() || !authorized()) return;
      const backup = await marmotAccounts.export(identity.publicKey, password);
      if (!live() || !authorized()) return;
      setPassword("");
      setConfirmation("");
      const file = new File(Paths.cache, `boop-${randomUUID()}.ncryptsec.txt`);
      try {
        file.create();
        file.write(backup);
        await shareAsync(file.uri, {
          mimeType: "text/plain",
          UTI: "public.plain-text",
          dialogTitle: t("security:shareBackup"),
        });
      } finally {
        if (file.exists) file.delete();
      }
    });
  }

  function reveal() {
    void perform(async (live) => {
      const confirmed = await lock.confirmSensitive(async () => {
        const result = await Authentication.authenticateAsync({
          promptMessage: t("security:showPrivateKey"),
          biometricsSecurityLevel: "strong",
          cancelLabel: t("common:cancel"),
        });
        return result.success;
      });
      if (!confirmed || !live()) return;
      const authorized = lock.foregroundGuard();
      const key = await marmotAccounts.export(identity.publicKey, null);
      if (live() && authorized()) setRawKey(key);
    });
  }

  function chooseFile() {
    void perform(async (live) => {
      setPassword("");
      setScan(false);
      const picked = await getDocumentAsync({
        type: "*/*",
        copyToCacheDirectory: false,
      });
      if (picked.canceled || !live()) return;
      const asset = picked.assets[0];
      if (!asset) return;
      if ((asset.size ?? 0) > 512) throw new Error("invalid-backup");
      const foreground = lock.foregroundGuard();
      const reading = () => live() && foreground();
      const value = await readIdentityBackup(new File(asset.uri), reading);
      if (value !== undefined && reading()) setInput(value);
    });
  }

  function check() {
    if (!canCheck) return;
    void perform(async (live) => {
      const foreground = lock.foregroundGuard();
      await paint();
      if (!live() || !foreground()) return;
      const token = randomUUID();
      importToken.current = token;
      setInput("");
      setPassword("");
      const publicKey = await marmotAccounts.prepareImport(
        token,
        input,
        password,
      );
      if (
        !live() ||
        !foreground() ||
        importToken.current !== token ||
        publicKey === identity.publicKey
      ) {
        void marmotAccounts.discardImport(token).catch(() => undefined);
        if (live() && publicKey === identity.publicKey)
          setStatus(t("security:sameIdentity"));
      } else setCandidate({ token, publicKey });
    });
  }

  function replace() {
    if (!candidate) return;
    void dialog.show({
      title: t("security:replaceIdentity"),
      message: t("security:replacementWarning"),
      tone: "danger",
      dismissible: false,
      actions: [
        { label: t("common:cancel"), tone: "cancel" },
        {
          label: t("security:replaceIdentity"),
          tone: "danger",
          onSelect: () => {
            void perform(async (live) => {
              if (!live()) return;
              const replaced = await replaceIdentity(candidate.token, live);
              setCandidate(null);
              if (!replaced) return;
              setStatus(t("security:restartForIdentity"));
              await reloadAppAsync("Activate Marmot account");
            });
          },
        },
      ],
    });
  }

  return (
    <Screen
      keyboardAware
      compact
      navigationHeader={
        <ScreenHeader
          title={t(
            exporting
              ? "security:exportIdentityKey"
              : "security:importIdentityKey",
          )}
        />
      }
    >
      <IdentityCard
        label={t("security:currentIdentity")}
        publicKey={identity.publicKey}
      />
      {candidate && protectedWindow && (
        <IdentityCard
          label={t("security:importedIdentity")}
          publicKey={candidate.publicKey}
        />
      )}
      <SettingsDescription>
        {t(candidate ? "security:replacementWarning" : "security:backupScope")}
      </SettingsDescription>
      {protectedWindow &&
        (exporting ? (
          <>
            <GlassInput
              compact
              {...secretInput}
              value={password}
              onChangeText={(text) => {
                setPassword(text);
                setStatus("");
              }}
              label={t("security:backupPassword")}
              hint={t("security:passwordHint")}
              leading={<Icon name="timedLock" size={20} />}
              endAction={
                longEnough ? (
                  <View style={styles.checked}>
                    <Icon name="checkCircle" color={colors.positive} />
                  </View>
                ) : undefined
              }
              editable={!busy}
              returnKeyType="next"
              submitBehavior="submit"
              onSubmitEditing={() => confirmField.current?.focus()}
            />
            <GlassInput
              ref={confirmField}
              compact
              {...secretInput}
              value={confirmation}
              onChangeText={(text) => {
                setConfirmation(text);
                setStatus("");
              }}
              label={t("security:confirmPassword")}
              invalid={
                !!confirmation &&
                confirmation.length >= password.length &&
                confirmation !== password
              }
              leading={<Icon name="timedLock" size={20} />}
              endAction={
                matches ? (
                  <View style={styles.checked}>
                    <Icon name="checkCircle" color={colors.positive} />
                  </View>
                ) : undefined
              }
              editable={!busy}
              returnKeyType="done"
              onSubmitEditing={() => {
                if (matches) share();
              }}
            />
            <View style={styles.requirement} accessibilityLiveRegion="polite">
              <Icon
                name={matches ? "checkCircle" : "info"}
                size={17}
                color={matches ? colors.positive : colors.muted}
              />
              <Ink muted kind="caption" style={styles.help}>
                {t(
                  matches
                    ? "security:passwordsMatch"
                    : "security:passwordsMismatch",
                )}
              </Ink>
            </View>
            <Action
              style={styles.action}
              variant="prominent"
              disabled={busy || !matches}
              onPress={share}
            >
              <Icon name="share" color={colors.outgoingInk} size={20} />
              {t("security:shareBackup")}
            </Action>
            {rawKey && (
              <Card style={styles.secret}>
                <Ink selectable style={styles.key}>
                  {rawKey}
                </Ink>
              </Card>
            )}
            <ListGroup>
              <ListRow
                icon="key"
                title={t(
                  rawKey
                    ? "security:hidePrivateKey"
                    : "security:showPrivateKey",
                )}
                onPress={rawKey ? () => setRawKey("") : reveal}
                disabled={!rawKey && busy}
                trailing={
                  <Icon name={rawKey ? "collapse" : "fingerprint"} size={21} />
                }
              />
            </ListGroup>
          </>
        ) : candidate ? (
          <>
            <Action
              style={styles.action}
              variant="prominent"
              disabled={busy}
              onPress={replace}
            >
              {t("security:replaceIdentity")}
            </Action>
            <Action
              style={styles.action}
              variant="soft"
              disabled={busy}
              onPress={() => {
                void marmotAccounts
                  .discardImport(candidate.token)
                  .catch(() => undefined);
                importToken.current = undefined;
                setCandidate(null);
              }}
            >
              {t("common:cancel")}
            </Action>
          </>
        ) : scan && permission?.granted ? (
          <>
            <QrViewfinder
              onScan={(data) => {
                if (working.current || !data.trim() || data.length > 512) {
                  setStatus(t("security:backupFailed"));
                  return false;
                }
                setScan(false);
                setPassword("");
                setStatus("");
                setInput(data);
                return true;
              }}
            />
            <Action
              variant="soft"
              style={styles.action}
              onPress={() => {
                setStatus("");
                setScan(false);
              }}
            >
              {t("common:cancel")}
            </Action>
          </>
        ) : (
          <>
            <GlassInput
              compact
              {...secretInput}
              value={input}
              onChangeText={(value) => {
                setStatus("");
                setPassword("");
                setInput(value);
              }}
              leading={<Icon name="key" size={20} />}
              label={t("security:backupInput")}
              editable={!busy}
            />
            {encrypted && (
              <GlassInput
                compact
                {...secretInput}
                value={password}
                onChangeText={setPassword}
                leading={<Icon name="timedLock" size={20} />}
                label={t("security:backupPassword")}
                editable={!busy}
                returnKeyType="done"
                onSubmitEditing={check}
              />
            )}
            <Action
              style={styles.action}
              variant="prominent"
              disabled={busy || !canCheck}
              onPress={check}
            >
              <Icon name="verified" color={colors.outgoingInk} size={20} />
              {t("security:checkIdentity")}
            </Action>
            <ListGroup>
              <ListRow
                disabled={busy}
                icon="file"
                title={t("security:backupFile")}
                onPress={chooseFile}
              />
              <ListRow
                disabled={busy}
                icon="faceId"
                title={t("contacts:scanQr")}
                onPress={() => {
                  Keyboard.dismiss();
                  void perform(async (live) => {
                    const result = await requestPermission();
                    if (!live()) return;
                    setScan(result.granted);
                    if (!result.granted) setStatus(t("security:backupCamera"));
                  });
                }}
              />
              {permission && !permission.canAskAgain && !permission.granted && (
                <ListRow
                  icon="settings"
                  title={t("common:openDeviceSettings")}
                  onPress={() => {
                    void Linking.openSettings().catch(() =>
                      setStatus(t("contacts:requestCameraError")),
                    );
                  }}
                />
              )}
            </ListGroup>
          </>
        ))}
      {busy && <ActivityIndicator color={colors.accent} />}
      {status ? (
        <Ink
          kind="description"
          style={styles.status}
          accessibilityLiveRegion="polite"
        >
          {status}
        </Ink>
      ) : null}
    </Screen>
  );
}

const styles = StyleSheet.create(({ colors, space }) => ({
  identity: {
    padding: space.lg,
    flexDirection: "row",
    alignItems: "center",
    gap: space.md,
  },
  address: { flex: 1, gap: space.xs },
  key: { writingDirection: "ltr", textAlign: "left" },
  action: { alignSelf: "stretch" },
  checked: { paddingHorizontal: space.sm },
  requirement: {
    flexDirection: "row",
    alignItems: "center",
    gap: space.sm,
    paddingHorizontal: space.sm,
  },
  help: { flex: 1 },
  secret: {
    padding: space.lg,
    borderColor: colors.danger,
    borderWidth: StyleSheet.hairlineWidth,
  },
  status: { textAlign: "center", paddingHorizontal: space.sm },
}));
