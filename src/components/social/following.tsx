import { useIsFocused } from "expo-router";
import { useEffect, useState, useSyncExternalStore } from "react";
import { Pressable, View } from "react-native";
import { StyleSheet } from "react-native-unistyles";
import Animated from "react-native-reanimated";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { useTranslation } from "react-i18next";
import { useMinimizeOnScroll } from "@/components/navigation/dock-motion";
import { Ink, Screen } from "@/components/ui/kit";
import { CompactHeader } from "@/components/ui/messenger-ui";
import {
  applySocialUpdate,
  openSocialFeed,
  SocialBridgeError,
  type SocialSnapshot,
  type SocialSessionHandle,
  type SocialWindow,
} from "@/core/social/native";
import { useLocal } from "@/services/local-context";
import { useTheme } from "@/theme";

export default function Following() {
  const { social } = useLocal();
  const { t } = useTranslation("social");
  const onScroll = useMinimizeOnScroll();
  const insets = useSafeAreaInsets();
  const { reduceMotion } = useTheme();
  const { session, status } = useSyncExternalStore(
    social.subscribe,
    social.getState,
  );
  const focused = useIsFocused();
  const [view, setView] = useState<{
    session: SocialSessionHandle;
    window: SocialWindow;
    snapshot: SocialSnapshot;
  }>();
  const [failedSession, setFailedSession] = useState<SocialSessionHandle>();
  const [retriedSession, setRetriedSession] = useState<SocialSessionHandle>();

  useEffect(() => {
    if (!session || !focused || status !== "active") {
      return;
    }
    const stop = new AbortController();
    let window: SocialWindow | undefined;
    let retryTimer: ReturnType<typeof setTimeout> | undefined;
    void (async () => {
      try {
        window = await openSocialFeed(session, stop.signal);
        if (stop.signal.aborted) return;
        setFailedSession(undefined);
        await window.activity("focused");
        if (stop.signal.aborted) return;
        let snapshot = window.initial;
        setView({ session, window, snapshot });
        while (!stop.signal.aborted) {
          const update = await window.observe(snapshot.revision, stop.signal);
          if (stop.signal.aborted) break;
          snapshot =
            applySocialUpdate(snapshot, update) ?? (await window.snapshot());
          if (!stop.signal.aborted) setView({ session, window, snapshot });
        }
      } catch (error) {
        if (!stop.signal.aborted) {
          if (
            error instanceof SocialBridgeError &&
            error.code === "SocialCancelled" &&
            retriedSession !== session
          ) {
            retryTimer = setTimeout(() => {
              if (!stop.signal.aborted) setRetriedSession(session);
            }, 250);
          } else {
            setFailedSession(session);
          }
        }
      }
    })();
    return () => {
      stop.abort();
      if (retryTimer) clearTimeout(retryTimer);
      setView(undefined);
      if (window) {
        void window.activity("suspended").catch(() => {});
        void window.close().catch(() => {});
      }
    };
  }, [focused, retriedSession, session, status]);

  const current =
    focused && status === "active" && view?.session === session
      ? view
      : undefined;
  const snapshot = current?.snapshot;
  const statusText =
    snapshot?.info.sync === "offline"
      ? t("offline")
      : snapshot?.info.sync === "partial"
        ? t("partial")
        : undefined;
  const command = (value: "jump" | "refresh" | "next") => {
    if (current && snapshot)
      void current.window.command(value, snapshot.revision).catch(() => {});
  };
  return (
    <Screen tab scroll={false}>
      <View style={styles.header}>
        <CompactHeader title={t("following")} />
      </View>
      {statusText ? (
        <Ink muted style={styles.status}>
          {statusText}
        </Ink>
      ) : null}
      {snapshot && snapshot.info.pending.count > 0 ? (
        <Pressable
          accessibilityRole="button"
          onPress={() => command("jump")}
          style={styles.pending}
        >
          <Ink>{t("newPosts", { count: snapshot.info.pending.count })}</Ink>
        </Pressable>
      ) : null}
      <Animated.FlatList
        onScroll={reduceMotion ? undefined : onScroll}
        scrollEventThrottle={16}
        data={
          snapshot?.posts.filter(
            (post) =>
              post.visibility === "visible" || post.visibility === "sensitive",
          ) ?? []
        }
        keyExtractor={(post) => post.id}
        contentContainerStyle={[
          styles.list,
          { paddingBottom: 72 + insets.bottom },
        ]}
        renderItem={({ item }) => (
          <View style={styles.post}>
            <Ink kind="heading">
              {item.author.displayName ??
                item.author.name ??
                item.author.publicKey.slice(0, 12)}
            </Ink>
            {item.visibility === "visible" && item.title ? (
              <Ink kind="heading">{item.title}</Ink>
            ) : null}
            <Ink>
              {item.visibility === "sensitive"
                ? (item.contentWarning ?? t("sensitive"))
                : (item.text ?? "")}
            </Ink>
          </View>
        )}
        ListEmptyComponent={
          <Ink muted>
            {failedSession === session || status === "failed"
              ? t("unavailable")
              : snapshot
                ? t("empty")
                : t("connecting")}
          </Ink>
        }
        onRefresh={() => command("refresh")}
        refreshing={snapshot?.info.sync === "syncing"}
        onEndReached={() => {
          if (snapshot?.info.nextCached) command("next");
        }}
        onEndReachedThreshold={0.5}
      />
    </Screen>
  );
}

const styles = StyleSheet.create(({ colors, space }) => ({
  header: { paddingHorizontal: space.lg, paddingBottom: space.sm },
  status: { paddingHorizontal: space.lg, paddingBottom: space.sm },
  list: {
    paddingHorizontal: space.lg,
    paddingTop: space.sm,
    gap: space.sm,
    flexGrow: 1,
  },
  post: {
    paddingVertical: space.md,
    borderBottomWidth: StyleSheet.hairlineWidth,
    borderBottomColor: colors.line,
    gap: space.xs,
  },
  pending: { alignSelf: "center", padding: space.sm },
}));
