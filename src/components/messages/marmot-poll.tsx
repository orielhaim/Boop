import { randomUUID } from "expo-crypto";
import { useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { Pressable, ScrollView, View } from "react-native";
import { StyleSheet } from "react-native-unistyles";
import { GlassInput } from "@/components/glassyui/glass-input";
import { DialogModal, useDialog } from "@/components/ui/dialog";
import { Action, Icon, Ink, Screen } from "@/components/ui/kit";
import { ListGroup, PreferenceToggle } from "@/components/ui/list-group";
import { marmot, type MarmotMessage } from "@/core/marmot/native";
import {
  encodeRichPollClose,
  encodeRichPollCreate,
  encodeRichPollVote,
  type RichPollState,
} from "@/core/messaging/special-messages/poll";
import { namespaces } from "@/i18n";
import { radius, space, useTheme } from "@/theme";
import { useMarmotError } from "./use-marmot-error";

type OptionDraft = { id: string; text: string };

const durationPresets = [
  { key: "none", seconds: 0 },
  { key: "1m", seconds: 60 },
  { key: "5m", seconds: 300 },
  { key: "15m", seconds: 900 },
  { key: "1h", seconds: 3_600 },
  { key: "24h", seconds: 86_400 },
] as const;

export function MarmotPollComposer({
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
      <MarmotPollComposerContent
        cancel={cancel}
        canSend={canSend}
        onSend={onSend}
      />
    </DialogModal>
  );
}

function MarmotPollComposerContent({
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
  const error = useMarmotError();
  const dialog = useDialog();

  const [mode, setMode] = useState<"poll" | "quiz">("poll");
  const [question, setQuestion] = useState("");
  const [options, setOptions] = useState<OptionDraft[]>(() => [
    { id: "opt-1", text: "" },
    { id: "opt-2", text: "" },
  ]);
  const [correctOptionId, setCorrectOptionId] = useState<string | null>(null);
  const [explanation, setExplanation] = useState("");
  const [anonymous, setAnonymous] = useState(true);
  const [multiple, setMultiple] = useState(false);
  const [durationSeconds, setDurationSeconds] = useState<number>(0);
  const [working, setWorking] = useState(false);

  const normalizedOptions = useMemo(() => {
    const seen = new Set<string>();
    const result: OptionDraft[] = [];
    for (const opt of options) {
      const text = opt.text.trim();
      if (!text) continue;
      const key = text.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      result.push({ id: opt.id, text });
    }
    return result;
  }, [options]);

  const hasDuplicates = useMemo(() => {
    const nonEmpty = options.map((o) => o.text.trim().toLowerCase()).filter(Boolean);
    return new Set(nonEmpty).size !== nonEmpty.length;
  }, [options]);

  const quizValid =
    mode !== "quiz" ||
    (Boolean(correctOptionId) &&
      normalizedOptions.some((opt) => opt.id === correctOptionId));

  const valid =
    Boolean(question.trim()) &&
    normalizedOptions.length >= 2 &&
    normalizedOptions.length <= 10 &&
    !hasDuplicates &&
    quizValid;

  function updateOption(id: string, text: string) {
    setOptions((prev) => prev.map((o) => (o.id === id ? { ...o, text } : o)));
  }

  function addOption() {
    if (options.length >= 10) return;
    setOptions((prev) => [
      ...prev,
      { id: `opt-${Date.now()}-${prev.length + 1}`, text: "" },
    ]);
  }

  function removeOption(id: string) {
    if (options.length <= 2) return;
    setOptions((prev) => prev.filter((o) => o.id !== id));
    if (correctOptionId === id) setCorrectOptionId(null);
  }

  async function create() {
    if (working || !canSend() || !valid) return;
    const expiresAt =
      durationSeconds > 0
        ? Math.floor(Date.now() / 1_000) + durationSeconds
        : null;
    const payload = encodeRichPollCreate({
      id: randomUUID(),
      question: question.trim(),
      options: normalizedOptions,
      mode,
      multiple: mode === "quiz" ? false : multiple,
      anonymous,
      correctOptionId: mode === "quiz" ? correctOptionId : null,
      explanation: mode === "quiz" ? explanation.trim() || null : null,
      expiresAt,
    });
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

  return (
    <Screen>
      <ScrollView
        contentContainerStyle={styles.scrollContent}
        keyboardShouldPersistTaps="handled"
      >
        <Ink kind="title">{t("messages:marmot.newPoll")}</Ink>

        <View style={styles.modeRow}>
          <Action
            size="sm"
            variant={mode === "poll" ? "prominent" : "soft"}
            style={styles.modeButton}
            onPress={() => setMode("poll")}
          >
            {t("messages:marmot.pollModeRegular")}
          </Action>
          <Action
            size="sm"
            variant={mode === "quiz" ? "prominent" : "soft"}
            style={styles.modeButton}
            onPress={() => {
              setMode("quiz");
              setMultiple(false);
              if (!correctOptionId && normalizedOptions[0]) {
                setCorrectOptionId(normalizedOptions[0].id);
              }
            }}
          >
            {t("messages:marmot.pollModeQuiz")}
          </Action>
        </View>

        <GlassInput
          label={t("messages:marmot.pollQuestion")}
          value={question}
          onChangeText={setQuestion}
          maxLength={500}
        />

        <View style={styles.sectionHeader}>
          <Ink kind="label">{t("messages:marmot.pollOptionsTitle")}</Ink>
          {mode === "quiz" && (
            <Ink kind="caption">{t("messages:marmot.pollSelectCorrect")}</Ink>
          )}
        </View>

        <View style={styles.optionsList}>
          {options.map((opt, index) => {
            const isCorrect = mode === "quiz" && correctOptionId === opt.id;
            return (
              <View key={opt.id} style={styles.optionRow}>
                {mode === "quiz" && (
                  <Pressable
                    accessibilityRole="radio"
                    accessibilityState={{ checked: isCorrect }}
                    accessibilityLabel={t("messages:marmot.pollCorrectOption")}
                    disabled={!opt.text.trim()}
                    onPress={() => setCorrectOptionId(opt.id)}
                    style={[
                      styles.radioButton,
                      {
                        borderColor: isCorrect ? colors.positive : colors.line,
                        backgroundColor: isCorrect
                          ? colors.positive
                          : "transparent",
                      },
                    ]}
                  >
                    {isCorrect && (
                      <Icon name="check" size={14} color={colors.onAccent} />
                    )}
                  </Pressable>
                )}
                <View style={styles.optionInput}>
                  <GlassInput
                    label={`${t("messages:marmot.pollOptionLabel")} ${index + 1}`}
                    value={opt.text}
                    onChangeText={(text) => updateOption(opt.id, text)}
                    maxLength={150}
                  />
                </View>
                {options.length > 2 && (
                  <Action
                    size="sm"
                    variant="ghost"
                    accessibilityLabel={t("common:remove")}
                    onPress={() => removeOption(opt.id)}
                  >
                    <Icon name="close" size={16} color={colors.muted} />
                  </Action>
                )}
              </View>
            );
          })}
          {options.length < 10 && (
            <Action size="sm" variant="soft" onPress={addOption}>
              <Icon name="add" size={16} color={colors.accent} />
              {t("messages:marmot.pollAddOption")}
            </Action>
          )}
          {hasDuplicates && (
            <Ink kind="caption" style={{ color: colors.danger }}>
              {t("messages:marmot.pollDuplicateOptions")}
            </Ink>
          )}
        </View>

        {mode === "quiz" && (
          <GlassInput
            label={t("messages:marmot.pollExplanation")}
            value={explanation}
            onChangeText={setExplanation}
            multiline
            maxLength={400}
          />
        )}

        <ListGroup title={t("messages:marmot.pollSettings")}>
          <PreferenceToggle
            title={t("messages:marmot.pollAnonymous")}
            value={anonymous}
            onChange={setAnonymous}
          />
          {mode === "poll" && (
            <PreferenceToggle
              title={t("messages:marmot.pollMultiple")}
              value={multiple}
              onChange={setMultiple}
            />
          )}
        </ListGroup>

        <View style={styles.sectionHeader}>
          <Ink kind="label">{t("messages:marmot.pollAutoClose")}</Ink>
        </View>
        <View style={styles.chipsRow}>
          {durationPresets.map((preset) => (
            <Action
              key={preset.key}
              size="sm"
              variant={durationSeconds === preset.seconds ? "prominent" : "soft"}
              onPress={() => setDurationSeconds(preset.seconds)}
            >
              {t(`messages:marmot.pollDuration.${preset.key}`)}
            </Action>
          ))}
        </View>

        <View style={styles.footerActions}>
          <Action
            onPress={() => void create()}
            disabled={working || !valid || !canSend()}
          >
            {mode === "quiz"
              ? t("messages:marmot.sendQuiz")
              : t("messages:marmot.sendPoll")}
          </Action>
          <Action variant="ghost" onPress={cancel} disabled={working}>
            {t("common:cancel")}
          </Action>
        </View>
      </ScrollView>
    </Screen>
  );
}

export function MarmotRichPoll({
  poll,
  selfKey,
  names,
  canSend,
  onSendSpecial,
}: {
  poll: RichPollState;
  selfKey: string;
  names: ReadonlyMap<string, string>;
  canSend: () => boolean;
  onSendSpecial: (body: string, reply: string) => Promise<unknown>;
}) {
  const { t } = useTranslation(namespaces);
  const { colors } = useTheme();
  const error = useMarmotError();
  const dialog = useDialog();
  const [busy, setBusy] = useState(false);

  const showResults = poll.answered || poll.closed;
  const isCreator = poll.creator === selfKey;

  async function vote(optionId: string) {
    if (poll.closed || !canSend() || busy) return;
    if (poll.mode === "quiz" && poll.answered) return;
    const selected = poll.multiple
      ? poll.selected.includes(optionId)
        ? poll.selected.filter((id) => id !== optionId)
        : [...poll.selected, optionId]
      : [optionId];
    if (!selected.length) return;
    setBusy(true);
    try {
      await onSendSpecial(
        encodeRichPollVote(poll.pollId, selected),
        poll.messageId,
      );
    } catch (reason) {
      dialog.show({ title: error(reason), tone: "error" });
    } finally {
      setBusy(false);
    }
  }

  async function closePoll() {
    if (poll.closed || !isCreator || !canSend() || busy) return;
    setBusy(true);
    try {
      await onSendSpecial(encodeRichPollClose(poll.pollId), poll.messageId);
    } catch (reason) {
      dialog.show({ title: error(reason), tone: "error" });
    } finally {
      setBusy(false);
    }
  }

  return (
    <View style={[styles.card, { borderColor: colors.line }]}>
      <View style={styles.badgeRow}>
        <Icon name="poll" size={14} color={colors.muted} />
        <Ink kind="caption">
          {poll.mode === "quiz"
            ? t("messages:marmot.pollModeQuiz")
            : t("messages:marmot.pollModeRegular")}{" "}
          ·{" "}
          {poll.anonymous
            ? t("messages:marmot.pollBadgeAnonymous")
            : t("messages:marmot.pollBadgePublic")}
        </Ink>
      </View>

      <Ink kind="label" style={styles.questionText}>
        {poll.question}
      </Ink>

      <View style={styles.optionsColumn}>
        {poll.options.map((option) => {
          const isSelected = poll.selected.includes(option.id);
          const isCorrect =
            poll.mode === "quiz" && poll.correctOptionId === option.id;
          const isWrongChoice =
            poll.mode === "quiz" && showResults && isSelected && !isCorrect;

          const barColor =
            poll.mode === "quiz" && showResults
              ? isCorrect
                ? colors.positive
                : isWrongChoice
                  ? colors.danger
                  : colors.selected
              : isSelected
                ? colors.accent
                : colors.selected;

          const voterNames =
            !poll.anonymous && option.voters.length
              ? option.voters
                  .slice(0, 3)
                  .map((key) => names.get(key) ?? `${key.slice(0, 6)}…`)
                  .join(", ") +
                (option.voters.length > 3 ? ` +${option.voters.length - 3}` : "")
              : null;

          return (
            <Pressable
              key={option.id}
              disabled={
                poll.closed ||
                busy ||
                !canSend() ||
                (poll.mode === "quiz" && poll.answered)
              }
              onPress={() => void vote(option.id)}
              style={[
                styles.pollOptionCard,
                {
                  borderColor: isSelected
                    ? isWrongChoice
                      ? colors.danger
                      : isCorrect && showResults
                        ? colors.positive
                        : colors.accent
                    : colors.line,
                  backgroundColor: colors.recessed,
                },
              ]}
            >
              {showResults && (
                <View
                  pointerEvents="none"
                  style={[
                    styles.progressFill,
                    {
                      width: `${option.percentage}%`,
                      backgroundColor: barColor,
                      opacity: 0.22,
                    },
                  ]}
                />
              )}
              <View style={styles.pollOptionContent}>
                <View style={styles.pollOptionLeft}>
                  {showResults &&
                    (isWrongChoice ? (
                      <Icon
                        name="wrongCircle"
                        size={16}
                        color={colors.danger}
                      />
                    ) : (isSelected || (poll.mode === "quiz" && isCorrect)) ? (
                      <Icon
                        name="checkCircle"
                        size={16}
                        color={
                          poll.mode === "quiz" && isCorrect
                            ? colors.positive
                            : colors.accent
                        }
                      />
                    ) : null)}
                  <Ink style={styles.pollOptionLabel}>{option.text}</Ink>
                </View>
                {showResults && (
                  <Ink kind="caption" style={styles.pollPercent}>
                    {option.percentage}% ({option.votes})
                  </Ink>
                )}
              </View>
              {voterNames && (
                <Ink kind="caption" style={styles.votersLine}>
                  {voterNames}
                </Ink>
              )}
            </Pressable>
          );
        })}
      </View>

      {poll.mode === "quiz" && showResults && poll.explanation && (
        <View
          style={[
            styles.explanationBox,
            { backgroundColor: colors.recessed, borderColor: colors.line },
          ]}
        >
          <Icon name="quizHint" size={16} color={colors.warning} />
          <Ink kind="caption" style={styles.explanationText}>
            {poll.explanation}
          </Ink>
        </View>
      )}

      <View style={styles.pollFooter}>
        <Ink kind="caption">
          {poll.closed
            ? t("messages:marmot.pollClosed")
            : t("messages:marmot.pollVotesCount", { count: poll.totalVoters })}
        </Ink>
        {isCreator && !poll.closed && canSend() && (
          <Action size="sm" variant="ghost" onPress={() => void closePoll()}>
            {t("messages:marmot.pollCloseAction")}
          </Action>
        )}
      </View>
    </View>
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
  const { t } = useTranslation(namespaces);
  const { colors } = useTheme();
  const error = useMarmotError();
  const dialog = useDialog();
  const [busy, setBusy] = useState(false);
  const poll = row.poll;
  if (!poll) return null;

  const totalVotes = poll.options.reduce((sum, opt) => sum + opt.votes, 0);
  const showResults = poll.selected.length > 0 || !poll.open;

  async function vote(id: string) {
    if (!poll || !poll.open || !row.sourceId || !canSend() || busy) return;
    const selected = poll.multiple
      ? poll.selected.includes(id)
        ? poll.selected.filter((item) => item !== id)
        : [...poll.selected, id]
      : [id];
    if (!selected.length) return;
    setBusy(true);
    try {
      await marmot.vote(group, row.sourceId, selected);
    } catch (reason) {
      dialog.show({ title: error(reason), tone: "error" });
    } finally {
      setBusy(false);
    }
  }
  return (
    <View style={[styles.card, { borderColor: colors.line }]}>
      <Ink kind="label" style={styles.questionText}>
        {poll.question}
      </Ink>
      <View style={styles.optionsColumn}>
        {poll.options.map((option) => {
          const isSelected = poll.selected.includes(option.id);
          const pct =
            totalVotes > 0 ? Math.round((option.votes / totalVotes) * 100) : 0;
          return (
            <Pressable
              key={option.id}
              disabled={!poll.open || !row.sourceId || busy || !canSend()}
              onPress={() => void vote(option.id)}
              style={[
                styles.pollOptionCard,
                {
                  borderColor: isSelected ? colors.accent : colors.line,
                  backgroundColor: colors.recessed,
                },
              ]}
            >
              {showResults && (
                <View
                  pointerEvents="none"
                  style={[
                    styles.progressFill,
                    {
                      width: `${pct}%`,
                      backgroundColor: isSelected
                        ? colors.accent
                        : colors.selected,
                      opacity: 0.22,
                    },
                  ]}
                />
              )}
              <View style={styles.pollOptionContent}>
                <View style={styles.pollOptionLeft}>
                  {isSelected && (
                    <Icon name="checkCircle" size={16} color={colors.accent} />
                  )}
                  <Ink style={styles.pollOptionLabel}>{option.name}</Ink>
                </View>
                <Ink kind="caption" style={styles.pollPercent}>
                  {showResults ? `${pct}% (${option.votes})` : String(option.votes)}
                </Ink>
              </View>
            </Pressable>
          );
        })}
      </View>
      <Ink kind="caption">
        {!poll.open
          ? t("messages:marmot.pollClosed")
          : t("messages:marmot.pollVotesCount", { count: totalVotes })}
      </Ink>
    </View>
  );
}

const styles = StyleSheet.create({
  scrollContent: {
    gap: space.sm,
    paddingBottom: space.xl,
  },
  modeRow: {
    flexDirection: "row",
    gap: space.xs,
  },
  modeButton: {
    flex: 1,
  },
  sectionHeader: {
    flexDirection: "row",
    justifyContent: "space-between",
    alignItems: "center",
    marginTop: space.xs,
  },
  optionsList: {
    gap: space.xs,
  },
  optionRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: space.xs,
  },
  optionInput: {
    flex: 1,
  },
  radioButton: {
    width: 24,
    height: 24,
    borderRadius: 12,
    borderWidth: 2,
    alignItems: "center",
    justifyContent: "center",
  },
  chipsRow: {
    flexDirection: "row",
    flexWrap: "wrap",
    gap: space.xs,
  },
  footerActions: {
    gap: space.xs,
    marginTop: space.sm,
  },
  card: {
    padding: space.sm,
    gap: space.xs,
    borderRadius: radius.md,
    borderWidth: StyleSheet.hairlineWidth,
    minWidth: 220,
  },
  badgeRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
  },
  questionText: {
    marginBottom: 2,
  },
  optionsColumn: {
    gap: 6,
  },
  pollOptionCard: {
    borderRadius: radius.sm,
    borderWidth: 1,
    overflow: "hidden",
    paddingHorizontal: space.sm,
    paddingVertical: space.xs,
  },
  progressFill: {
    ...StyleSheet.absoluteFillObject,
    right: undefined,
  },
  pollOptionContent: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: space.xs,
  },
  pollOptionLeft: {
    flex: 1,
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
  },
  pollOptionLabel: {
    flexShrink: 1,
  },
  pollPercent: {
    fontVariant: ["tabular-nums"],
  },
  votersLine: {
    marginTop: 2,
    opacity: 0.85,
  },
  explanationBox: {
    flexDirection: "row",
    alignItems: "flex-start",
    gap: 6,
    padding: space.xs,
    borderRadius: radius.sm,
    borderWidth: StyleSheet.hairlineWidth,
  },
  explanationText: {
    flex: 1,
  },
  pollFooter: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    marginTop: 2,
  },
});
