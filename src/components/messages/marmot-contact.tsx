import * as Clipboard from "expo-clipboard";
import { router } from "expo-router";
import { useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { Pressable, ScrollView, View } from "react-native";
import { StyleSheet } from "react-native-unistyles";
import { Avatar } from "@/components/avatars/avatar";
import { GlassInput } from "@/components/glassyui/glass-input";
import { DialogModal, useDialog } from "@/components/ui/dialog";
import { Action, Icon, Ink, Screen } from "@/components/ui/kit";
import { parsePublicKey, toNpub } from "@/core/identity/keys";
import {
  contactDisplayHandle,
  encodeContactMessage,
  type ContactPayload,
} from "@/core/messaging/special-messages/contact";
import { nip05Address } from "@/core/nostr/nip05";
import { nameOrAddress, useContact, useContacts } from "@/db/contacts";
import { contactByKey, saveContact } from "@/db/queries";
import { namespaces } from "@/i18n";
import { useLocal } from "@/services/local-context";
import { radius, space, useTheme } from "@/theme";
import { useMarmotError } from "./use-marmot-error";

export function MarmotContactComposer({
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
      <MarmotContactComposerContent
        cancel={cancel}
        canSend={canSend}
        onSend={onSend}
      />
    </DialogModal>
  );
}

function MarmotContactComposerContent({
  cancel,
  canSend,
  onSend,
}: {
  cancel: () => void;
  canSend: () => boolean;
  onSend: (body: string) => Promise<unknown>;
}) {
  const { t } = useTranslation(namespaces);
  const { colors } = useTheme();
  const contacts = useContacts();
  const error = useMarmotError();
  const dialog = useDialog();

  const [tab, setTab] = useState<"contacts" | "manual">(
    contacts.length ? "contacts" : "manual",
  );
  const [search, setSearch] = useState("");
  const [name, setName] = useState("");
  const [keyInput, setKeyInput] = useState("");
  const [nip05, setNip05] = useState("");
  const [phone, setPhone] = useState("");
  const [about, setAbout] = useState("");
  const [working, setWorking] = useState(false);

  const filteredContacts = useMemo(() => {
    const q = search.trim().toLowerCase();
    if (!q) return contacts;
    return contacts.filter(
      (c) =>
        (c.name?.toLowerCase().includes(q) ?? false) ||
        c.publicKey.toLowerCase().includes(q) ||
        toNpub(c.publicKey).toLowerCase().includes(q),
    );
  }, [contacts, search]);

  const parsedKey = keyInput.trim() ? parsePublicKey(keyInput) : null;
  const keyValid = !keyInput.trim() || Boolean(parsedKey);
  const nip05Valid = !nip05.trim() || Boolean(nip05Address(nip05));
  const hasAnyIdentifier = Boolean(
    keyInput.trim() || nip05.trim() || phone.trim(),
  );
  const manualValid =
    Boolean(name.trim()) && keyValid && nip05Valid && hasAnyIdentifier;

  async function sendPayload(payload: string) {
    if (working || !canSend()) return;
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

  function pickContact(publicKey: string, contactName: string | null) {
    const payload = encodeContactMessage({
      name: nameOrAddress(contactName, publicKey),
      keyInput: publicKey,
    });
    void sendPayload(payload);
  }

  function sendManual() {
    if (!manualValid) return;
    try {
      const payload = encodeContactMessage({
        name,
        keyInput,
        nip05,
        phone,
        about,
      });
      void sendPayload(payload);
    } catch (reason) {
      dialog.show({ title: error(reason), tone: "error" });
    }
  }

  return (
    <Screen>
      <ScrollView
        contentContainerStyle={styles.scrollContent}
        keyboardShouldPersistTaps="handled"
      >
        <Ink kind="title">{t("messages:marmot.shareContact")}</Ink>

        <View style={styles.tabRow}>
          <Action
            size="sm"
            variant={tab === "contacts" ? "prominent" : "soft"}
            style={styles.tabButton}
            onPress={() => setTab("contacts")}
          >
            {t("messages:marmot.contactFromBoop")}
          </Action>
          <Action
            size="sm"
            variant={tab === "manual" ? "prominent" : "soft"}
            style={styles.tabButton}
            onPress={() => setTab("manual")}
          >
            {t("messages:marmot.contactManual")}
          </Action>
        </View>

        {tab === "contacts" ? (
          <View style={styles.contactsColumn}>
            <GlassInput
              label={t("common:search")}
              value={search}
              onChangeText={setSearch}
              maxLength={120}
            />
            {filteredContacts.length ? (
              filteredContacts.map((item) => (
                <Pressable
                  key={item.publicKey}
                  disabled={working || !canSend()}
                  onPress={() => pickContact(item.publicKey, item.name)}
                  style={[
                    styles.contactPickerRow,
                    {
                      borderColor: colors.line,
                      backgroundColor: colors.recessed,
                    },
                  ]}
                >
                  <Avatar identity={item.publicKey} size={36} />
                  <View style={styles.contactPickerText}>
                    <Ink kind="label">
                      {nameOrAddress(item.name, item.publicKey)}
                    </Ink>
                    <Ink kind="caption" numberOfLines={1}>
                      {toNpub(item.publicKey)}
                    </Ink>
                  </View>
                  <Icon name="chevronRight" size={16} color={colors.muted} />
                </Pressable>
              ))
            ) : (
              <Ink kind="caption">{t("messages:marmot.contactEmpty")}</Ink>
            )}
          </View>
        ) : (
          <View style={styles.manualColumn}>
            <GlassInput
              label={t("messages:marmot.contactName")}
              value={name}
              onChangeText={setName}
              maxLength={120}
            />
            <GlassInput
              label={t("messages:marmot.contactKey")}
              value={keyInput}
              onChangeText={setKeyInput}
              maxLength={128}
            />
            {!keyValid && (
              <Ink kind="caption" style={{ color: colors.danger }}>
                {t("contacts:invalidAddress")}
              </Ink>
            )}
            <GlassInput
              label={t("messages:marmot.contactNip05")}
              value={nip05}
              onChangeText={setNip05}
              maxLength={256}
            />
            {!nip05Valid && (
              <Ink kind="caption" style={{ color: colors.danger }}>
                {t("messages:marmot.contactInvalidNip05")}
              </Ink>
            )}
            <GlassInput
              label={t("messages:marmot.contactPhone")}
              value={phone}
              onChangeText={setPhone}
              keyboardType="phone-pad"
              maxLength={40}
            />
            <GlassInput
              label={t("messages:marmot.contactAbout")}
              value={about}
              onChangeText={setAbout}
              multiline
              maxLength={300}
            />
            <Action
              onPress={sendManual}
              disabled={working || !manualValid || !canSend()}
            >
              {t("messages:marmot.sendContact")}
            </Action>
          </View>
        )}

        <Action variant="ghost" onPress={cancel} disabled={working}>
          {t("common:cancel")}
        </Action>
      </ScrollView>
    </Screen>
  );
}

export function MarmotContactCard({ contact }: { contact: ContactPayload }) {
  const { t } = useTranslation(namespaces);
  const { colors } = useTheme();
  const { db, identity, privacy, lock } = useLocal();
  const dialog = useDialog();
  const existing = useContact(contact.publicKey ?? "");
  const [savedNow, setSavedNow] = useState(false);

  const pubkey = contact.publicKey ?? null;
  const handle = contactDisplayHandle(contact);
  const canOpenDirect =
    Boolean(pubkey) &&
    pubkey !== identity.publicKey &&
    !privacy.isBlocked(pubkey!);
  const canSave =
    Boolean(pubkey) &&
    pubkey !== identity.publicKey &&
    !existing &&
    !savedNow &&
    !privacy.isBlocked(pubkey!);

  function saveToContacts() {
    if (!pubkey || !canSave) return;
    if (lock.getState().locked || !lock.getState().active) return;
    try {
      const added = db.transaction((tx) => {
        if (contactByKey(tx, pubkey).get()) return false;
        saveContact(tx, { publicKey: pubkey, name: contact.name });
        return true;
      });
      if (added) setSavedNow(true);
    } catch {
      dialog.show({ title: t("contacts:unavailable"), tone: "error" });
    }
  }

  async function copyHandle() {
    const value = pubkey
      ? toNpub(pubkey)
      : contact.nip05 ?? contact.phone ?? contact.name;
    await Clipboard.setStringAsync(value);
  }

  return (
    <View style={[styles.card, { borderColor: colors.line }]}>
      <View style={styles.cardHeader}>
        {pubkey ? (
          <Avatar identity={pubkey} size={42} />
        ) : (
          <View
            style={[
              styles.fallbackAvatar,
              { backgroundColor: colors.recessed, borderColor: colors.line },
            ]}
          >
            <Icon name="person" size={22} color={colors.accent} />
          </View>
        )}
        <View style={styles.cardIdentity}>
          <Ink kind="label" numberOfLines={1}>
            {contact.name}
          </Ink>
          {handle && (
            <Ink kind="caption" numberOfLines={1}>
              {handle}
            </Ink>
          )}
          {contact.phone && contact.nip05 && (
            <Ink kind="caption" numberOfLines={1}>
              {contact.phone}
            </Ink>
          )}
        </View>
      </View>

      {contact.about && (
        <Ink kind="caption" numberOfLines={3}>
          {contact.about}
        </Ink>
      )}

      <View style={styles.cardActions}>
        {canOpenDirect && pubkey && (
          <Action
            size="sm"
            variant="soft"
            onPress={() => router.push(`/chat/direct/${pubkey}`)}
          >
            {t("messages:marmot.contactMessage")}
          </Action>
        )}
        {pubkey && (
          <Action
            size="sm"
            variant="soft"
            onPress={() => router.push(`/person/${pubkey}`)}
          >
            {t("messages:marmot.contactViewProfile")}
          </Action>
        )}
        {canSave && (
          <Action size="sm" variant="prominent" onPress={saveToContacts}>
            {t("contacts:addToContacts")}
          </Action>
        )}
        <Action size="sm" variant="ghost" onPress={() => void copyHandle()}>
          <Icon name="copy" size={14} color={colors.muted} />
        </Action>
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  scrollContent: {
    gap: space.sm,
    paddingBottom: space.xl,
  },
  tabRow: {
    flexDirection: "row",
    gap: space.xs,
  },
  tabButton: {
    flex: 1,
  },
  contactsColumn: {
    gap: space.xs,
  },
  contactPickerRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: space.sm,
    padding: space.sm,
    borderRadius: radius.md,
    borderWidth: StyleSheet.hairlineWidth,
  },
  contactPickerText: {
    flex: 1,
    gap: 2,
  },
  manualColumn: {
    gap: space.xs,
  },
  card: {
    padding: space.sm,
    gap: space.xs,
    borderRadius: radius.md,
    borderWidth: StyleSheet.hairlineWidth,
    minWidth: 220,
  },
  cardHeader: {
    flexDirection: "row",
    alignItems: "center",
    gap: space.sm,
  },
  fallbackAvatar: {
    width: 42,
    height: 42,
    borderRadius: 21,
    borderWidth: StyleSheet.hairlineWidth,
    alignItems: "center",
    justifyContent: "center",
  },
  cardIdentity: {
    flex: 1,
    gap: 2,
  },
  cardActions: {
    flexDirection: "row",
    flexWrap: "wrap",
    gap: space.xs,
    marginTop: 2,
  },
});
