import { getStringAsync } from "expo-clipboard";
import { router } from "expo-router";
import { useEffect, useMemo, useRef, useState, type ComponentRef } from "react";
import { useTranslation } from "react-i18next";
import {
  FlatList,
  Keyboard,
  Pressable,
  ScrollView,
  View,
  useWindowDimensions,
} from "react-native";
import Animated, { FadeIn, ZoomIn } from "react-native-reanimated";
import { StyleSheet } from "react-native-unistyles";
import { useCallAddress } from "@/components/calls/use-call-address";
import {
  GlassInput,
  type GlassInputProps,
} from "@/components/glassyui/glass-input";
import { useGlassTray } from "@/components/glassyui/glass-tray";
import { Icon, Ink, tapFeedback, type IconName } from "@/components/ui/kit";
import { LoadingStatus } from "@/components/ui/loading-status";
import { AuraLift } from "@/components/ui/organisms/aura-lift";
import { SaveButton } from "@/components/ui/save-button";
import { parsePublicKey, toNpub } from "@/core/identity/keys";
import { useAvatar } from "@/core/avatars/use-avatar";
import { useRecipientSearch } from "./use-recipient-search";
import { contactByKey, saveContact } from "@/db/queries";
import { namespaces } from "@/i18n";
import { useLocal } from "@/services/local-context";
import { useTheme } from "@/theme";
import { PersonAvatar } from "./person-avatar";
import { usePublicProfile } from "./use-person";

type Mode = "call" | "chat";
const enter = FadeIn.duration(140);
const appear = ZoomIn.duration(160);

function AddressField({
  value,
  onChangeText,
  onError,
  ...props
}: GlassInputProps & {
  value: string;
  onChangeText: (text: string) => void;
  onError: (error: string) => void;
}) {
  const { t } = useTranslation(namespaces);
  const { reduceMotion } = useTheme();
  const version = useRef(0);
  const field = useRef<ComponentRef<typeof GlassInput>>(null);
  useEffect(
    () => () => {
      version.current++;
    },
    [],
  );

  function update(text: string) {
    version.current++;
    onChangeText(text);
  }

  async function paste() {
    const request = ++version.current;
    try {
      const text = (await getStringAsync()).trim();
      if (version.current !== request) return;
      if (!text) return onError(t("calls:clipboardEmpty"));
      if (text.length > 1050 || /^(?:nostr:)?(?:nsec1|ncryptsec1)/i.test(text))
        return onError(t("contacts:invalidAddress"));
      update(text);
    } catch {
      if (version.current === request) onError(t("calls:clipboardUnavailable"));
    }
  }

  return (
    <GlassInput
      ref={field}
      autoCapitalize="none"
      autoCorrect={false}
      spellCheck={false}
      autoComplete="off"
      maxLength={1050}
      value={value}
      onChangeText={update}
      endAction={
        <Pressable
          accessibilityLabel={t(
            value ? "common:clearField" : "common:pasteAddress",
          )}
          accessibilityRole="button"
          disabled={props.editable === false}
          onPress={() => {
            tapFeedback();
            if (value) {
              update("");
              field.current?.focus();
            } else void paste();
          }}
          style={({ pressed }) => [
            styles.inputAction,
            pressed && styles.pressed,
          ]}
        >
          <Animated.View
            key={value ? "clear" : "paste"}
            entering={reduceMotion ? undefined : enter}
          >
            <Icon name={value ? "close" : "paste"} size={20} />
          </Animated.View>
        </Pressable>
      }
      {...props}
    />
  );
}

function Shortcut({
  label,
  icon,
  onPress,
  tone,
}: {
  label: string;
  icon: IconName;
  onPress: () => void;
  tone: "blue" | "purple" | "green";
}) {
  const variant = styles.useVariants({ tone });
  return (
    <Pressable
      accessibilityRole="button"
      onPress={() => {
        tapFeedback();
        Keyboard.dismiss();
        onPress();
      }}
      style={({ pressed }) => [styles.shortcut, pressed && styles.pressed]}
    >
      <View style={variant.symbol}>
        <Icon
          name={icon}
          size={24}
          color={variant.tint.color}
          weight="duotone"
        />
      </View>
      <Ink kind="caption" style={styles.shortcutLabel}>
        {label}
      </Ink>
    </Pressable>
  );
}

export function RecipientRow({
  publicKey,
  nickname,
  mode,
  onPick,
  search,
}: {
  publicKey: string;
  nickname?: string;
  mode: Mode | "share";
  onPick: (key: string) => void;
  search: boolean;
}) {
  const { t } = useTranslation(namespaces);
  const photo = useAvatar(publicKey, false);
  const profile = usePublicProfile(publicKey, search);
  const name = nickname || profile?.name;
  const address = toNpub(publicKey);
  const short = address.slice(0, 12) + "…" + address.slice(-7);
  const action = t(
    mode === "share"
      ? "messages:shareContact"
      : mode === "chat"
        ? "messages:startChat"
        : "calls:call",
  );
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={[action, name, short].filter(Boolean).join(", ")}
      onPress={() => {
        tapFeedback();
        onPick(publicKey);
      }}
      style={({ pressed }) => [styles.recipient, pressed && styles.pressed]}
    >
      <PersonAvatar
        publicKey={publicKey}
        name={name || short}
        hasName={!!name}
        photo={photo}
        size="dock"
      />
      <View style={styles.recipientCopy}>
        <Ink kind="rowTitle" numberOfLines={1}>
          {name || action}
        </Ink>
        <Ink kind="caption" muted style={styles.address}>
          {short}
        </Ink>
      </View>
      <Icon
        name={mode === "share" ? "send" : mode === "chat" ? "chat" : "phone"}
        weight="duotone"
      />
    </Pressable>
  );
}

export function RecipientPicker({
  mode,
  active,
  close,
}: {
  mode: Mode;
  active: boolean;
  close: () => void;
}) {
  const { t } = useTranslation(namespaces);
  const { push, screen } = useGlassTray();
  const { height } = useWindowDimensions();
  const { identity, privacy, lock, features } = useLocal();
  const [address, setAddress] = useState("");
  const [error, setError] = useState("");
  const chat = mode === "chat";
  const visible = active && screen === (chat ? "newConversation" : "newCall");
  const { current, exact, term, results, byKey, unavailable } =
    useRecipientSearch(address, visible && chat);
  const call = useCallAddress();
  const picked = useRef(false);

  function choose(key: string) {
    if (!visible || picked.current) return;
    const state = lock.getState();
    if (
      !state.active ||
      state.locked ||
      !features.getSnapshot().enabled[chat ? "chats" : "calls"] ||
      key === identity.publicKey ||
      privacy.isBlocked(key)
    ) {
      setError(t("contacts:unavailable"));
      return;
    }
    if (chat) router.push({ pathname: "/chat/[key]", params: { key } });
    else {
      const failure = call(key);
      if (failure) return setError(t(failure));
    }
    picked.current = true;
    close();
  }

  const problem =
    error ||
    (exact === identity.publicKey
      ? t("contacts:ownAddress")
      : unavailable
        ? t("contacts:unavailable")
        : "");
  const search = chat ? t("contacts:searchPeople") : t("calls:findParticipant");

  return (
    <View style={styles.picker}>
      <View style={styles.inset}>
        <AddressField
          leading={<Icon name="search" size={19} />}
          accessibilityLabel={search}
          placeholder={search}
          value={address}
          onChangeText={(next) => {
            setAddress(next);
            setError("");
          }}
          onError={setError}
          invalid={!!problem}
          hint={problem || undefined}
          returnKeyType={chat && exact ? "go" : "search"}
          onSubmitEditing={() => {
            if (chat && exact) choose(exact);
            else if (
              !results.length &&
              current?.state !== "loading" &&
              !problem
            )
              setError(t("contacts:invalidAddress"));
          }}
        />
      </View>
      <FlatList
        keyboardShouldPersistTaps="handled"
        keyboardDismissMode="on-drag"
        initialNumToRender={6}
        windowSize={3}
        style={[styles.results, { maxHeight: height * 0.48 }]}
        data={results}
        keyExtractor={(key) => key}
        renderItem={({ item }) => (
          <RecipientRow
            publicKey={item}
            mode={mode}
            nickname={byKey.get(item)?.name}
            onPick={choose}
            search={visible && chat && !byKey.has(item) && !exact}
          />
        )}
        ListHeaderComponent={
          !term ? (
            <>
              <View style={styles.shortcuts}>
                {chat && (
                  <Shortcut
                    icon="people"
                    label={t("messages:marmot.newGroup")}
                    tone="blue"
                    onPress={() => {
                      close();
                      router.push({
                        pathname: "/chat/[key]",
                        params: { key: "new-group" },
                      });
                    }}
                  />
                )}
                <Shortcut
                  icon="faceId"
                  label={t("contacts:scanCode")}
                  tone="green"
                  onPress={() => {
                    Keyboard.dismiss();
                    push(chat ? "scan" : "scanCall");
                  }}
                />
                <Shortcut
                  icon="qr"
                  label={t("contacts:myCode")}
                  tone="purple"
                  onPress={() => {
                    Keyboard.dismiss();
                    push("qr");
                  }}
                />
              </View>
              {results.length > 0 && (
                <Ink
                  kind="section"
                  accessibilityRole="header"
                  style={styles.contactsTitle}
                >
                  {t("navigation:contacts")}
                </Ink>
              )}
            </>
          ) : undefined
        }
        ListEmptyComponent={
          term && !problem ? (
            <View style={styles.notice}>
              {current?.state === "loading" ? (
                <LoadingStatus label={t("contacts:searching")} />
              ) : (
                <Ink
                  accessibilityLiveRegion="polite"
                  kind="description"
                  muted
                  style={styles.center}
                >
                  {t(
                    current?.state === "unavailable"
                      ? "contacts:lookupFailed"
                      : "contacts:searchHint",
                  )}
                </Ink>
              )}
            </View>
          ) : undefined
        }
      />
    </View>
  );
}

export function ContactEditor({ close }: { close: () => void }) {
  const { t } = useTranslation(namespaces);
  const { db, identity, privacy, lock, contacts } = useLocal();
  const { reduceMotion } = useTheme();
  const [name, setName] = useState("");
  const [address, setAddress] = useState("");
  const [error, setError] = useState("");
  const [saved, setSaved] = useState(false);
  const nickname = useRef<ComponentRef<typeof GlassInput>>(null);
  const key = useMemo(() => parsePublicKey(address), [address]);
  const displayName = name.trim();
  const problem =
    error || (key === identity.publicKey ? t("contacts:ownAddress") : "");

  function save() {
    if (!displayName || !key || key === identity.publicKey) {
      setError(t("contacts:invalidAddress"));
      return false;
    }
    const state = lock.getState();
    if (state.locked || !state.active || privacy.isBlocked(key)) {
      setError(t("contacts:unavailable"));
      return false;
    }
    try {
      const added = db.transaction((tx) => {
        if (contactByKey(tx, key).get()) return false;
        saveContact(tx, key, displayName);
        return true;
      });
      if (!added) {
        setError(t("contacts:duplicate"));
        return false;
      }
      contacts.refresh();
      setSaved(true);
      setError("");
      Keyboard.dismiss();
      return true;
    } catch {
      setError(t("contacts:saveError"));
      return false;
    }
  }

  return (
    <ScrollView
      keyboardShouldPersistTaps="handled"
      keyboardDismissMode="on-drag"
      contentContainerStyle={styles.editor}
    >
      <View style={styles.preview}>
        <Animated.View
          key={key ?? "empty"}
          entering={reduceMotion ? undefined : appear}
        >
          {key ? (
            <PersonAvatar
              publicKey={key}
              name={displayName}
              hasName={!!displayName}
              size="lg"
            />
          ) : (
            <View style={styles.placeholder}>
              <Icon name="addPerson" size={28} weight="duotone" />
            </View>
          )}
        </Animated.View>
        <View style={styles.recipientCopy}>
          <Ink numberOfLines={1} kind="heading">
            {displayName || t("contacts:name")}
          </Ink>
          <Ink kind="caption" muted>
            {t("messenger:nicknameHelp")}
          </Ink>
        </View>
      </View>
      <AddressField
        label={t("common:address")}
        placeholder={t("common:pasteAddress")}
        value={address}
        editable={!saved}
        onChangeText={(value) => {
          setAddress(value);
          setError("");
        }}
        onError={setError}
        hint={problem || undefined}
        invalid={!!problem}
        returnKeyType="next"
        submitBehavior="submit"
        onSubmitEditing={() => nickname.current?.focus()}
        onBlur={() => {
          if (address.trim() && !key) setError(t("contacts:invalidAddress"));
        }}
        style={styles.address}
      />
      <GlassInput
        ref={nickname}
        label={t("contacts:nickname")}
        value={name}
        editable={!saved}
        maxLength={128}
        onChangeText={setName}
        autoCapitalize="words"
        returnKeyType="done"
      />
      <SaveButton
        label={t("contacts:save")}
        savedDecoration={<AuraLift />}
        disabled={saved || !displayName || !key || key === identity.publicKey}
        onSave={save}
        onSaved={close}
      />
    </ScrollView>
  );
}

const styles = StyleSheet.create(({ colors, glass, space, radius }) => ({
  picker: { flexShrink: 1, paddingTop: space.sm, gap: space.xs },
  inset: { paddingHorizontal: space.lg },
  inputAction: {
    width: 44,
    height: 44,
    alignItems: "center",
    justifyContent: "center",
    borderRadius: radius.round,
  },
  results: { flexGrow: 0 },
  shortcuts: {
    flexDirection: "row",
    alignItems: "flex-start",
    justifyContent: "space-evenly",
    gap: space.sm,
    padding: space.md,
  },
  shortcut: {
    flex: 1,
    gap: space.sm,
    alignItems: "center",
    paddingVertical: space.sm,
    borderRadius: radius.control,
  },
  shortcutLabel: { textAlign: "center", fontWeight: "500" },
  symbol: {
    width: 48,
    height: 48,
    alignItems: "center",
    justifyContent: "center",
    borderRadius: radius.control,
    variants: {
      tone: {
        blue: { backgroundColor: colors.selected },
        purple: { backgroundColor: glass.tones.purple + "1C" },
        green: { backgroundColor: colors.positive + "1C" },
      },
    },
  },
  tint: {
    variants: {
      tone: {
        blue: { color: colors.accent },
        purple: { color: glass.tones.purple },
        green: { color: colors.positive },
      },
    },
  },
  pressed: { backgroundColor: colors.pressed },
  recipient: {
    flexDirection: "row",
    gap: space.md,
    paddingHorizontal: space.lg,
    paddingVertical: space.sm,
    alignItems: "center",
  },
  recipientCopy: { flex: 1, gap: space.xs },
  contactsTitle: { paddingHorizontal: space.lg, paddingBottom: space.sm },
  address: { writingDirection: "ltr", textAlign: "left" },
  center: { textAlign: "center" },
  notice: { padding: space.lg, minHeight: 78, justifyContent: "center" },
  editor: { padding: space.lg, gap: space.lg },
  preview: { flexDirection: "row", alignItems: "center", gap: space.md },
  placeholder: {
    width: 56,
    height: 56,
    borderRadius: radius.round,
    backgroundColor: colors.selected,
    alignItems: "center",
    justifyContent: "center",
  },
}));
