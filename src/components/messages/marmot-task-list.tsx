import { randomUUID } from "expo-crypto";
import { useEffect, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { Pressable, ScrollView, View } from "react-native";
import { StyleSheet } from "react-native-unistyles";
import { GlassInput } from "@/components/glassyui/glass-input";
import { DialogModal, useDialog } from "@/components/ui/dialog";
import { Action, Icon, Ink, Screen } from "@/components/ui/kit";
import { ListGroup, PreferenceToggle } from "@/components/ui/list-group";
import {
  cancelAppReminder,
  scheduleAppReminder,
} from "@/core/messaging/special-messages/reminders";
import {
  encodeTaskListAdd,
  encodeTaskListCreate,
  encodeTaskListDelete,
  encodeTaskListToggle,
  type TaskListState,
} from "@/core/messaging/special-messages/task-list";
import { namespaces } from "@/i18n";
import { radius, space, useTheme } from "@/theme";
import { useMarmotError } from "./use-marmot-error";

type TaskDraft = { id: string; text: string; remindMinutes: number };

const reminderPresets = [
  { key: "none", minutes: 0 },
  { key: "5m", minutes: 5 },
  { key: "15m", minutes: 15 },
  { key: "1h", minutes: 60 },
  { key: "24h", minutes: 1440 },
] as const;

export function MarmotTaskListComposer({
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
      <MarmotTaskListComposerContent
        cancel={cancel}
        canSend={canSend}
        onSend={onSend}
      />
    </DialogModal>
  );
}

function MarmotTaskListComposerContent({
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

  const [title, setTitle] = useState("");
  const [items, setItems] = useState<TaskDraft[]>(() => [
    { id: "task-1", text: "", remindMinutes: 0 },
    { id: "task-2", text: "", remindMinutes: 0 },
  ]);
  const [othersCanAdd, setOthersCanAdd] = useState(true);
  const [othersCanMark, setOthersCanMark] = useState(true);
  const [working, setWorking] = useState(false);

  const normalizedItems = useMemo(
    () =>
      items
        .map((item) => ({
          id: item.id,
          text: item.text.trim(),
          done: false,
          dueAt:
            item.remindMinutes > 0
              ? Math.floor(Date.now() / 1_000) + item.remindMinutes * 60
              : null,
        }))
        .filter((item) => item.text.length > 0),
    [items],
  );

  const valid =
    Boolean(title.trim()) &&
    normalizedItems.length >= 1 &&
    normalizedItems.length <= 30;

  function updateItem(id: string, text: string) {
    setItems((prev) => prev.map((o) => (o.id === id ? { ...o, text } : o)));
  }

  function cycleItemReminder(id: string) {
    setItems((prev) =>
      prev.map((o) => {
        if (o.id !== id) return o;
        const idx = reminderPresets.findIndex(
          (p) => p.minutes === o.remindMinutes,
        );
        const next = reminderPresets[(idx + 1) % reminderPresets.length];
        return { ...o, remindMinutes: next.minutes };
      }),
    );
  }

  function addItem() {
    if (items.length >= 30) return;
    setItems((prev) => [
      ...prev,
      {
        id: `task-${Date.now()}-${prev.length + 1}`,
        text: "",
        remindMinutes: 0,
      },
    ]);
  }

  function removeItem(id: string) {
    if (items.length <= 1) return;
    setItems((prev) => prev.filter((o) => o.id !== id));
  }

  async function create() {
    if (working || !canSend() || !valid) return;
    const payload = encodeTaskListCreate({
      id: randomUUID(),
      title: title.trim(),
      items: normalizedItems,
      othersCanAdd,
      othersCanMark,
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
        <Ink kind="title">{t("messages:marmot.newTaskList")}</Ink>

        <GlassInput
          label={t("messages:marmot.taskListTitle")}
          value={title}
          onChangeText={setTitle}
          maxLength={200}
        />

        <Ink kind="label">{t("messages:marmot.taskListItems")}</Ink>

        <View style={styles.itemsList}>
          {items.map((item, index) => {
            const preset =
              reminderPresets.find((p) => p.minutes === item.remindMinutes) ??
              reminderPresets[0];
            return (
              <View key={item.id} style={styles.itemRow}>
                <View style={styles.itemInput}>
                  <GlassInput
                    label={`${t("messages:marmot.taskItemLabel")} ${index + 1}`}
                    value={item.text}
                    onChangeText={(text) => updateItem(item.id, text)}
                    maxLength={200}
                  />
                </View>
                <Action
                  size="sm"
                  variant={item.remindMinutes > 0 ? "prominent" : "soft"}
                  accessibilityLabel={t("messages:marmot.taskScheduleReminder")}
                  onPress={() => cycleItemReminder(item.id)}
                >
                  <Icon
                    name="bell"
                    size={14}
                    color={
                      item.remindMinutes > 0 ? colors.onAccent : colors.muted
                    }
                  />
                  {item.remindMinutes > 0 &&
                    t(`messages:marmot.pollDuration.${preset.key}`)}
                </Action>
                {items.length > 1 && (
                  <Action
                    size="sm"
                    variant="ghost"
                    accessibilityLabel={t("common:remove")}
                    onPress={() => removeItem(item.id)}
                  >
                    <Icon name="close" size={16} color={colors.muted} />
                  </Action>
                )}
              </View>
            );
          })}
          {items.length < 30 && (
            <Action size="sm" variant="soft" onPress={addItem}>
              <Icon name="add" size={16} color={colors.accent} />
              {t("messages:marmot.taskAddItem")}
            </Action>
          )}
        </View>

        <ListGroup title={t("messages:marmot.taskListPermissions")}>
          <PreferenceToggle
            title={t("messages:marmot.taskOthersCanMark")}
            value={othersCanMark}
            onChange={setOthersCanMark}
          />
          <PreferenceToggle
            title={t("messages:marmot.taskOthersCanAdd")}
            value={othersCanAdd}
            onChange={setOthersCanAdd}
          />
        </ListGroup>

        <View style={styles.footerActions}>
          <Action
            onPress={() => void create()}
            disabled={working || !valid || !canSend()}
          >
            {t("messages:marmot.sendTaskList")}
          </Action>
          <Action variant="ghost" onPress={cancel} disabled={working}>
            {t("common:cancel")}
          </Action>
        </View>
      </ScrollView>
    </Screen>
  );
}

export function MarmotTaskList({
  list,
  selfKey,
  canSend,
  onSendSpecial,
}: {
  list: TaskListState;
  selfKey: string;
  canSend: () => boolean;
  onSendSpecial: (body: string, reply: string) => Promise<unknown>;
}) {
  const { t } = useTranslation(namespaces);
  const { colors } = useTheme();
  const error = useMarmotError();
  const dialog = useDialog();
  const [busy, setBusy] = useState(false);
  const [draftTask, setDraftTask] = useState("");
  const [draftMinutes, setDraftMinutes] = useState(0);
  const [adding, setAdding] = useState(false);

  useEffect(() => {
    const activeIds: string[] = [];
    for (const item of list.items) {
      const reminderId = `task:${list.listId}:${item.id}`;
      if (!item.done && item.dueAt && item.dueAt * 1_000 > Date.now()) {
        activeIds.push(reminderId);
        scheduleAppReminder(
          {
            id: reminderId,
            title: list.title,
            body: item.text,
            triggerAtSec: item.dueAt,
          },
          (triggered) => {
            dialog.show({
              title: triggered.title,
              message: triggered.body,
              tone: "info",
            });
          },
        );
      } else {
        cancelAppReminder(reminderId);
      }
    }
    return () => {
      for (const id of activeIds) cancelAppReminder(id);
    };
  }, [dialog, list.items, list.listId, list.title]);

  const isCreator = list.creator === selfKey;
  const canMark = isCreator || list.othersCanMark;
  const canAdd = (isCreator || list.othersCanAdd) && list.items.length < 30;
  const pct =
    list.totalCount > 0
      ? Math.round((list.doneCount / list.totalCount) * 100)
      : 0;

  async function toggle(itemId: string, done: boolean) {
    if (!canMark || !canSend() || busy) return;
    setBusy(true);
    try {
      await onSendSpecial(
        encodeTaskListToggle(list.listId, itemId, done),
        list.messageId,
      );
    } catch (reason) {
      dialog.show({ title: error(reason), tone: "error" });
    } finally {
      setBusy(false);
    }
  }

  async function addTask() {
    const text = draftTask.trim();
    if (!canAdd || !text || !canSend() || busy) return;
    const dueAt =
      draftMinutes > 0 ? Math.floor(Date.now() / 1_000) + draftMinutes * 60 : null;
    setBusy(true);
    try {
      await onSendSpecial(
        encodeTaskListAdd(list.listId, randomUUID().slice(0, 12), text, dueAt),
        list.messageId,
      );
      setDraftTask("");
      setDraftMinutes(0);
      setAdding(false);
    } catch (reason) {
      dialog.show({ title: error(reason), tone: "error" });
    } finally {
      setBusy(false);
    }
  }

  async function removeTask(itemId: string) {
    if (!canSend() || busy) return;
    setBusy(true);
    try {
      await onSendSpecial(
        encodeTaskListDelete(list.listId, itemId),
        list.messageId,
      );
    } catch (reason) {
      dialog.show({ title: error(reason), tone: "error" });
    } finally {
      setBusy(false);
    }
  }

  return (
    <View style={[styles.card, { borderColor: colors.line }]}>
      <View style={styles.cardHeader}>
        <View style={styles.badgeRow}>
          <Icon name="taskList" size={16} color={colors.accent} />
          <Ink kind="label" style={styles.titleText}>
            {list.title}
          </Ink>
        </View>
        <Ink kind="caption" style={styles.progressText}>
          {list.doneCount}/{list.totalCount}
        </Ink>
      </View>

      <View style={[styles.progressTrack, { backgroundColor: colors.recessed }]}>
        <View
          style={[
            styles.progressBar,
            {
              width: `${pct}%`,
              backgroundColor:
                list.doneCount === list.totalCount && list.totalCount > 0
                  ? colors.positive
                  : colors.accent,
            },
          ]}
        />
      </View>

      <View style={styles.tasksColumn}>
        {list.items.map((item) => {
          const canDelete = isCreator || item.addedBy === selfKey;
          return (
            <View key={item.id} style={styles.taskRow}>
              <Pressable
                accessibilityRole="checkbox"
                accessibilityState={{ checked: item.done }}
                disabled={!canMark || busy || !canSend()}
                onPress={() => void toggle(item.id, !item.done)}
                style={styles.taskRowMain}
              >
                <View
                  style={[
                    styles.checkbox,
                    {
                      borderColor: item.done ? colors.positive : colors.line,
                      backgroundColor: item.done
                        ? colors.positive
                        : "transparent",
                    },
                  ]}
                >
                  {item.done && (
                    <Icon name="check" size={13} color={colors.onAccent} />
                  )}
                </View>
                <Ink
                  style={[
                    styles.taskText,
                    item.done && {
                      textDecorationLine: "line-through",
                      opacity: 0.6,
                    },
                  ]}
                >
                  {item.text}
                </Ink>
                {item.dueAt && !item.done && (
                  <View style={styles.dueBadge}>
                    <Icon name="time" size={12} color={colors.accent} />
                    <Ink kind="caption">
                      {new Date(item.dueAt * 1_000).toLocaleTimeString([], {
                        hour: "2-digit",
                        minute: "2-digit",
                      })}
                    </Ink>
                  </View>
                )}
              </Pressable>
              {canDelete && canSend() && (
                <Pressable
                  accessibilityLabel={t("common:remove")}
                  disabled={busy}
                  onPress={() => void removeTask(item.id)}
                  hitSlop={8}
                >
                  <Icon name="close" size={14} color={colors.muted} />
                </Pressable>
              )}
            </View>
          );
        })}
      </View>

      {canAdd && canSend() && (
        adding ? (
          <View style={styles.inlineAddRow}>
            <View style={styles.itemInput}>
              <GlassInput
                label={t("messages:marmot.taskItemPlaceholder")}
                value={draftTask}
                onChangeText={setDraftTask}
                maxLength={200}
              />
            </View>
            <Action
              size="sm"
              disabled={busy || !draftTask.trim()}
              onPress={() => void addTask()}
            >
              {t("common:add")}
            </Action>
          </View>
        ) : (
          <Action
            size="sm"
            variant="ghost"
            onPress={() => setAdding(true)}
            disabled={busy}
          >
            <Icon name="add" size={15} color={colors.accent} />
            {t("messages:marmot.taskAddItem")}
          </Action>
        )
      )}
    </View>
  );
}

const styles = StyleSheet.create({
  scrollContent: {
    gap: space.sm,
    paddingBottom: space.xl,
  },
  itemsList: {
    gap: space.xs,
  },
  itemRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: space.xs,
  },
  itemInput: {
    flex: 1,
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
  cardHeader: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: space.xs,
  },
  badgeRow: {
    flex: 1,
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
  },
  titleText: {
    flexShrink: 1,
  },
  progressText: {
    fontVariant: ["tabular-nums"],
  },
  progressTrack: {
    height: 4,
    borderRadius: 2,
    overflow: "hidden",
  },
  progressBar: {
    height: "100%",
    borderRadius: 2,
  },
  tasksColumn: {
    gap: 6,
    marginTop: 2,
  },
  taskRow: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: space.xs,
  },
  taskRowMain: {
    flex: 1,
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
    paddingVertical: 2,
  },
  checkbox: {
    width: 20,
    height: 20,
    borderRadius: 6,
    borderWidth: 1.5,
    alignItems: "center",
    justifyContent: "center",
  },
  taskText: {
    flex: 1,
  },
  dueBadge: {
    flexDirection: "row",
    alignItems: "center",
    gap: 3,
  },
  inlineAddRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: space.xs,
    marginTop: 2,
  },
});
