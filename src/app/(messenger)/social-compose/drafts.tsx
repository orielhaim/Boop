import { useIsFocused, router } from "expo-router";
import { useCallback, useEffect, useState } from "react";
import { Pressable, View } from "react-native";
import { StyleSheet } from "react-native-unistyles";
import { useTranslation } from "react-i18next";
import {
  Action,
  Card,
  Empty,
  IconButton,
  Ink,
  Screen,
} from "@/components/ui/kit";
import { useDialog } from "@/components/ui/dialog";
import { ScreenHeader } from "@/components/navigation/screen-header";
import { SocialEmptyState } from "@/components/social/empty-state";
import { socialAction, type SocialDraft } from "@/core/social/mutations";
import { useSocialSession } from "@/components/social/use-window";
import { space, useTheme } from "@/theme";

function draftTitle(draft: SocialDraft, t: (key: string) => string) {
  switch (draft.content.kind) {
    case "post":
      return draft.content.post.text || t("composer.post");
    case "reply":
      return draft.content.post.text || t("composer.reply");
    case "quote":
      return draft.content.post.text || t("composer.quote");
    case "poll":
      return draft.content.poll.question || t("composer.poll");
    case "article":
      return draft.content.article.title || t("composer.article");
  }
}

function draftMode(draft: SocialDraft) {
  switch (draft.content.kind) {
    case "post":
      return "post";
    case "reply":
      return "reply";
    case "quote":
      return "quote";
    case "poll":
      return "poll";
    case "article":
      return "article";
  }
}

export default function SocialDraftsRoute() {
  const { session, status } = useSocialSession();
  const { t } = useTranslation("social");
  const { colors } = useTheme();
  const dialog = useDialog();
  const focused = useIsFocused();
  const [drafts, setDrafts] = useState<SocialDraft[]>([]);
  const [loading, setLoading] = useState(true);
  const [failed, setFailed] = useState(false);

  const refresh = useCallback(async () => {
    if (!session || status !== "active") {
      setDrafts([]);
      setLoading(status !== "failed");
      setFailed(status === "failed");
      return;
    }
    setLoading(true);
    setFailed(false);
    try {
      setDrafts(await socialAction(session, { kind: "drafts" }));
    } catch {
      setFailed(true);
    } finally {
      setLoading(false);
    }
  }, [session, status]);

  useEffect(() => {
    if (!focused) return;
    const start = setTimeout(() => void refresh(), 0);
    return () => clearTimeout(start);
  }, [focused, refresh]);

  async function discard(draft: SocialDraft) {
    const result = await dialog.show({
      title: t("composer.discardTitle"),
      message: t("composer.discardDetail"),
      actions: [
        { label: t("composer.keep"), tone: "cancel" },
        {
          label: t("composer.discard"),
          tone: "danger",
          onSelect: async () => {
            if (!session) return;
            try {
              await socialAction(session, {
                kind: "discard_draft",
                id: draft.id,
                revision: draft.revision,
              });
              setDrafts((current) =>
                current.filter((item) => item.id !== draft.id),
              );
            } catch {
              setFailed(true);
            }
          },
        },
      ],
    });
    void result;
  }

  return (
    <Screen
      topInset
      navigationHeader={
        <ScreenHeader
          title={t("composer.drafts")}
          action={
            <IconButton
              icon="add"
              label={t("composer.title")}
              onPress={() => router.push("/social-compose")}
            />
          }
        />
      }
    >
      <View style={styles.page}>
        <Ink kind="caption" muted>
          {t("composer.publicDrafts")}
        </Ink>
        {loading ? (
          <Card>
            <Ink muted>{t("composer.loading")}</Ink>
          </Card>
        ) : failed ? (
          <Empty
            icon="warning"
            title={t("composer.loadFailed")}
            detail={t("composer.retryLoad")}
          >
            <Action variant="soft" onPress={() => void refresh()}>
              {t("composer.retryLoadAction")}
            </Action>
          </Empty>
        ) : drafts.length === 0 ? (
          <SocialEmptyState scene="drafts">
            <Action onPress={() => router.push("/social-compose")}>
              {t("composer.title")}
            </Action>
          </SocialEmptyState>
        ) : (
          drafts.map((draft) => (
            <Card key={draft.id} style={styles.draftCard}>
              <Pressable
                accessibilityRole="button"
                onPress={() =>
                  router.push({
                    pathname: "/social-compose",
                    params: { draft: draft.id },
                  })
                }
                style={styles.open}
              >
                <View style={styles.modeTag}>
                  <Ink kind="caption" style={{ color: colors.accent }}>
                    {t(`composer.${draftMode(draft)}`)}
                  </Ink>
                </View>
                <Ink kind="label" numberOfLines={3}>
                  {draftTitle(draft, t)}
                </Ink>
                <Ink kind="caption" muted>
                  {new Intl.DateTimeFormat(undefined, {
                    dateStyle: "medium",
                    timeStyle: "short",
                  }).format(draft.updated_at * 1000)}
                </Ink>
              </Pressable>
              <IconButton
                icon="trash"
                label={t("composer.discard")}
                tone="plain"
                onPress={() => void discard(draft)}
              />
            </Card>
          ))
        )}
        {failed && !loading && drafts.length > 0 ? (
          <Ink accessibilityRole="alert" style={{ color: colors.danger }}>
            {t("composer.discardFailed")}
          </Ink>
        ) : null}
      </View>
    </Screen>
  );
}

const styles = StyleSheet.create(({ colors }) => ({
  page: { padding: space.lg, gap: space.md },
  draftCard: { flexDirection: "row", alignItems: "center", gap: space.sm },
  open: { flex: 1, gap: space.xs, minHeight: 72, justifyContent: "center" },
  modeTag: {
    alignSelf: "flex-start",
    paddingHorizontal: space.sm,
    paddingVertical: 2,
    borderRadius: 8,
    backgroundColor: colors.selected,
  },
}));
