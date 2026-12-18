import {
  useImperativeHandle,
  useMemo,
  useRef,
  useState,
  type Ref,
} from "react";
import { useTranslation } from "react-i18next";
import { Keyboard, Pressable, View } from "react-native";
import { StyleSheet } from "react-native-unistyles";
import { ScreenHeader } from "@/components/navigation/screen-header";
import { PollChoices, PollOption } from "@/components/ui/poll";
import { GlassInput } from "@/components/glassyui/glass-input";
import { DialogModal, useDialog } from "@/components/ui/dialog";
import {
  ListGroup,
  PreferenceToggle,
  SettingsDescription,
} from "@/components/ui/list-group";
import { Action, Icon, Ink, Screen, tapFeedback } from "@/components/ui/kit";
import type { MarmotMessage } from "@/core/marmot/native";
import type { OutgoingInput } from "@/core/marmot/outgoing-types";
import { nextSelection, pollDraft } from "@/core/marmot/polls";
import { formatDateTime } from "@/i18n/format";
import { useChatClock } from "./chat-mute";
import { resolveLanguage, namespaces } from "@/i18n";
import { useLocal } from "@/services/local-context";
import { useTheme } from "@/theme";
import { useMarmotError } from "./use-marmot-error";

type ComposerProps = {
  group: string;
  peer?: string;
  cancel: () => void;
  canSend: () => boolean;
  reply: OutgoingInput["reply"];
  sent: () => void;
};

export function MarmotPollComposer(props: ComposerProps) {
  const { reduceMotion } = useTheme();
  const close = useRef<() => void>(null);
  return (
    <DialogModal
      animationType={reduceMotion ? "none" : "slide"}
      presentationStyle="pageSheet"
      onRequestClose={() => close.current?.()}
    >
      <MarmotPollComposerContent {...props} close={close} />
    </DialogModal>
  );
}

function MarmotPollComposerContent({
  group,
  peer,
  cancel,
  canSend,
  reply,
  sent,
  close,
}: ComposerProps & { close: Ref<() => void> }) {
  const { t } = useTranslation(namespaces);
  const error = useMarmotError();
  const dialog = useDialog();
  const { outgoingMessages } = useLocal();
  const [question, setQuestion] = useState("");
  const [options, setOptions] = useState(["", ""]);
  const { colors } = useTheme();
  const [hours, setHours] = useState("");
  const [multiple, setMultiple] = useState(false);
  const [working, setWorking] = useState(false);
  const sending = useRef(false);
  const draft = pollDraft(question, options, hours);
  function cancelDraft() {
    if (sending.current) return;
    if (!draft.title && !draft.labels.length && !hours && !multiple)
      return cancel();
    Keyboard.dismiss();
    void dialog.show({
      title: t("messages:marmot.discardPoll"),
      actions: [
        { label: t("common:cancel"), tone: "cancel" },
        {
          label: t("settings:discardFields"),
          tone: "danger",
          onSelect: cancel,
        },
      ],
    });
  }
  useImperativeHandle(close, () => cancelDraft);

  async function create() {
    if (sending.current || !canSend() || !draft.ready) return;
    const expires = draft.duration
      ? Math.floor(Date.now() / 1000) + draft.duration * 3600
      : null;
    sending.current = true;
    setWorking(true);
    try {
      await outgoingMessages.enqueue(group, {
        kind: "poll",
        question: draft.title,
        options: draft.labels,
        multiple,
        expiresAt: expires,
        reply,
        peer,
      });
      sent();
    } catch (reason) {
      sending.current = false;
      dialog.show({ title: error(reason), tone: "error" });
    } finally {
      setWorking(false);
    }
  }
  return (
    <Screen
      keyboardAware
      compact
      navigationHeader={
        <ScreenHeader
          title={t("messages:marmot.newPoll")}
          onBack={cancelDraft}
          showBack={!working}
        />
      }
    >
      <GlassInput
        label={t("messages:marmot.pollQuestion")}
        placeholder={t("messages:marmot.askQuestion")}
        value={question}
        onChangeText={setQuestion}
        maxLength={1024}
        editable={!working}
      />
      <ListGroup title={t("messages:marmot.pollOptions")}>
        <View style={styles.answers}>
          <PollChoices
            choices={options}
            onChange={setOptions}
            disabled={working}
            maxChoices={10}
            maxLength={256}
          />
        </View>
      </ListGroup>
      <ListGroup>
        <PreferenceToggle
          title={t("messages:marmot.pollMultiple")}
          icon="checkAll"
          value={multiple}
          onChange={setMultiple}
          disabled={working}
        />
        <View style={styles.duration}>
          <GlassInput
            compact
            label={t("messages:marmot.pollExpires")}
            value={hours}
            onChangeText={setHours}
            placeholder={t("messages:marmot.noDeadline")}
            editable={!working}
            keyboardType="number-pad"
            maxLength={3}
            leading={<Icon name="time" size={18} />}
          />
          <View style={styles.presets}>
            {(
              [
                ["1", "oneHour"],
                ["24", "day"],
                ["168", "week"],
              ] as const
            ).map(([value, key]) => {
              const selected = hours === value;
              return (
                <Pressable
                  key={key}
                  accessibilityRole="button"
                  accessibilityState={{ selected, disabled: working }}
                  disabled={working}
                  onPress={() => {
                    Keyboard.dismiss();
                    tapFeedback();
                    setHours(selected ? "" : value);
                  }}
                  style={({ pressed }) => [
                    styles.preset,
                    selected && styles.active,
                    pressed && styles.pressed,
                  ]}
                >
                  <Ink
                    kind="control"
                    style={{
                      color: selected ? colors.outgoingInk : colors.accent,
                    }}
                  >
                    {t(`messages:chatMute.${key}`)}
                  </Ink>
                </Pressable>
              );
            })}
          </View>
        </View>
      </ListGroup>
      <SettingsDescription>
        {t("messages:marmot.pollPrivacy")}
      </SettingsDescription>
      {draft.error && (
        <Ink
          kind="description"
          style={styles.error}
          accessibilityRole="alert"
          accessibilityLiveRegion="polite"
        >
          {t(`messages:marmot.${draft.error}`)}
        </Ink>
      )}
      <Action
        variant="prominent"
        style={styles.submit}
        onPress={() => void create()}
        disabled={working || !draft.ready || !canSend()}
      >
        <Icon name="poll" size={20} color={colors.outgoingInk} />
        {t(working ? "messages:messageSending" : "messages:marmot.sendPoll")}
      </Action>
    </Screen>
  );
}

export function MarmotPoll({
  group,
  row,
  canSend,
}: {
  group: string;
  row: MarmotMessage;
  canSend: () => boolean;
}) {
  const { t, i18n } = useTranslation(namespaces);
  const error = useMarmotError();
  const dialog = useDialog();
  const { marmotChats } = useLocal();
  const [busy, setBusy] = useState(false);
  const voting = useRef(false);
  const poll = row.poll;
  const expires = poll?.expiresAt;
  const deadlines = useMemo(
    () => (expires == null ? [] : [expires * 1000]),
    [expires],
  );
  const now = useChatClock(deadlines, Boolean(poll?.open));
  if (!poll || row.deleted || row.invalidationStatus) return null;
  const open = poll.open && (expires == null || expires * 1000 > now);
  const enabled =
    open &&
    !busy &&
    canSend() &&
    Boolean(row.sourceId || row.recipientConfirmed);
  async function vote(selected: string[]) {
    if (!enabled || !canSend() || voting.current) return;
    voting.current = true;
    setBusy(true);
    try {
      await marmotChats.vote(group, row.id, selected);
    } catch (reason) {
      if (canSend()) dialog.show({ title: error(reason), tone: "error" });
    } finally {
      voting.current = false;
      setBusy(false);
    }
  }
  return (
    <View style={styles.poll}>
      <Ink kind="section">{poll.question}</Ink>
      {poll.options.map((option) => (
        <PollOption
          key={option.id}
          title={option.name}
          votes={String(option.votes)}
          share={poll.participants > 0 ? option.votes / poll.participants : 0}
          selected={poll.selected.includes(option.id)}
          multiple={poll.multiple}
          disabled={!enabled}
          onPress={() =>
            void vote(nextSelection(poll.selected, option.id, poll.multiple))
          }
        />
      ))}
      <Ink muted kind="caption">
        {t("messages:marmot.pollParticipants", { count: poll.participants })}
      </Ink>
      {open && expires != null && (
        <Ink muted kind="caption">
          {t("messages:marmot.pollCloses", {
            date: formatDateTime(
              expires * 1000,
              resolveLanguage(i18n.resolvedLanguage),
            ),
          })}
        </Ink>
      )}
      {open && poll.selected.length > 0 && (
        <Action
          size="sm"
          variant="ghost"
          disabled={!enabled}
          onPress={() => void vote([])}
        >
          {t("messages:marmot.withdrawVote")}
        </Action>
      )}
      {!open && <Ink kind="caption">{t("messages:marmot.pollClosed")}</Ink>}
    </View>
  );
}

const styles = StyleSheet.create(({ colors, space, radius }) => ({
  poll: {
    padding: space.sm,
    gap: space.sm,
    backgroundColor: colors.raised,
    borderRadius: radius.control,
  },
  answers: { padding: space.md, paddingBottom: space.xs },
  duration: { padding: space.lg, gap: space.sm },
  presets: { flexDirection: "row", flexWrap: "wrap", gap: space.sm },
  preset: {
    flexGrow: 1,
    minHeight: 48,
    paddingHorizontal: space.md,
    justifyContent: "center",
    alignItems: "center",
    backgroundColor: colors.selected,
    borderRadius: radius.round,
  },
  active: { backgroundColor: colors.outgoing },
  pressed: { opacity: 0.75 },
  error: { color: colors.danger, paddingHorizontal: space.sm },
  submit: { alignSelf: "stretch" },
}));
