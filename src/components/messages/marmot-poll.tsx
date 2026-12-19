import {
  useImperativeHandle,
  useMemo,
  useRef,
  useState,
  type Ref,
} from "react";
import { useTranslation } from "react-i18next";
import {
  ActivityIndicator,
  Keyboard,
  Pressable,
  View,
  useWindowDimensions,
} from "react-native";
import Animated, { FadeIn, LinearTransition } from "react-native-reanimated";
import { useTheme as useChatTheme } from "@kesha-antonov/react-native-chat";
import { StyleSheet } from "react-native-unistyles";
import { ScreenHeader } from "@/components/navigation/screen-header";
import { PollChoices } from "@/components/ui/poll";
import { GlassInput } from "@/components/glassyui/glass-input";
import { DialogModal, useDialog } from "@/components/ui/dialog";
import {
  ListGroup,
  PreferenceToggle,
  SettingsDescription,
} from "@/components/ui/list-group";
import { Icon, Ink, Screen, tapFeedback } from "@/components/ui/kit";
import type { MarmotMessage } from "@/core/marmot/native";
import type { OutgoingInput } from "@/core/marmot/outgoing-types";
import { nextSelection, pollDraft, pollPercentages } from "@/core/marmot/polls";
import { formatDateTime } from "@/i18n/format";
import { useChatClock } from "./chat-mute";
import { directionFor, resolveLanguage, namespaces } from "@/i18n";
import { useLocal } from "@/services/local-context";
import { useTheme } from "@/theme";
import { useMarmotError } from "./use-marmot-error";

type ComposerProps = {
  group: string;
  peer?: string;
  cancel: () => void;
  available: boolean;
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
  available,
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
          action={
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={t("messages:marmot.sendPoll")}
              disabled={working || !draft.ready || !available}
              onPress={() => void create()}
              style={({ pressed }) => [
                styles.send,
                (!draft.ready || pressed) && styles.pressed,
              ]}
            >
              {working ? (
                <ActivityIndicator color={colors.outgoingInk} />
              ) : (
                <Icon name="send" size={21} color={colors.outgoingInk} />
              )}
            </Pressable>
          }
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
    </Screen>
  );
}

const revealResult = FadeIn.duration(180);
const trackChange = LinearTransition.duration(210);

export function MarmotPoll({
  group,
  row,
  queued,
  available,
  canSend,
}: {
  group: string;
  row?: MarmotMessage;
  queued?: Extract<OutgoingInput, { kind: "poll" }>;
  available: boolean;
  canSend: () => boolean;
}) {
  const { t, i18n } = useTranslation(namespaces);
  const error = useMarmotError();
  const dialog = useDialog();
  const { marmotChats, identity } = useLocal();
  const { colors } = useChatTheme();
  const { reduceMotion } = useTheme();
  const { width } = useWindowDimensions();
  const [busy, setBusy] = useState(false);
  const [choices, setChoices] = useState<string[]>([]);
  const voting = useRef(false);
  const poll =
    row?.poll ??
    (queued && {
      ...queued,
      open: true,
      participants: 0,
      selected: [] as string[],
      options: queued.options.map((name, index) => ({
        name,
        id: String(index),
        votes: 0,
      })),
    });
  const expires = poll?.expiresAt;
  const deadlines = useMemo(
    () => (expires == null ? [] : [expires * 1000]),
    [expires],
  );
  const now = useChatClock(deadlines, Boolean(poll?.open));
  if (!poll || row?.deleted || row?.invalidationStatus) return null;
  const outgoing = !row || row.sender === identity.publicKey;
  const foreground = outgoing ? colors.outgoingText : colors.incomingText;
  const muted = outgoing ? colors.outgoingMeta : colors.incomingMeta;
  const accent = outgoing ? colors.outgoingText : colors.incomingLink;
  const language = resolveLanguage(i18n.resolvedLanguage);
  const open = poll.open && (expires == null || expires * 1000 > now);
  const results = !open || poll.selected.length > 0;
  const enabled =
    open &&
    !busy &&
    available &&
    Boolean(row?.sourceId || row?.recipientConfirmed);
  const percentages = pollPercentages(
    poll.options,
    poll.participants,
    poll.multiple,
  );
  async function vote(selected: string[], pressedAt: number) {
    if (
      !row ||
      !enabled ||
      !canSend() ||
      voting.current ||
      (expires != null && expires * 1000 <= pressedAt)
    )
      return;
    voting.current = true;
    setBusy(true);
    try {
      await marmotChats.vote(group, row.id, selected);
      setChoices([]);
    } catch (reason) {
      if (canSend()) dialog.show({ title: error(reason), tone: "error" });
    } finally {
      voting.current = false;
      setBusy(false);
    }
  }
  return (
    <View
      style={[
        styles.poll,
        {
          width: Math.min(300, Math.floor(width * 0.72)),
          direction: directionFor(language),
        },
      ]}
    >
      <Ink kind="rowTitle" style={[styles.question, { color: foreground }]}>
        {poll.question}
      </Ink>
      <Ink kind="caption" style={{ color: muted }}>
        {t(
          !open
            ? "messages:marmot.pollClosed"
            : poll.multiple
              ? "messages:marmot.pollMulti"
              : "messages:marmot.pollSingle",
        )}
      </Ink>
      {poll.options.map((option, index) => {
        const checked = (results ? poll.selected : choices).includes(option.id);
        const percent = percentages[index] ?? 0;
        return (
          <Pressable
            key={option.id}
            accessibilityRole={poll.multiple ? "checkbox" : "radio"}
            accessibilityState={{ checked, disabled: results || !enabled }}
            accessibilityLabel={
              results
                ? `${option.name}, ${percent}%, ${option.votes}`
                : option.name
            }
            disabled={results || !enabled}
            onPress={() => {
              tapFeedback();
              if (poll.multiple)
                setChoices((current) =>
                  nextSelection(current, option.id, true),
                );
              else void vote([option.id], Date.now());
            }}
            style={({ pressed }) => [styles.option, pressed && styles.pressed]}
          >
            {results ? (
              <Ink
                kind="caption"
                style={[styles.percent, { color: foreground }]}
              >
                {percent}%
              </Ink>
            ) : (
              <View
                style={[
                  styles.choice,
                  {
                    borderColor: checked ? accent : muted,
                    borderRadius: poll.multiple ? 5 : 12,
                  },
                ]}
              >
                {checked && <Icon name="check" size={14} color={accent} />}
              </View>
            )}
            <View style={styles.optionContent}>
              <View style={styles.line}>
                <Ink style={[styles.choiceName, { color: foreground }]}>
                  {option.name}
                </Ink>
                {results && checked && (
                  <Icon name="checkCircle" size={17} color={accent} />
                )}
              </View>
              <View style={[styles.track, results && styles.resultTrack]}>
                <View
                  style={[
                    StyleSheet.absoluteFill,
                    { backgroundColor: muted, opacity: 0.23 },
                  ]}
                />
                {results && (
                  <Animated.View
                    entering={reduceMotion ? undefined : revealResult}
                    layout={reduceMotion ? undefined : trackChange}
                    style={[
                      styles.result,
                      {
                        width: `${percent}%`,
                        backgroundColor: accent,
                      },
                    ]}
                  />
                )}
              </View>
            </View>
          </Pressable>
        );
      })}
      <View style={styles.footer}>
        <Ink kind="caption" style={[styles.total, { color: muted }]}>
          {poll.participants
            ? t("messages:marmot.voteCount", { count: poll.participants })
            : t("messages:marmot.noVotes")}
        </Ink>
        {busy ? (
          <ActivityIndicator size="small" color={accent} />
        ) : (
          open &&
          (results || poll.multiple) && (
            <Pressable
              accessibilityRole="button"
              disabled={!enabled || (!results && !choices.length)}
              onPress={() => void vote(results ? [] : choices, Date.now())}
              style={styles.vote}
            >
              <Ink
                kind="caption"
                style={{
                  color: accent,
                  fontWeight: "600",
                  opacity: results || choices.length ? 1 : 0.5,
                }}
              >
                {t(
                  results
                    ? "messages:marmot.withdrawVote"
                    : "messages:marmot.vote",
                )}
              </Ink>
            </Pressable>
          )
        )}
      </View>
      {open && expires != null && (
        <Ink kind="caption" style={{ color: muted }}>
          {t("messages:marmot.pollCloses", {
            date: formatDateTime(
              expires * 1000,
              resolveLanguage(i18n.resolvedLanguage),
            ),
          })}
        </Ink>
      )}
    </View>
  );
}

const styles = StyleSheet.create(({ colors, space, radius }) => ({
  poll: {
    maxWidth: "100%",
    paddingHorizontal: space.md,
    paddingTop: space.sm,
    paddingBottom: space.xs,
    gap: space.xs,
  },
  question: { fontWeight: "600" },
  option: {
    flexDirection: "row",
    alignItems: "center",
    gap: space.md,
    minHeight: 46,
  },
  choice: {
    width: 19,
    height: 19,
    alignItems: "center",
    justifyContent: "center",
    borderWidth: 1.5,
  },
  optionContent: { flex: 1, alignSelf: "stretch", justifyContent: "center" },
  line: {
    flexDirection: "row",
    alignItems: "center",
    gap: space.xs,
    paddingVertical: space.sm,
  },
  choiceName: { flex: 1 },
  percent: {
    minWidth: 37,
    textAlign: "center",
    fontVariant: ["tabular-nums"],
    fontWeight: "600",
  },
  track: {
    position: "absolute",
    bottom: 0,
    width: "100%",
    height: StyleSheet.hairlineWidth,
    overflow: "hidden",
  },
  resultTrack: { height: 4, borderRadius: radius.round },
  result: { height: "100%", borderRadius: radius.round },
  footer: {
    flexDirection: "row",
    alignItems: "center",
    gap: space.xs,
    minHeight: 30,
  },
  total: { flex: 1, textAlign: "center" },
  vote: { minHeight: 44, maxWidth: "60%", justifyContent: "center" },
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
  send: {
    width: 44,
    height: 44,
    borderRadius: radius.round,
    backgroundColor: colors.outgoing,
    alignItems: "center",
    justifyContent: "center",
  },
}));
