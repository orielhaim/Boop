import { useEffect, useState } from "react";
import { TextInput, View } from "react-native";
import { StyleSheet } from "react-native-unistyles";
import { ActionMenu } from "@/components/ui/action-menu";
import { ScreenHeader } from "@/components/navigation/screen-header";
import {
  ListGroup,
  ListRow,
  PreferenceToggle,
  SettingsDescription,
} from "@/components/ui/list-group";
import { Action, Icon, Screen } from "@/components/ui/kit";
import { SettingsMenuRow } from "@/components/settings/menu-row";
import { useDialog } from "@/components/ui/dialog";
import {
  socialAction,
  type SocialModerationSettings,
  type SocialModerationUpdate,
} from "@/core/social/mutations";
import { useSocialSession } from "@/components/social/use-window";
import { useTranslation } from "react-i18next";
import { useTheme } from "@/theme";

type ModerationListKey =
  "muted_authors" | "muted_words" | "muted_hashtags" | "hidden_events";
type LoadedSettings =
  | {
      generation: string;
      status: "ready";
      settings: SocialModerationSettings;
    }
  | { generation: string; status: "unavailable" };

function ModerationListEditor({
  title,
  placeholder,
  values,
  onAdd,
  onRemove,
}: {
  title: string;
  placeholder: string;
  values: string[];
  onAdd: (value: string) => Promise<boolean>;
  onRemove: (value: string) => Promise<boolean>;
}) {
  const { t } = useTranslation("social");
  const { colors } = useTheme();
  const [input, setInput] = useState("");
  const [busy, setBusy] = useState(false);
  async function add() {
    const value = input.trim();
    if (!value || busy) return;
    setBusy(true);
    try {
      if (await onAdd(value)) setInput("");
    } finally {
      setBusy(false);
    }
  }
  return (
    <ListGroup title={title}>
      <View style={styles.entry}>
        <TextInput
          value={input}
          onChangeText={setInput}
          placeholder={placeholder}
          placeholderTextColor={colors.muted}
          autoCapitalize="none"
          autoCorrect={false}
          accessibilityLabel={placeholder}
          style={[styles.input, { color: colors.text }]}
          onSubmitEditing={() => void add()}
          returnKeyType="done"
        />
        <Action disabled={!input.trim() || busy} onPress={() => void add()}>
          {t("moderation.add")}
        </Action>
      </View>
      {values.map((value) => (
        <ListRow
          key={value}
          title={value}
          detailLines={1}
          showChevron={false}
          trailing={
            <ActionMenu
              label={t("moderation.removeItem", { value })}
              actions={[{ id: "remove", title: t("moderation.remove") }]}
              onSelect={() => void onRemove(value)}
            >
              <View style={styles.removeButton}>
                <Icon name="close" size={17} color={colors.muted} />
              </View>
            </ActionMenu>
          }
        />
      ))}
    </ListGroup>
  );
}

export default function SocialModerationSettingsScreen() {
  const { t } = useTranslation("social");
  const dialog = useDialog();
  const { session } = useSocialSession();
  const [loaded, setLoaded] = useState<LoadedSettings>();
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    if (!session) return;
    let current = true;
    void socialAction(session, { kind: "moderation_settings" })
      .then((value) => {
        if (current)
          setLoaded({
            generation: session.generation,
            status: "ready",
            settings: value,
          });
      })
      .catch(() => {
        if (current)
          setLoaded({ generation: session.generation, status: "unavailable" });
      });
    return () => {
      current = false;
    };
  }, [attempt, session]);
  const currentLoad =
    session && loaded?.generation === session.generation ? loaded : undefined;
  const settings =
    currentLoad?.status === "ready" ? currentLoad.settings : undefined;
  const failed = currentLoad?.status === "unavailable";

  async function update(change: SocialModerationUpdate) {
    if (!session) return false;
    try {
      await socialAction(session, {
        kind: "moderation_update",
        change,
      });
      setLoaded({
        generation: session.generation,
        status: "ready",
        settings: await socialAction(session, { kind: "moderation_settings" }),
      });
      return true;
    } catch {
      await dialog.show({ title: t("moderation.saveFailed"), tone: "error" });
      return false;
    }
  }

  async function changeList(
    list: ModerationListKey,
    value: string,
    present: boolean,
  ) {
    return update({ kind: "list_entry", list, value, present });
  }

  if (!session || !settings)
    return (
      <Screen navigationHeader={<ScreenHeader title={t("moderation.title")} />}>
        <SettingsDescription>
          {failed ? t("moderation.unavailable") : t("moderation.loading")}
        </SettingsDescription>
        {failed && (
          <ListGroup>
            <ListRow
              title={t("retry")}
              icon="refresh"
              onPress={() => setAttempt((value) => value + 1)}
            />
          </ListGroup>
        )}
      </Screen>
    );

  return (
    <Screen navigationHeader={<ScreenHeader title={t("moderation.title")} />}>
      <SettingsDescription>{t("moderation.help")}</SettingsDescription>
      <ModerationListEditor
        title={t("moderation.mutedAuthors")}
        placeholder={t("moderation.authorPlaceholder")}
        values={settings.muted_authors}
        onAdd={(value) => changeList("muted_authors", value, true)}
        onRemove={(value) => changeList("muted_authors", value, false)}
      />
      <ModerationListEditor
        title={t("moderation.mutedWords")}
        placeholder={t("moderation.wordPlaceholder")}
        values={settings.muted_words}
        onAdd={(value) => changeList("muted_words", value, true)}
        onRemove={(value) => changeList("muted_words", value, false)}
      />
      <ModerationListEditor
        title={t("moderation.mutedHashtags")}
        placeholder={t("moderation.hashtagPlaceholder")}
        values={settings.muted_hashtags}
        onAdd={(value) => changeList("muted_hashtags", value, true)}
        onRemove={(value) => changeList("muted_hashtags", value, false)}
      />
      <ModerationListEditor
        title={t("moderation.hiddenEvents")}
        placeholder={t("moderation.eventPlaceholder")}
        values={settings.hidden_events}
        onAdd={(value) => changeList("hidden_events", value, true)}
        onRemove={(value) => changeList("hidden_events", value, false)}
      />
      <ListGroup>
        <SettingsMenuRow
          title={t("moderation.sensitiveMedia")}
          value={settings.sensitive_media}
          options={[
            { value: "Show", label: t("moderation.sensitive_show") },
            { value: "Warn", label: t("moderation.sensitive_warn") },
            { value: "Hide", label: t("moderation.sensitive_hide") },
          ]}
          onChange={(value) =>
            void update({ kind: "sensitive_media", policy: value })
          }
        />
        <PreferenceToggle
          title={t("moderation.filterSpam")}
          value={settings.filter_spam}
          onChange={(enabled) => void update({ kind: "filter_spam", enabled })}
        />
        <SettingsMenuRow
          title={t("moderation.socialDistance")}
          value={settings.max_social_distance?.toString() ?? "all"}
          options={[
            { value: "all", label: t("moderation.distance_all") },
            { value: "1", label: t("moderation.distance_1") },
            { value: "2", label: t("moderation.distance_2") },
          ]}
          onChange={(value) =>
            void update({
              kind: "social_distance",
              maximum: value === "1" ? 1 : value === "2" ? 2 : null,
            })
          }
        />
      </ListGroup>
    </Screen>
  );
}

const styles = StyleSheet.create((theme) => ({
  entry: {
    minHeight: 56,
    flexDirection: "row",
    alignItems: "center",
    gap: theme.space.sm,
    paddingHorizontal: theme.space.md,
  },
  input: {
    ...theme.type.control,
    minHeight: 44,
    flex: 1,
    paddingHorizontal: theme.space.sm,
  },
  removeButton: {
    minWidth: 44,
    minHeight: 44,
    alignItems: "center",
    justifyContent: "center",
  },
}));
