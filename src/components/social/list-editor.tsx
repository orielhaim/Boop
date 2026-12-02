import { randomUUID } from "expo-crypto";
import { useIsFocused } from "expo-router";
import { useEffect, useState } from "react";
import { Pressable, TextInput, View } from "react-native";
import { KeyboardAwareScrollView } from "react-native-keyboard-controller";
import { useTranslation } from "react-i18next";
import { StyleSheet } from "react-native-unistyles";
import { useDialog } from "@/components/ui/dialog";
import { Action, Card, IconButton, Ink } from "@/components/ui/kit";
import { parsePublicKey } from "@/core/identity/keys";
import {
  socialAction,
  type SocialList,
  type SocialListAddress,
  type SocialListChange,
  type SocialPublication,
} from "@/core/social/mutations";
import { browseSocial, type SocialListInventory } from "@/core/social/native";
import { radius, space, useTheme } from "@/theme";
import { SocialEmptyState } from "./empty-state";
import { useSocialNavigation } from "./navigation";
import { useSocialSession } from "./use-window";

const kinds = ["bookmark_set", "follow_set"] as const;
type ListKind = (typeof kinds)[number];

export function SocialListEditor() {
  const { session } = useSocialSession();
  const { t } = useTranslation("social");
  const { colors } = useTheme();
  const focused = useIsFocused();
  const dialog = useDialog();
  const navigation = useSocialNavigation();
  const [inventory, setInventory] = useState<SocialListInventory>();
  const [kind, setKind] = useState<ListKind>("bookmark_set");
  const [newListId, setNewListId] = useState(() => randomUUID());
  const [title, setTitle] = useState("");
  const [selected, setSelected] = useState<SocialListAddress>();
  const [list, setList] = useState<SocialList>();
  const [member, setMember] = useState("");
  const [working, setWorking] = useState(false);
  const [failed, setFailed] = useState(false);
  const [pending, setPending] = useState<{
    token: string;
    state?: SocialPublication["state"];
    address: SocialListAddress;
  }>();
  const [reload, setReload] = useState(0);

  useEffect(() => {
    if (!session || !focused) return;
    const controller = new AbortController();
    void browseSocial(
      session,
      { kind: "lists", refresh: false },
      controller.signal,
    )
      .then(setInventory)
      .catch(() => {
        if (!controller.signal.aborted) setFailed(true);
      });
    return () => controller.abort();
  }, [session, focused, reload]);

  useEffect(() => {
    if (!session || !selected || !focused) return;
    const controller = new AbortController();
    void socialAction(
      session,
      { kind: "read_list", address: selected },
      controller.signal,
    )
      .then((current) => {
        setList(current ?? undefined);
        setTitle(current?.title ?? "");
      })
      .catch(() => {
        if (!controller.signal.aborted) setFailed(true);
      });
    return () => controller.abort();
  }, [session, focused, reload, selected]);

  const pendingToken = pending?.token;
  const pendingAddress = pending?.address;
  useEffect(() => {
    if (!session || !focused || !pendingToken || !pendingAddress) return;
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    let missing = 0;
    const refresh = async () => {
      try {
        const receipt = await socialAction(
          session,
          { kind: "publication", token: pendingToken },
          controller.signal,
        );
        if (controller.signal.aborted) return;
        if (receipt === null && ++missing >= 3) {
          setPending(undefined);
          setFailed(true);
          return;
        }
        if (receipt && ["rejected", "cancelled"].includes(receipt.state)) {
          setPending(undefined);
          setFailed(true);
          return;
        }
        if (
          receipt &&
          !receipt.local_cache_pending &&
          ["acknowledged", "replicated", "partially_replicated"].includes(
            receipt.state,
          )
        ) {
          setSelected(pendingAddress);
          setPending(undefined);
          setReload((version) => version + 1);
          return;
        }
        if (receipt)
          setPending(
            (current) => current && { ...current, state: receipt.state },
          );
      } catch {
        if (controller.signal.aborted) return;
      }
      if (!controller.signal.aborted)
        timer = setTimeout(() => void refresh(), 1500);
    };
    void refresh();
    return () => {
      controller.abort();
      clearTimeout(timer);
    };
  }, [session, focused, pendingToken, pendingAddress]);

  function choose(address?: SocialListAddress) {
    if (!address) setNewListId(randomUUID());
    setSelected(address);
    setList(undefined);
    setTitle("");
    setMember("");
    setFailed(false);
  }

  async function write(
    address: SocialListAddress,
    change: SocialListChange,
    signal?: AbortSignal,
  ) {
    if (!session || !focused || working || pending) return;
    setWorking(true);
    setFailed(false);
    const token = randomUUID();
    try {
      const receipt = await socialAction(
        session,
        {
          kind: "edit_list",
          token,
          address,
          base: list?.event_id ?? null,
          change,
        },
        signal,
      );
      if (receipt) setPending({ token, state: receipt.state, address });
      else setReload((version) => version + 1);
      setMember("");
    } catch {
      const receipt = await socialAction(session, {
        kind: "publication",
        token,
      }).catch(() => undefined);
      if (receipt || receipt === undefined)
        setPending({ token, state: receipt?.state, address });
      else setFailed(true);
    } finally {
      setWorking(false);
    }
  }

  const disabled =
    !session || working || Boolean(pending) || Boolean(selected && !list);
  const ownLists = session
    ? inventory?.lists.filter((item) => item.owner === session.account)
    : undefined;
  const person = parsePublicKey(member);
  return (
    <KeyboardAwareScrollView
      bottomOffset={18}
      keyboardShouldPersistTaps="handled"
      contentContainerStyle={styles.page}
    >
      <Card>
        <View style={styles.form}>
          <Ink kind="heading">
            {t(selected ? "listEditor.edit" : "listEditor.create")}
          </Ink>
          <Ink muted>{t("listEditor.description")}</Ink>
          {selected ? (
            <Action
              variant="soft"
              disabled={working || Boolean(pending)}
              onPress={() => choose()}
            >
              {t("listEditor.newList")}
            </Action>
          ) : (
            <View style={styles.row}>
              {kinds.map((option) => (
                <Pressable
                  key={option}
                  accessibilityRole="radio"
                  accessibilityState={{ checked: option === kind }}
                  disabled={disabled}
                  onPress={() => setKind(option)}
                  style={[styles.choice, option === kind && styles.selected]}
                >
                  <Ink kind="label">{t(`listEditor.${option}`)}</Ink>
                </Pressable>
              ))}
            </View>
          )}
          <TextInput
            accessibilityLabel={t("listEditor.name")}
            placeholder={t("listEditor.name")}
            placeholderTextColor={colors.muted}
            value={title}
            onChangeText={setTitle}
            maxLength={120}
            editable={!disabled}
            style={styles.input}
          />
          <Action
            disabled={disabled || !title.trim()}
            onPress={() =>
              void write(selected ?? { kind, identifier: newListId }, {
                kind: "metadata",
                title: title.trim(),
              })
            }
          >
            {t(selected ? "listEditor.save" : "listEditor.create")}
          </Action>
          {selected?.kind === "follow_set" && list ? (
            <>
              <TextInput
                accessibilityLabel={t("listEditor.member")}
                placeholder={t("listEditor.member")}
                placeholderTextColor={colors.muted}
                autoCapitalize="none"
                autoCorrect={false}
                value={member}
                onChangeText={setMember}
                maxLength={256}
                editable={!disabled}
                style={styles.input}
              />
              <View style={styles.row}>
                {(["public", "private"] as const).map((privacy) => (
                  <Action
                    key={privacy}
                    variant="soft"
                    disabled={disabled || !person}
                    onPress={() => {
                      if (person)
                        void write(selected, {
                          kind: "entry",
                          entry: { kind: "public_key", value: person },
                          privacy,
                          present: true,
                        });
                    }}
                  >
                    {t(`listEditor.add_${privacy}`)}
                  </Action>
                ))}
              </View>
            </>
          ) : null}
          {list &&
            (["public", "private"] as const).flatMap((privacy) =>
              list[`${privacy}_entries`].map((entry) => (
                <View
                  key={`${privacy}:${entry.kind}:${entry.value}`}
                  style={styles.row}
                >
                  <View style={styles.label}>
                    <Ink kind="caption" muted>
                      {t(`listEditor.${privacy}`)}
                    </Ink>
                    <Ink numberOfLines={1}>{entry.value}</Ink>
                  </View>
                  <IconButton
                    icon="trash"
                    disabled={disabled}
                    label={t("listEditor.remove")}
                    onPress={() => {
                      if (!selected) return;
                      void dialog.show({
                        title: t("listEditor.remove"),
                        actions: [
                          { label: t("cancel"), tone: "cancel" },
                          {
                            label: t("listEditor.remove"),
                            tone: "danger",
                            run: (signal) =>
                              write(
                                selected,
                                {
                                  kind: "entry",
                                  entry,
                                  privacy,
                                  present: false,
                                },
                                signal,
                              ),
                          },
                        ],
                      });
                    }}
                  />
                </View>
              )),
            )}
          {pending ? (
            <Pressable
              accessibilityRole="button"
              onPress={navigation.publications}
            >
              <Ink kind="label">
                {t(`composer.state.${pending.state ?? "queued"}`)}
              </Ink>
            </Pressable>
          ) : null}
          {failed ? (
            <Ink accessibilityRole="alert" muted>
              {t("post.actionFailed")}
            </Ink>
          ) : null}
        </View>
      </Card>
      {ownLists?.length === 0 ? (
        <SocialEmptyState scene="manageLists" />
      ) : (
        ownLists?.map((item) => (
          <Pressable
            key={item.id}
            accessibilityRole="button"
            accessibilityState={{
              selected: item.identifier === selected?.identifier,
            }}
            disabled={working || Boolean(pending)}
            onPress={() =>
              choose({ kind: item.kind, identifier: item.identifier })
            }
            style={[
              styles.list,
              item.identifier === selected?.identifier && styles.selected,
            ]}
          >
            <Ink kind="label">{item.title ?? t(`listEditor.${item.kind}`)}</Ink>
            <Ink kind="caption" muted>
              {t(`listEditor.${item.kind}`)}
            </Ink>
          </Pressable>
        ))
      )}
    </KeyboardAwareScrollView>
  );
}

const styles = StyleSheet.create(({ colors }) => ({
  page: { padding: space.lg, gap: space.md },
  form: { gap: space.md, padding: space.lg },
  row: {
    flexDirection: "row",
    flexWrap: "wrap",
    alignItems: "center",
    gap: space.sm,
  },
  choice: {
    backgroundColor: colors.recessed,
    padding: space.md,
    borderRadius: radius.control,
    minHeight: 44,
    justifyContent: "center",
  },
  selected: { backgroundColor: colors.selected },
  input: {
    minHeight: 48,
    padding: space.md,
    borderRadius: radius.input,
    backgroundColor: colors.recessed,
    color: colors.text,
  },
  label: { flex: 1, gap: space.xs },
  list: {
    backgroundColor: colors.grouped,
    padding: space.lg,
    gap: space.xs,
    borderRadius: radius.group,
  },
}));
