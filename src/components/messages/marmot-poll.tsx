import { useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { View } from "react-native";
import { GlassInput } from "@/components/glassyui/glass-input";
import { DialogModal, useDialog } from "@/components/ui/dialog";
import { PreferenceToggle } from "@/components/ui/list-group";
import { Action, Ink, Screen } from "@/components/ui/kit";
import type { MarmotMessage } from "@/core/marmot/native";
import type { OutgoingInput } from "@/core/marmot/outgoing-types";
import { nextSelection, pollDraft } from "@/core/marmot/polls";
import { formatDateTime } from "@/i18n/format";
import { useChatClock } from "./chat-mute";
import { resolveLanguage, namespaces } from "@/i18n";
import { useLocal } from "@/services/local-context";
import { space } from "@/theme";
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
  return (
    <DialogModal
      animationType="slide"
      presentationStyle="pageSheet"
      onRequestClose={props.cancel}
    >
      <MarmotPollComposerContent {...props} />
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
}: ComposerProps) {
  const { t } = useTranslation(namespaces);
  const error = useMarmotError();
  const dialog = useDialog();
  const { outgoingMessages } = useLocal();
  const [question, setQuestion] = useState("");
  const [options, setOptions] = useState("");
  const [hours, setHours] = useState("");
  const [multiple, setMultiple] = useState(false);
  const [working, setWorking] = useState(false);
  const sending = useRef(false);
  const draft = pollDraft(question, options, hours);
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
    <>
      <Screen>
        <Ink kind="title">{t("messages:marmot.newPoll")}</Ink>
        <Ink muted kind="description">
          {t("messages:marmot.pollPrivacy")}
        </Ink>
        <GlassInput
          label={t("messages:marmot.pollQuestion")}
          value={question}
          onChangeText={setQuestion}
          maxLength={1024}
        />
        <GlassInput
          label={t("messages:marmot.pollOptions")}
          value={options}
          onChangeText={setOptions}
          multiline
          maxLength={2570}
        />
        <GlassInput
          label={t("messages:marmot.pollExpires")}
          value={hours}
          onChangeText={setHours}
          keyboardType="number-pad"
          maxLength={3}
        />
        <PreferenceToggle
          title={t("messages:marmot.pollMultiple")}
          value={multiple}
          onChange={setMultiple}
        />
        {draft.error && (
          <Ink kind="description" accessibilityLiveRegion="polite">
            {t(`messages:marmot.${draft.error}`)}
          </Ink>
        )}
        <Action
          onPress={() => void create()}
          disabled={working || !draft.ready || !canSend()}
        >
          {t("messages:marmot.newPoll")}
        </Action>
        <Action variant="ghost" onPress={cancel} disabled={working}>
          {t("common:cancel")}
        </Action>
      </Screen>
    </>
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
    <View style={{ padding: space.sm, gap: space.xs }}>
      <Ink>{poll.question}</Ink>
      {poll.options.map((option) => (
        <Action
          key={option.id}
          size="sm"
          variant={poll.selected.includes(option.id) ? "prominent" : "soft"}
          accessibilityRole={poll.multiple ? "checkbox" : "radio"}
          accessibilityState={{
            checked: poll.selected.includes(option.id),
            disabled: !enabled,
          }}
          disabled={!enabled}
          onPress={() =>
            void vote(nextSelection(poll.selected, option.id, poll.multiple))
          }
        >
          {option.name} · {option.votes}
        </Action>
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
