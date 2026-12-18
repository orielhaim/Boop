import { memo } from "react";
import { Pressable, View } from "react-native";
import { useTranslation } from "react-i18next";
import { StyleSheet } from "react-native-unistyles";
import { Avatar, Icon, Ink, tapFeedback } from "@/components/ui/kit";
import type { PrivateReply } from "@/core/social/wire";
import { isolateText } from "@/i18n/format";
import { useTheme } from "@/theme";
import { useAnswerPrivateReply } from "./reply";
import { PostTime } from "./post";

export type PagePrivateReplies = (id: string, older: boolean) => void;

// Private content has no public post actions, link resolver, automatic media,
// viewability reports or routes. Its only interaction continues this branch.
export const PrivateThreadReply = memo(function PrivateThreadReply({
  reply,
  onPage,
}: {
  reply: PrivateReply;
  onPage: PagePrivateReplies;
}) {
  const { t } = useTranslation("social");
  const { colors } = useTheme();
  const answer = useAnswerPrivateReply();
  const own = reply.author !== reply.peer;
  const peer = isolateText(reply.peer_name?.trim() || reply.peer.slice(0, 10));
  const label = own ? t("composer.youTo", { name: peer }) : peer;
  const failed =
    reply.delivery === "rejected" || reply.delivery === "cancelled";
  const pending =
    reply.delivery &&
    !failed &&
    !["acknowledged", "replicated", "partially_replicated"].includes(
      reply.delivery,
    );
  const page = (older: boolean) => (
    <Pressable
      accessibilityRole="button"
      onPress={() => {
        tapFeedback();
        onPage(reply.id, older);
      }}
      style={({ pressed }) => [styles.page, pressed && styles.pressed]}
    >
      <Icon
        name={older ? "collapse" : "expand"}
        size={16}
        color={colors.accent}
      />
      <Ink kind="label" style={styles.pageLabel}>
        {t(older ? "composer.earlierReplies" : "composer.laterReplies")}
      </Ink>
    </Pressable>
  );
  return (
    <>
      {reply.older ? page(true) : null}
      <Pressable
        accessibilityRole="button"
        accessibilityHint={t("composer.answerPrivately", { name: peer })}
        accessibilityLabel={[
          t("composer.private_reply"),
          label,
          reply.parent_excerpt,
          reply.text,
          reply.delivery ? t(`composer.state.${reply.delivery}`) : null,
        ]
          .filter(Boolean)
          .join(", ")}
        onPress={() => {
          tapFeedback();
          answer(reply);
        }}
        style={({ pressed }) => [styles.row, pressed && styles.pressed]}
      >
        <Avatar
          publicKey={reply.author}
          name={reply.author_name || reply.author}
          size="sm"
          autoLoad={false}
        />
        <View style={styles.content}>
          <View style={styles.header}>
            <Ink kind="label" numberOfLines={1} style={styles.name}>
              {label}
            </Ink>
            <Icon
              name="timedLock"
              size={14}
              weight="fill"
              color={colors.muted}
            />
            <PostTime seconds={reply.created_at} visible />
            {pending || failed ? (
              <Icon
                name={failed ? "warning" : "time"}
                size={15}
                color={failed ? colors.danger : colors.muted}
              />
            ) : null}
          </View>
          {reply.parent_excerpt ? (
            <View style={styles.quote}>
              <Ink muted kind="caption" numberOfLines={1}>
                {reply.parent_excerpt.replace(/\s+/gu, " ")}
              </Ink>
            </View>
          ) : null}
          <Ink>{reply.text}</Ink>
          {failed && reply.delivery ? (
            <Ink kind="caption" style={styles.failure}>
              {t(`composer.state.${reply.delivery}`)}
            </Ink>
          ) : null}
        </View>
        <Icon name="reply" size={18} color={colors.muted} />
      </Pressable>
      {reply.newer ? page(false) : null}
    </>
  );
});

const styles = StyleSheet.create(({ colors, space }) => ({
  row: {
    flexDirection: "row",
    alignItems: "flex-start",
    paddingHorizontal: space.md,
    paddingVertical: space.md,
    gap: space.sm,
    borderBottomWidth: StyleSheet.hairlineWidth,
    borderColor: colors.line,
  },
  content: { flex: 1, minWidth: 0, gap: space.xs },
  header: {
    flexDirection: "row",
    alignItems: "center",
    gap: space.xs,
    minHeight: 20,
  },
  name: { flexShrink: 1 },
  quote: {
    borderStartWidth: 2,
    borderColor: colors.accent,
    paddingStart: space.sm,
    paddingVertical: 2,
  },
  page: {
    flexDirection: "row",
    gap: space.xs,
    alignItems: "center",
    justifyContent: "center",
    minHeight: 44,
  },
  pageLabel: { color: colors.accent },
  failure: { color: colors.danger },
  pressed: { opacity: 0.65 },
}));
