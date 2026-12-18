import { useIsFocused } from "expo-router";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import {
  FlatList,
  Keyboard,
  Pressable,
  ScrollView,
  View,
  useWindowDimensions,
} from "react-native";
import { StyleSheet } from "react-native-unistyles";
import { GlassInput } from "@/components/glassyui/glass-input";
import {
  GlassTray,
  GlassTrayScreen,
  useGlassTray,
} from "@/components/glassyui/glass-tray";
import { useRecipientSearch } from "@/components/people/use-recipient-search";
import { PersonAvatar } from "@/components/people/person-avatar";
import { usePerson } from "@/components/people/use-person";
import {
  Action,
  Empty,
  Icon,
  Ink,
  Search,
  tapFeedback,
} from "@/components/ui/kit";
import { ListGroup, ListRow } from "@/components/ui/list-group";
import { LoadingStatus } from "@/components/ui/loading-status";
import { useAvatarVisibility } from "@/core/avatars/use-avatar";
import { groupAddresses } from "@/core/marmot/group-addresses";
import { toNpub } from "@/core/identity/keys";
import { namespaces } from "@/i18n";
import { isolateText } from "@/i18n/format";
import { useLocal } from "@/services/local-context";
import { GroupAdminGrants } from "./group-admin-grants";

type Selection = {
  members: string[];
  change: (keys: string[]) => void;
  excluded?: ReadonlySet<string>;
};

function Member({
  id,
  checked,
  onSelect,
  disabled,
}: {
  id: string;
  checked?: boolean;
  onSelect: () => void;
  disabled?: boolean;
}) {
  const { name, contact, profile, photo } = usePerson(id, false);
  const { t } = useTranslation(namespaces);
  const address = toNpub(id);
  const avatar = (
    <PersonAvatar
      publicKey={id}
      name={name}
      photo={photo}
      hasName={Boolean(contact?.name || profile?.name)}
      size={checked === undefined ? "sm" : "md"}
    />
  );
  return checked === undefined ? (
    <Pressable
      accessibilityRole="button"
      disabled={disabled}
      accessibilityState={{ disabled: !!disabled }}
      accessibilityLabel={`${t("common:remove")}, ${isolateText(name)}`}
      onPress={() => {
        tapFeedback();
        onSelect();
      }}
      style={({ pressed }) => [styles.chip, pressed && styles.pressed]}
    >
      {avatar}
      <Ink kind="label" numberOfLines={1} style={styles.name}>
        {name}
      </Ink>
      {!disabled && <Icon name="close" size={16} />}
    </Pressable>
  ) : (
    <ListRow
      title={name}
      detail={isolateText(address.slice(0, 14) + "…" + address.slice(-7))}
      detailLines={1}
      leading={avatar}
      selected={checked}
      selectionRole="checkbox"
      onPress={onSelect}
    />
  );
}

function SelectedMembers({
  members,
  change,
  disabled,
}: Selection & { disabled?: boolean }) {
  return (
    <FlatList
      horizontal
      data={members}
      keyExtractor={(key) => key}
      showsHorizontalScrollIndicator={false}
      style={styles.queue}
      contentContainerStyle={styles.chips}
      keyboardShouldPersistTaps="handled"
      renderItem={({ item }) => (
        <Member
          id={item}
          disabled={disabled}
          onSelect={() => change(members.filter((key) => key !== item))}
        />
      )}
    />
  );
}

function MemberPicker({
  members,
  change,
  excluded,
  close,
  active,
}: Selection & { close: () => void; active: boolean }) {
  const { t } = useTranslation(namespaces);
  const { height } = useWindowDimensions();
  const { push, screen } = useGlassTray();
  const { identity, privacy } = useLocal();
  const [query, setQuery] = useState("");
  const visible = active && screen === "people";
  const { term, results, current, exact, unavailable } = useRecipientSearch(
    query,
    visible,
  );
  const matches = results.filter((key) => !excluded?.has(key));
  const avatars = useAvatarVisibility<string>((key) => key, visible);
  const selected = new Set(members);
  const remove = (id: string) => change(members.filter((key) => key !== id));

  return (
    <View style={[styles.picker, { height: Math.min(580, height * 0.64) }]}>
      <View style={styles.inset}>
        <Search
          accessibilityLabel={t("contacts:searchPeople")}
          autoCapitalize="none"
          autoCorrect={false}
          placeholder={t("contacts:searchPeople")}
          value={query}
          maxLength={1050}
          onChangeText={setQuery}
        />
      </View>
      {members.length > 0 && (
        <SelectedMembers members={members} change={change} />
      )}
      <FlatList
        {...avatars}
        data={matches}
        style={styles.list}
        keyboardShouldPersistTaps="handled"
        keyboardDismissMode="on-drag"
        keyExtractor={(key) => key}
        ListHeaderComponent={
          !term ? (
            <ListRow
              icon="paste"
              title={t("messages:marmot.addresses")}
              onPress={() => {
                Keyboard.dismiss();
                push("addresses");
              }}
            />
          ) : undefined
        }
        ListEmptyComponent={
          current?.state === "loading" ? (
            <LoadingStatus label={t("contacts:searching")} />
          ) : (
            <Empty
              compact
              icon={term ? "search" : "people"}
              title={t(
                exact === identity.publicKey
                  ? "contacts:ownAddress"
                  : unavailable
                    ? "contacts:unavailable"
                    : current?.state === "unavailable"
                      ? "contacts:lookupFailed"
                      : term
                        ? "contacts:noResults"
                        : "messages:marmot.findMembers",
              )}
              detail={t(term ? "contacts:searchHint" : "messenger:searchHint")}
            />
          )
        }
        renderItem={({ item }) => (
          <Member
            id={item}
            checked={selected.has(item)}
            onSelect={() => {
              if (selected.has(item)) remove(item);
              else if (!privacy.isBlocked(item)) change([...members, item]);
            }}
          />
        )}
      />
      <View style={styles.inset}>
        <Action style={styles.action} variant="prominent" onPress={close}>
          {members.length
            ? `${t("common:done")} · ${t("messages:sharedMedia.selected", { count: members.length })}`
            : t("common:done")}
        </Action>
      </View>
    </View>
  );
}

function AddressList({ members, change, excluded }: Selection) {
  const { t } = useTranslation(namespaces);
  const { identity, privacy } = useLocal();
  const { pop } = useGlassTray();
  const [value, setValue] = useState("");
  const [error, setError] = useState("");
  function add() {
    const result = groupAddresses(value, {
      members,
      self: identity.publicKey,
      blocked: privacy.isBlocked,
      excluded,
    });
    if (result.error) {
      setError(
        t("messages:marmot.addressProblem", {
          index: result.index,
          problem: t(`contacts:${result.error}`),
        }),
      );
      return;
    }
    change(result.keys);
    Keyboard.dismiss();
    pop();
  }
  return (
    <ScrollView
      keyboardShouldPersistTaps="handled"
      contentContainerStyle={styles.batch}
    >
      <GlassInput
        multiline
        autoFocus
        autoCapitalize="none"
        autoCorrect={false}
        accessibilityLabel={t("messages:marmot.addresses")}
        style={styles.input}
        textAlignVertical="top"
        value={value}
        onChangeText={(next) => {
          setValue(next);
          setError("");
        }}
        invalid={!!error}
        hint={error || undefined}
      />
      <Action
        variant="prominent"
        style={styles.action}
        disabled={!value.trim()}
        onPress={add}
      >
        {t("common:done")}
      </Action>
    </ScrollView>
  );
}

export function GroupPeople({
  members,
  change,
  excluded,
  admins,
  setAdmins,
  disabled,
  canGrant,
  onPicking,
}: Selection & {
  onPicking?: (open: boolean) => void;
  admins: Set<string>;
  setAdmins: (keys: Set<string>) => void;
  disabled: boolean;
  canGrant: boolean;
}) {
  const { t } = useTranslation(namespaces);
  const [open, setOpen] = useState(false);
  const focused = useIsFocused();
  function update(keys: string[]) {
    change(keys);
    if (admins.size) setAdmins(new Set(keys.filter((key) => admins.has(key))));
  }
  const close = () => {
    Keyboard.dismiss();
    setOpen(false);
    onPicking?.(false);
  };
  return (
    <>
      <ListGroup>
        <ListRow
          icon="addPerson"
          title={t("messages:marmot.selectGroupPeople")}
          value={
            members.length
              ? t("messages:marmot.memberCount", { count: members.length })
              : undefined
          }
          disabled={disabled}
          onPress={() => {
            setOpen(true);
            onPicking?.(true);
          }}
        />
        {members.length > 0 && (
          <SelectedMembers
            members={members}
            change={update}
            disabled={disabled}
          />
        )}
      </ListGroup>
      {canGrant && (
        <GroupAdminGrants
          members={members}
          selected={admins}
          change={setAdmins}
          disabled={disabled}
        />
      )}
      <GlassTray
        open={open && focused && !disabled}
        initialScreen="people"
        presentation="sheet"
        onOpenChange={close}
      >
        <GlassTrayScreen
          name="people"
          title={t("messages:marmot.selectGroupPeople")}
        >
          <MemberPicker
            members={members}
            change={update}
            excluded={excluded}
            close={close}
            active={open && focused && !disabled}
          />
        </GlassTrayScreen>
        <GlassTrayScreen
          name="addresses"
          title={t("messages:marmot.addresses")}
        >
          <AddressList members={members} change={update} excluded={excluded} />
        </GlassTrayScreen>
      </GlassTray>
    </>
  );
}

const styles = StyleSheet.create(({ colors, space, radius }) => ({
  picker: { flexShrink: 1, paddingTop: space.sm, gap: space.sm },
  inset: { paddingHorizontal: space.lg },
  batch: { padding: space.lg, gap: space.lg },
  input: {
    minHeight: 110,
    maxHeight: 190,
    textAlign: "left",
    writingDirection: "ltr",
  },
  queue: { flexGrow: 0, flexShrink: 0 },
  list: { flex: 1 },
  chips: {
    paddingHorizontal: space.lg,
    paddingVertical: space.sm,
    gap: space.sm,
  },
  chip: {
    flexDirection: "row",
    minHeight: 48,
    maxWidth: 185,
    alignItems: "center",
    gap: space.sm,
    paddingStart: space.sm,
    paddingEnd: space.md,
    borderRadius: radius.round,
    backgroundColor: colors.selected,
  },
  name: { flexShrink: 1 },
  pressed: { opacity: 0.72 },
  action: { alignSelf: "stretch" },
}));
