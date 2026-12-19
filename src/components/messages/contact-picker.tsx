import { useMemo, useRef, useState, useSyncExternalStore } from "react";
import { useTranslation } from "react-i18next";
import { FlatList, useWindowDimensions } from "react-native";
import { GlassInput } from "@/components/glassyui/glass-input";
import { RecipientRow } from "@/components/people/recipient-picker";
import { Icon, Ink } from "@/components/ui/kit";
import { useAvatarVisibility } from "@/core/avatars/use-avatar";
import {
  availableContacts,
  matchesContact,
} from "@/core/profiles/contact-search";
import { useContacts } from "@/db/contacts";
import { namespaces } from "@/i18n";
import { useLocal } from "@/services/local-context";

export function ContactPicker({ onPick }: { onPick(key: string): boolean }) {
  const { t } = useTranslation(namespaces);
  const { height } = useWindowDimensions();
  const { identity, privacy, profiles } = useLocal();
  const blocks = useSyncExternalStore(
    privacy.blocks.subscribe,
    privacy.blocks.snapshot,
  );
  const contacts = useContacts();
  const [query, setQuery] = useState("");
  const picked = useRef(false);
  const term = query.trim().toLowerCase();
  const available = useMemo(
    () =>
      blocks.status === "ready"
        ? availableContacts(contacts, blocks.keys, identity.publicKey)
        : [],
    [contacts, blocks, identity.publicKey],
  );
  const rows = useMemo(
    () =>
      available.filter((row) =>
        matchesContact(row, term, profiles.profile(row.publicKey)),
      ),
    [available, term, profiles],
  );
  const avatars = useAvatarVisibility<(typeof contacts)[number]>(
    (row) => row.publicKey,
  );

  return (
    <>
      <GlassInput
        value={query}
        onChangeText={setQuery}
        leading={<Icon name="search" size={19} />}
        accessibilityLabel={t("contacts:search")}
        placeholder={t("contacts:search")}
        autoCorrect={false}
        autoCapitalize="none"
        returnKeyType="search"
      />
      <Ink muted kind="caption">
        {t("messages:shareContactHint")}
      </Ink>
      <FlatList
        {...avatars}
        data={rows}
        style={{ maxHeight: height * 0.5 }}
        keyboardShouldPersistTaps="handled"
        keyboardDismissMode="on-drag"
        initialNumToRender={7}
        windowSize={3}
        keyExtractor={(row) => row.publicKey}
        ListEmptyComponent={<Ink muted>{t("contacts:noResults")}</Ink>}
        renderItem={({ item }) => (
          <RecipientRow
            publicKey={item.publicKey}
            nickname={item.name}
            mode="share"
            search={false}
            onPick={(key) => {
              if (!picked.current) picked.current = onPick(key);
            }}
          />
        )}
      />
    </>
  );
}
