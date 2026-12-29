import { randomUUID } from "expo-crypto";
import { getDocumentAsync } from "expo-document-picker";
import { File } from "expo-file-system";
import { protectSecrets } from "@/core/security/native-auth";
import {
  type ComponentRef,
  useEffect,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { useTranslation } from "react-i18next";
import {
  AppState,
  BackHandler,
  Keyboard,
  Platform,
  Pressable,
  ScrollView,
  Text,
  type TextInput,
  View,
} from "react-native";
import {
  KeyboardAwareScrollView,
  KeyboardStickyView,
} from "react-native-keyboard-controller";
import { StyleSheet } from "react-native-unistyles";
import Animated, {
  cancelAnimation,
  FadeIn,
  interpolate,
  useAnimatedScrollHandler,
  useAnimatedStyle,
  useSharedValue,
  withTiming,
} from "react-native-reanimated";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { scheduleOnRN } from "react-native-worklets";
import { openingMotion, openingPalette } from "@/components/opening/brand";
import { OpeningButton, OpeningField } from "@/components/opening/controls";
import { useOpeningForeground } from "@/components/opening/curtain";
import { OpeningScene } from "@/components/opening/scene";
import { AccountSetup } from "@/components/account-setup";
import { LockScreen } from "@/components/settings/lock-screen";
import { Icon } from "@/components/ui/kit";
import { createOrImportIdentity } from "@/core/identity";
import { backupKind, readIdentityBackup } from "@/core/identity/backup";
import { toNpub } from "@/core/identity/keys";
import { marmotAccounts } from "@/core/marmot/native";
import { preference, setPreference } from "@/db/queries";
import { directionFor, namespaces, resolveLanguage } from "@/i18n";
import { finishOnboarding, type initializeLocal } from "@/services/local";
import { useTheme } from "@/theme";

type Welcome = Extract<
  Awaited<ReturnType<typeof initializeLocal>>,
  { status: "welcome" }
>;
type Mode = "welcome" | "create" | "signIn";
const introKey = "opening.introSeen";
const secureInput = {
  secureTextEntry: true,
  autoCapitalize: "none",
  autoCorrect: false,
  spellCheck: false,
  autoComplete: "off",
  importantForAutofill: "no",
} as const;

export function Onboarding(props: {
  data: Welcome;
  initializing: boolean;
  onComplete: () => void;
}) {
  const { lock } = props.data;
  const [reenter, setReenter] = useState(false);
  const state = useSyncExternalStore(lock.subscribe, lock.getState);
  useEffect(() => {
    const update = (next: typeof AppState.currentState) =>
      lock.setActive(next === "active");
    update(AppState.currentState);
    const listener = AppState.addEventListener("change", update);
    return () => listener.remove();
  }, [lock]);
  if (!state.hasOpened || (state.enabled && (!state.active || state.locked)))
    return <LockScreen lock={lock} state={state} />;
  if (props.data.account && !reenter && !props.initializing) {
    return (
      <AccountSetup
        account={props.data.account}
        initial={props.data.setup}
        previousAccount={props.data.previousAccount}
        db={props.data.db}
        lock={lock}
        complete={async () => {
          finishOnboarding(props.data.db);
          props.onComplete();
        }}
        reenter={() => setReenter(true)}
      />
    );
  }
  return <WelcomeForm {...props} />;
}

function WelcomeForm({
  data,
  initializing,
  onComplete,
}: {
  data: Welcome;
  initializing: boolean;
  onComplete: () => void;
}) {
  const { t, i18n } = useTranslation(namespaces);
  const direction = directionFor(resolveLanguage(i18n.resolvedLanguage));
  const { theme, colors, reduceMotion } = useTheme();
  const palette = openingPalette[theme];
  const insets = useSafeAreaInsets();
  const sidePadding = 24 + Math.max(insets.left, insets.right);
  const active = useOpeningForeground();
  const [mode, setMode] = useState<Mode>(data.account ? "signIn" : "welcome");
  const [introduced, setIntroduced] = useState(false);
  const [first] = useState(
    () => !initializing && preference(data.db, introKey) !== "yes",
  );
  const [name, setName] = useState("");
  const [about, setAbout] = useState("");
  const [input, setInput] = useState("");
  const [password, setPassword] = useState("");
  const [candidate, setCandidate] = useState<{
    token: string;
    publicKey: string;
  }>();
  const [selectedRelaysOnly, setSelectedRelaysOnly] = useState(false);
  const importToken = useRef<string>(undefined);
  const [notice, setNotice] = useState<
    "saveFailed" | "invalidKey" | "invalidFile" | "protection"
  >();
  const [busy, setBusy] = useState(false);
  const [picking, setPicking] = useState(false);
  const [checking, setChecking] = useState(false);
  const [protectedWindow, setProtectedWindow] = useState(false);
  const [height, setHeight] = useState(0);
  const [actionsHeight, setActionsHeight] = useState(0);
  const aboutField = useRef<ComponentRef<typeof TextInput>>(null);
  const passwordField = useRef<ComponentRef<typeof TextInput>>(null);
  const [hero, setHero] = useState({ center: 0, size: 0.86 });
  const [formTop, setFormTop] = useState(0);
  const working = useRef(false);
  const pickerGeneration = useRef(0);
  const intro = useSharedValue(0);
  const form = useSharedValue(0);
  const formScroll = useSharedValue(0);
  const scrollForm = useAnimatedScrollHandler(({ contentOffset }) => {
    formScroll.set(contentOffset.y);
  });
  const restore = useSharedValue(0);
  const establishing = useSharedValue(initializing ? 1 : 0);
  const hold = busy || initializing;
  const isForm = mode !== "welcome";
  const measured = height > 0 && hero.center > 0;

  useEffect(() => {
    if (!active || !measured || introduced || initializing) return;
    const duration = reduceMotion
      ? openingMotion.reduced
      : first
        ? openingMotion.intro
        : 720;
    intro.set(
      withTiming(
        1,
        {
          duration: Math.max(90, duration * (1 - intro.get())),
          easing: first ? openingMotion.cinema : openingMotion.glide,
        },
        (finished) => {
          if (finished) scheduleOnRN(setIntroduced, true);
        },
      ),
    );
    return () => cancelAnimation(intro);
  }, [active, first, introduced, initializing, intro, measured, reduceMotion]);

  useEffect(() => {
    if (!introduced || !first || initializing) return;
    try {
      setPreference(data.db, introKey, "yes");
    } catch {
      // Intro completion must never block identity setup.
    }
  }, [data.db, first, initializing, introduced]);

  const reviewing = candidate !== undefined;
  useEffect(() => {
    const settings = {
      duration: reduceMotion ? 0 : openingMotion.settle,
      easing: openingMotion.glide,
    };
    form.set(withTiming(isForm ? 1 : 0, settings));
    restore.set(
      withTiming(mode !== "signIn" ? 0 : reviewing ? 0.56 : 1, settings),
    );
    establishing.set(withTiming(hold ? 1 : 0, settings));
  }, [
    establishing,
    form,
    hold,
    isForm,
    mode,
    reduceMotion,
    restore,
    reviewing,
  ]);

  useEffect(() => {
    if (mode !== "signIn") return;
    const release = protectSecrets(
      () => setProtectedWindow(true),
      () => setNotice("protection"),
    );
    const state = AppState.addEventListener("change", (next) => {
      if (next !== "active") {
        setInput("");
        setPassword("");
        setCandidate(undefined);
        if (importToken.current)
          void marmotAccounts
            .discardImport(importToken.current)
            .catch(() => undefined);
        importToken.current = undefined;
      }
    });
    return () => {
      release();
      pickerGeneration.current += 1;
      if (importToken.current)
        void marmotAccounts
          .discardImport(importToken.current)
          .catch(() => undefined);
      importToken.current = undefined;
      state.remove();
    };
  }, [mode]);

  function back() {
    if (hold || working.current) return;
    Keyboard.dismiss();
    setNotice(undefined);
    if (candidate) {
      void marmotAccounts.discardImport(candidate.token).catch(() => undefined);
      importToken.current = undefined;
      setCandidate(undefined);
      return;
    }
    pickerGeneration.current += 1;
    setInput("");
    setPassword("");
    setPicking(false);
    setProtectedWindow(false);
    formScroll.set(0);
    setMode("welcome");
  }

  useEffect(() => {
    if (!isForm) return;
    const handler = BackHandler.addEventListener("hardwareBackPress", () => {
      back();
      return true;
    });
    return () => handler.remove();
  });

  function canUseIdentity() {
    return AppState.currentState === "active" && !data.lock.getState().locked;
  }

  function advance() {
    finishOnboarding(data.db);
    setInput("");
    setPassword("");
    setCandidate(undefined);
    onComplete();
  }

  async function install(
    details: Parameters<typeof createOrImportIdentity>[1],
  ) {
    if (working.current || !canUseIdentity()) return;
    working.current = true;
    Keyboard.dismiss();
    setBusy(true);
    setNotice(undefined);
    try {
      await createOrImportIdentity(
        data.db,
        details,
        data.relays,
        selectedRelaysOnly,
      );
      advance();
    } catch {
      setNotice("saveFailed");
      setBusy(false);
    } finally {
      working.current = false;
    }
  }

  async function review() {
    if (
      !input.trim() ||
      !protectedWindow ||
      !canUseIdentity() ||
      working.current ||
      picking
    )
      return;
    working.current = true;
    setChecking(true);
    Keyboard.dismiss();
    const token = randomUUID();
    importToken.current = token;
    setInput("");
    setPassword("");
    setNotice(undefined);
    try {
      const publicKey = await marmotAccounts.prepareImport(
        token,
        input,
        password,
      );
      if (importToken.current === token && canUseIdentity()) {
        setCandidate({ token, publicKey });
      } else {
        await marmotAccounts.discardImport(token).catch(() => undefined);
      }
    } catch {
      if (importToken.current === token) {
        importToken.current = undefined;
        setNotice("invalidKey");
      }
    } finally {
      working.current = false;
      setChecking(false);
    }
  }

  async function chooseFile() {
    if (picking || working.current || !protectedWindow || !canUseIdentity())
      return;
    const generation = ++pickerGeneration.current;
    setPicking(true);
    setNotice(undefined);
    setPassword("");
    try {
      const selected = await getDocumentAsync({
        type: "*/*",
        copyToCacheDirectory: false,
      });
      if (selected.canceled || generation !== pickerGeneration.current) return;
      const asset = selected.assets[0];
      if (!asset || (asset.size ?? 0) > 512) throw new Error("Invalid backup");
      const foreground = data.lock.foregroundGuard();
      const live = () =>
        generation === pickerGeneration.current &&
        foreground() &&
        canUseIdentity();
      const value = await readIdentityBackup(new File(asset.uri), live);
      if (value === undefined || !live()) return;
      if (backupKind(value) !== "encrypted") throw new Error("Invalid backup");
      setInput(value);
    } catch {
      if (generation === pickerGeneration.current) setNotice("invalidFile");
    } finally {
      if (generation === pickerGeneration.current) setPicking(false);
    }
  }

  const welcomeCopy = useAnimatedStyle(() => ({
    opacity:
      interpolate(intro.get(), [0.67, 0.91], [0, 1], "clamp") *
      (1 - form.get()),
    transform: [
      {
        translateY: reduceMotion ? 0 : 20 * (1 - intro.get()) + 12 * form.get(),
      },
    ],
  }));
  const welcomeActions = useAnimatedStyle(() => ({
    opacity:
      interpolate(intro.get(), [0.74, 0.98], [0, 1], "clamp") *
      (1 - form.get()),
    transform: [
      {
        translateY: reduceMotion ? 0 : 40 * (1 - intro.get()) + 20 * form.get(),
      },
    ],
  }));
  const formEntry = useAnimatedStyle(() => ({
    opacity: form.get() * (1 - establishing.get()),
    transform: [{ translateY: reduceMotion ? 0 : 14 * (1 - form.get()) }],
  }));
  const waiting = useAnimatedStyle(() => ({
    opacity: interpolate(establishing.get(), [0.38, 1], [0, 1], "clamp"),
  }));

  const formTitle = t(
    candidate
      ? "messenger:reviewIdentity"
      : mode === "signIn"
        ? "messenger:signIn"
        : "messenger:create",
  );
  const progressLabel = t(
    initializing
      ? "common:opening"
      : mode === "create"
        ? "messenger:creating"
        : "messenger:importing",
  );
  const enter = reduceMotion
    ? undefined
    : FadeIn.duration(230).easing(openingMotion.glide);
  const showSecrets = protectedWindow && active && !hold;
  const encrypted = backupKind(input) === "encrypted";

  return (
    <View
      style={[styles.screen, { direction, backgroundColor: palette.base }]}
      onLayout={({ nativeEvent }) => setHeight(nativeEvent.layout.height)}
    >
      <OpeningScene
        intro={intro}
        form={form}
        restore={restore}
        busy={establishing}
        holding={hold && active}
        scroll={formScroll}
        height={height}
        heroCenter={hero.center}
        heroSize={hero.size}
        formCenter={formTop || insets.top + 96}
      />
      {!hold && (
        <View
          style={styles.welcomeLayer}
          pointerEvents={isForm ? "none" : "auto"}
          accessibilityElementsHidden={isForm}
          importantForAccessibility={isForm ? "no-hide-descendants" : "auto"}
        >
          <ScrollView
            bounces={false}
            scrollEnabled={!isForm}
            contentContainerStyle={[
              styles.welcome,
              {
                paddingHorizontal: sidePadding,
                paddingTop: insets.top + 12,
                paddingBottom: insets.bottom + 18,
              },
            ]}
          >
            <View
              style={styles.heroSpace}
              onLayout={({ nativeEvent: { layout } }) =>
                setHero({
                  center: layout.y + layout.height / 2,
                  size: Math.min(
                    1.1,
                    (layout.width + 22) / 360,
                    (layout.height + 37) / 320,
                  ),
                })
              }
            />
            <Animated.View
              accessible
              accessibilityRole="header"
              accessibilityLabel={`Boop. ${t("messenger:openingTagline")}`}
              accessibilityElementsHidden={!introduced}
              importantForAccessibility={
                introduced ? "yes" : "no-hide-descendants"
              }
              style={[styles.wordmark, welcomeCopy]}
            >
              <Text style={[styles.brandName, { color: palette.ink }]}>
                Boop
              </Text>
              <Text style={[styles.tagline, { color: colors.muted }]}>
                {t("messenger:openingTagline")}
              </Text>
            </Animated.View>
            <Animated.View
              pointerEvents={!isForm && introduced ? "auto" : "none"}
              accessibilityElementsHidden={!introduced}
              importantForAccessibility={
                introduced ? "auto" : "no-hide-descendants"
              }
              style={[styles.actions, styles.welcomeActions, welcomeActions]}
            >
              <OpeningButton
                primary
                disabled={isForm}
                label={t("messenger:create")}
                onPress={() => setMode("create")}
              />
              <OpeningButton
                disabled={isForm}
                label={t("messenger:signIn")}
                onPress={() => setMode("signIn")}
              />
            </Animated.View>
          </ScrollView>
        </View>
      )}
      {isForm ? (
        <Animated.View
          style={[styles.fill, formEntry]}
          pointerEvents={hold ? "none" : "auto"}
          accessibilityElementsHidden={hold}
          importantForAccessibility={hold ? "no-hide-descendants" : "auto"}
        >
          <KeyboardAwareScrollView
            style={styles.fill}
            bottomOffset={Math.max(18, actionsHeight - insets.bottom + 12)}
            onScroll={scrollForm}
            scrollEventThrottle={16}
            contentContainerStyle={[
              styles.formScroll,
              {
                paddingHorizontal: sidePadding,
                paddingTop: insets.top + 7,
              },
            ]}
            keyboardShouldPersistTaps="handled"
            keyboardDismissMode={
              Platform.OS === "ios" ? "interactive" : "on-drag"
            }
          >
            <View style={styles.formFrame}>
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={t("common:back")}
                onPress={back}
                style={({ pressed }) => [
                  styles.back,
                  {
                    backgroundColor: pressed ? colors.selected : colors.raised,
                    borderColor: colors.line,
                  },
                ]}
              >
                <Icon name="back" size={21} color={palette.ink} />
              </Pressable>
              <View style={styles.formLead} />
              <View
                style={styles.formArt}
                onLayout={({ nativeEvent: { layout } }) =>
                  setFormTop(insets.top + 7 + layout.y + layout.height / 2)
                }
              />
              {!hold && (
                <Animated.View
                  key={candidate ? "review" : mode}
                  entering={enter}
                  style={styles.formBody}
                >
                  <Text
                    accessibilityRole="header"
                    style={[styles.heading, { color: palette.ink }]}
                  >
                    {formTitle}
                  </Text>
                  <Text style={[styles.description, { color: colors.muted }]}>
                    {t(
                      candidate
                        ? "messenger:reviewAddressHint"
                        : mode === "create"
                          ? "messenger:publicIntro"
                          : "messenger:privateKeyHelp",
                    )}
                  </Text>
                  {mode === "create" ? (
                    <>
                      <OpeningField
                        label={t("messenger:publicName")}
                        autoCapitalize="words"
                        returnKeyType="next"
                        onSubmitEditing={() => aboutField.current?.focus()}
                        value={name}
                        maxLength={128}
                        onChangeText={setName}
                      />
                      <OpeningField
                        ref={aboutField}
                        label={t("messenger:optionalAbout")}
                        value={about}
                        maxLength={1000}
                        multiline
                        onChangeText={setAbout}
                      />
                    </>
                  ) : candidate && active ? (
                    <View
                      style={[
                        styles.addressPanel,
                        {
                          borderColor: colors.line,
                          backgroundColor: colors.raised,
                        },
                      ]}
                    >
                      <Icon name="key" size={22} color={colors.accent} />
                      <Text
                        selectable
                        style={[styles.address, { color: palette.ink }]}
                      >
                        {toNpub(candidate.publicKey)}
                      </Text>
                    </View>
                  ) : showSecrets ? (
                    <>
                      <OpeningField
                        label={t("messenger:privateKey")}
                        {...secureInput}
                        editable={!picking && !checking}
                        maxLength={512}
                        value={input}
                        returnKeyType={encrypted ? "next" : "done"}
                        onSubmitEditing={() => {
                          if (encrypted) passwordField.current?.focus();
                          else void review();
                        }}
                        onChangeText={(value) => {
                          setInput(value);
                          setPassword("");
                          setNotice(undefined);
                        }}
                      />
                      {encrypted && (
                        <Animated.View entering={enter}>
                          <OpeningField
                            ref={passwordField}
                            label={t("security:backupPassword")}
                            returnKeyType="done"
                            onSubmitEditing={() => void review()}
                            {...secureInput}
                            editable={!picking && !checking}
                            maxLength={512}
                            value={password}
                            onChangeText={setPassword}
                          />
                        </Animated.View>
                      )}
                    </>
                  ) : null}
                  {(mode === "create" || candidate) && (
                    <View>
                      <Pressable
                        accessibilityRole="checkbox"
                        disabled={hold}
                        accessibilityState={{ checked: selectedRelaysOnly }}
                        onPress={() => setSelectedRelaysOnly((value) => !value)}
                        style={styles.relayPrivacy}
                      >
                        <Icon
                          name={selectedRelaysOnly ? "checkCircle" : "lock"}
                          size={20}
                          color={
                            selectedRelaysOnly ? colors.accent : colors.muted
                          }
                        />
                        <Text
                          style={[
                            styles.description,
                            { color: colors.muted, flexShrink: 1 },
                          ]}
                        >
                          {t("messenger:setupSelectedRelaysOnly")}
                        </Text>
                      </Pressable>
                      {active && (
                        <SetupDestinations
                          key={String(selectedRelaysOnly)}
                          relays={data.relays}
                          token={candidate?.token ?? null}
                          selectedOnly={selectedRelaysOnly}
                        />
                      )}
                    </View>
                  )}
                  {notice && (
                    <Animated.Text
                      entering={enter}
                      accessibilityLiveRegion="polite"
                      style={[styles.notice, { color: colors.danger }]}
                    >
                      {t(
                        notice === "protection"
                          ? "security:screenProtectionFailed"
                          : `messenger:${notice}`,
                      )}
                    </Animated.Text>
                  )}
                </Animated.View>
              )}
              <View style={styles.spacer} />
            </View>
          </KeyboardAwareScrollView>
          {!hold && (
            <KeyboardStickyView
              offset={{ opened: insets.bottom }}
              onLayout={({ nativeEvent }) =>
                setActionsHeight(nativeEvent.layout.height)
              }
              style={{
                backgroundColor: palette.base,
                paddingTop: 10,
                paddingBottom: insets.bottom + 18,
                paddingHorizontal: sidePadding,
              }}
            >
              <View style={styles.actions}>
                {notice === "saveFailed" ? (
                  <OpeningButton
                    primary
                    label={t("common:retry")}
                    onPress={() => {
                      if (canUseIdentity()) advance();
                    }}
                  />
                ) : mode === "create" ? (
                  <OpeningButton
                    primary
                    label={t("messenger:create")}
                    disabled={!name.trim()}
                    onPress={() => void install({ name, about })}
                  />
                ) : candidate && active ? (
                  <OpeningButton
                    primary
                    label={t("messenger:confirmImport")}
                    icon="check"
                    onPress={() =>
                      void install({ importToken: candidate.token })
                    }
                  />
                ) : showSecrets ? (
                  <>
                    <OpeningButton
                      primary
                      label={t("messenger:reviewIdentity")}
                      disabled={checking || picking || !input.trim()}
                      onPress={() => void review()}
                    />
                    <OpeningButton
                      label={t("messenger:importFile")}
                      icon="download"
                      disabled={checking || picking}
                      onPress={() => void chooseFile()}
                    />
                  </>
                ) : null}
              </View>
            </KeyboardStickyView>
          )}
        </Animated.View>
      ) : null}
      {hold && (
        <Animated.View
          accessible
          accessibilityState={{ busy: true }}
          accessibilityLiveRegion="polite"
          style={[styles.waiting, { top: height / 2 + 52 }, waiting]}
        >
          <Text
            style={[styles.description, styles.center, { color: colors.muted }]}
          >
            {progressLabel}
          </Text>
        </Animated.View>
      )}
    </View>
  );
}

function SetupDestinations({
  relays,
  token,
  selectedOnly,
}: {
  relays: Welcome["relays"];
  token: string | null;
  selectedOnly: boolean;
}) {
  const { t } = useTranslation(namespaces);
  const { colors } = useTheme();
  const [destinations, setDestinations] = useState<Awaited<
    ReturnType<typeof marmotAccounts.setupDestinations>
  > | null>();
  useEffect(() => {
    let live = true;
    void marmotAccounts.setupDestinations(token, relays, selectedOnly).then(
      (rows) => {
        if (live) setDestinations(rows);
      },
      () => {
        if (live) setDestinations(null);
      },
    );
    return () => {
      live = false;
    };
  }, [relays, selectedOnly, token]);

  if (destinations === undefined) return null;
  const caption = [styles.relayCaption, { color: colors.muted }];
  if (!destinations?.length)
    return (
      <Text style={caption}>
        {t(
          destinations
            ? "messenger:setupNoDestinations"
            : "messenger:setupPreviewUnavailable",
        )}
      </Text>
    );
  return (
    <View style={styles.relayList} accessibilityLiveRegion="polite">
      <Text style={caption}>{t("messenger:setupDestinations")}</Text>
      {destinations.map(({ endpoint, declared, selected, publicIndexer }) => (
        <View key={endpoint} style={styles.relayRow}>
          <Text style={[styles.address, { color: colors.text, flexShrink: 1 }]}>
            {endpoint}
          </Text>
          <Text style={caption}>
            {t(
              declared
                ? "messenger:setupDeclared"
                : selected
                  ? "messenger:setupSelected"
                  : publicIndexer
                    ? "messenger:setupIndexer"
                    : "common:unavailable",
            )}
          </Text>
        </View>
      ))}
      {token !== null && (
        <Text style={caption}>{t("messenger:setupImportDestinations")}</Text>
      )}
    </View>
  );
}

const styles = StyleSheet.create({
  screen: { flex: 1, overflow: "hidden" },
  fill: { flex: 1 },
  welcomeLayer: StyleSheet.absoluteFill,
  welcome: { flexGrow: 1 },
  heroSpace: { flexGrow: 1, width: "100%", minHeight: 150 },
  wordmark: { alignItems: "center", paddingHorizontal: 12, paddingBottom: 20 },
  brandName: {
    fontSize: 79,
    letterSpacing: -5.3,
    lineHeight: 86,
    fontWeight: "800",
    textAlign: "center",
  },
  tagline: {
    fontSize: 17,
    lineHeight: 24,
    fontWeight: "500",
    textAlign: "center",
  },
  actions: { width: "100%", maxWidth: 440, alignSelf: "center", gap: 10 },
  welcomeActions: { marginTop: 10 },
  formScroll: { flexGrow: 1 },
  formFrame: { flexGrow: 1, maxWidth: 440, width: "100%", alignSelf: "center" },
  back: {
    width: 48,
    height: 48,
    borderRadius: 24,
    alignItems: "center",
    justifyContent: "center",
    borderWidth: 1,
    alignSelf: "flex-start",
  },
  formLead: { flexGrow: 0.7 },
  formArt: { height: 92 },
  formBody: { gap: 14 },
  heading: {
    fontSize: 37,
    lineHeight: 43,
    letterSpacing: -1.2,
    fontWeight: "800",
  },
  description: { fontSize: 16, lineHeight: 23 },
  spacer: { minHeight: 17, flexGrow: 1 },
  center: { textAlign: "center" },
  notice: { fontSize: 14, lineHeight: 20, fontWeight: "600" },
  addressPanel: {
    gap: 12,
    padding: 20,
    borderWidth: 1,
    borderRadius: 22,
    marginTop: 6,
  },
  address: {
    fontFamily: Platform.OS === "ios" ? "Menlo" : "monospace",
    fontSize: 15,
    lineHeight: 24,
    writingDirection: "ltr",
    textAlign: "left",
  },
  relayList: { gap: 4, marginTop: 4 },
  relayRow: {
    flexDirection: "row",
    flexWrap: "wrap",
    alignItems: "center",
    gap: 8,
  },
  relayCaption: { fontSize: 14, lineHeight: 20 },
  relayPrivacy: {
    flexDirection: "row",
    alignItems: "center",
    gap: 10,
    paddingVertical: 8,
  },
  waiting: { position: "absolute", start: 24, end: 24, alignItems: "center" },
});
