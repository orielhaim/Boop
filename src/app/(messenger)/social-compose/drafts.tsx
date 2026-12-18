import { LegendList } from "@legendapp/list/react-native";
import { useIsFocused, router } from "expo-router";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Pressable, View } from "react-native";
import { StyleSheet } from "react-native-unistyles";
import { useTranslation } from "react-i18next";
import {
  GlassSegmentedControl,
  GlassSegmentedControlItem,
} from "@/components/glassyui/glass-segmented-control";
import {
  Action,
  Card,
  Empty,
  Icon,
  IconButton,
  type IconName,
  Ink,
  Screen,
  tapFeedback,
} from "@/components/ui/kit";
import { LoadingSkeleton } from "@/components/ui/loading-skeleton";
import { useDialog } from "@/components/ui/dialog";
import { ScreenHeader } from "@/components/navigation/screen-header";
import { SocialEmptyState } from "@/components/social/empty-state";
import { useSocialNavigation } from "@/components/social/navigation";
import { useResumeReply } from "@/components/social/reply";
import { socialAction, type SocialDraftPreview } from "@/core/social/mutations";
import { useSocialSession } from "@/components/social/use-window";
import { useLocal } from "@/services/local-context";
import { radius, space, useTheme } from "@/theme";

const icons = {
  post: "edit",
  reply: "reply",
  private_reply: "timedLock",
  quote: "quote",
  article: "documentFile",
  poll: "poll",
} as const satisfies Record<SocialDraftPreview["kind"], IconName>;
const keyForDraft = (draft: SocialDraftPreview) => draft.id;

export default function SocialDraftsRoute() {
  const state = useSocialSession();
  return <Drafts key={state.session?.generation ?? state.status} {...state} />;
}

function Drafts({ session, status }: ReturnType<typeof useSocialSession>) {
  const { t, i18n } = useTranslation("social");
  const { colors } = useTheme();
  const dialog = useDialog();
  const { social } = useLocal();
  const navigation = useSocialNavigation();
  const resumeReply = useResumeReply();
  const focused = useIsFocused();
  const [drafts, setDrafts] = useState<SocialDraftPreview[]>();
  const [failed, setFailed] = useState(status === "failed");
  const [published, setPublished] = useState(false);
  const reading = useRef<AbortController>(undefined);
  const formatter = useMemo(
    () =>
      new Intl.DateTimeFormat(i18n.resolvedLanguage, {
        dateStyle: "medium",
        timeStyle: "short",
      }),
    [i18n.resolvedLanguage],
  );

  const refresh = useCallback(() => {
    if (!focused) return;
    if (!session) {
      if (status === "failed") void social.sync();
      return;
    }
    reading.current?.abort();
    const controller = new AbortController();
    reading.current = controller;
    void socialAction(session, { kind: "drafts" }, controller.signal)
      .then((items) => {
        if (controller.signal.aborted) return;
        setDrafts(items);
        setFailed(false);
      })
      .catch(() => {
        if (!controller.signal.aborted) setFailed(true);
      });
  }, [focused, session, social, status]);

  useEffect(() => {
    if (!focused || !session) return;
    refresh();
    return () => reading.current?.abort();
  }, [focused, refresh, session]);

  const discard = useCallback(
    (draft: SocialDraftPreview) => {
      if (!session) return;
      const copy = Boolean(draft.published_event);
      void dialog.show({
        title: t(copy ? "composer.removeCopyTitle" : "composer.discardTitle"),
        message: t(
          copy
            ? draft.kind === "private_reply"
              ? "composer.privateCopyDetail"
              : "composer.removeCopyDetail"
            : "composer.discardDetail",
        ),
        actions: [
          { label: t("cancel"), tone: "cancel" },
          {
            label: t(copy ? "composer.removeCopy" : "composer.discard"),
            tone: "danger",
            run: async (signal) => {
              await socialAction(
                session,
                {
                  kind: "discard_draft",
                  id: draft.id,
                  revision: draft.revision,
                },
                signal,
              );
              if (signal.aborted) return;
              reading.current?.abort();
              setDrafts((current) =>
                current?.filter((item) => item.id !== draft.id),
              );
            },
          },
        ],
      });
    },
    [dialog, session, t],
  );

  const renderItem = useCallback(
    ({ item }: { item: SocialDraftPreview }) => (
      <Card style={styles.card}>
        <Pressable
          accessibilityRole="button"
          style={({ pressed }) => [styles.open, pressed && styles.pressed]}
          onPress={() => {
            tapFeedback();
            if (item.published_event)
              navigation.onTarget({ kind: "event", id: item.published_event });
            else if (item.kind === "reply" || item.kind === "private_reply")
              resumeReply(item, refresh);
            else
              router.push({
                pathname: "/social-compose",
                params: { draft: item.id },
              });
          }}
        >
          <View style={styles.metadata}>
            <Icon name={icons[item.kind]} size={17} color={colors.accent} />
            <Ink kind="label" numberOfLines={1} style={styles.badge}>
              {t(`composer.${item.kind}`)}
            </Ink>
            {item.attachments ? (
              <View style={styles.metadata}>
                <Icon name="media" size={15} color={colors.muted} />
                <Ink kind="caption" muted>
                  {item.attachments}
                </Ink>
              </View>
            ) : null}
          </View>
          {item.kind !== "private_reply" ? (
            <Ink numberOfLines={3}>
              {item.preview ||
                t(
                  item.attachments ? "composer.mediaOnly" : "composer.untitled",
                )}
            </Ink>
          ) : null}
          <Ink kind="caption" muted>
            {formatter.format(item.updated_at * 1000)}
          </Ink>
        </Pressable>
        <IconButton
          icon="trash"
          tone="plain"
          iconColor={colors.muted}
          label={t(
            item.published_event ? "composer.removeCopy" : "composer.discard",
          )}
          onPress={() => discard(item)}
        />
      </Card>
    ),
    [colors, discard, formatter, navigation, refresh, resumeReply, t],
  );
  const hasPublished = Boolean(drafts?.some((item) => item.published_event));
  const showPublished = published && hasPublished;
  const data = useMemo(
    () =>
      drafts?.filter(
        (item) => Boolean(item.published_event) === showPublished,
      ) ?? [],
    [drafts, showPublished],
  );
  const create = () => router.push("/social-compose");
  return (
    <Screen
      scroll={false}
      navigationHeader={
        <ScreenHeader
          title={t("composer.drafts")}
          action={
            <IconButton
              icon="add"
              label={t("composer.title")}
              onPress={create}
            />
          }
        />
      }
    >
      {hasPublished ? (
        <View style={styles.tabs}>
          <GlassSegmentedControl
            value={showPublished ? "published" : "drafts"}
            onValueChange={(value) => {
              tapFeedback();
              setPublished(value === "published");
            }}
          >
            <GlassSegmentedControlItem value="drafts">
              {t("composer.drafts")}
            </GlassSegmentedControlItem>
            <GlassSegmentedControlItem value="published">
              {t("composer.published")}
            </GlassSegmentedControlItem>
          </GlassSegmentedControl>
        </View>
      ) : null}
      <LegendList
        data={data}
        dataKey={showPublished ? "published" : "drafts"}
        keyExtractor={keyForDraft}
        renderItem={renderItem}
        recycleItems
        estimatedItemSize={125}
        contentContainerStyle={styles.page}
        ListHeaderComponent={
          data.length ? (
            <Ink style={styles.intro} kind="caption" muted>
              {t(
                showPublished
                  ? "composer.localCopies"
                  : "composer.publicDrafts",
              )}
            </Ink>
          ) : null
        }
        ListEmptyComponent={
          failed ? (
            <Empty
              icon="warning"
              title={t("composer.loadFailed")}
              detail={t("composer.retryLoad")}
            >
              <Action variant="soft" onPress={refresh}>
                {t("composer.retryLoadAction")}
              </Action>
            </Empty>
          ) : !drafts ? (
            <LoadingSkeleton label={t("composer.loading")} layout="posts" />
          ) : (
            <SocialEmptyState scene="drafts">
              <Action onPress={create}>{t("composer.title")}</Action>
            </SocialEmptyState>
          )
        }
        ListFooterComponent={
          failed && data.length ? (
            <Action variant="soft" onPress={refresh}>
              {t("composer.retryLoadAction")}
            </Action>
          ) : null
        }
      />
    </Screen>
  );
}

const styles = StyleSheet.create(({ colors }) => ({
  page: { paddingHorizontal: space.lg, paddingBottom: space.xl },
  tabs: { paddingHorizontal: space.lg, paddingVertical: space.sm },
  intro: { paddingVertical: space.md, paddingHorizontal: space.xs },
  card: {
    marginBottom: space.sm,
    flexDirection: "row",
    alignItems: "center",
    paddingEnd: space.sm,
  },
  open: {
    flex: 1,
    gap: space.sm,
    padding: space.lg,
    borderRadius: radius.group,
  },
  pressed: { backgroundColor: colors.pressed },
  metadata: { flexDirection: "row", alignItems: "center", gap: space.xs },
  badge: { color: colors.accent, flex: 1 },
}));
