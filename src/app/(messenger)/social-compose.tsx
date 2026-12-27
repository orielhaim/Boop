import { PollChoices } from "@/components/ui/poll";

import {
  router,
  useIsFocused,
  useLocalSearchParams,
  usePathname,
} from "expo-router";

import { useEffect, useMemo, useState } from "react";
import { Keyboard, Pressable, ScrollView, TextInput, View } from "react-native";
import { StyleSheet } from "react-native-unistyles";
import { KeyboardAvoidingView } from "react-native-keyboard-controller";
import { useTranslation } from "react-i18next";
import { z } from "zod";
import {
  Action,
  Avatar,
  Icon,
  IconButton,
  Ink,
  Screen,
  tapFeedback,
} from "@/components/ui/kit";

import {
  cachedSocialReference,
  type SocialContentReference,
  type SocialSessionHandle,
  type SocialTarget,
} from "@/core/social/native";
import { ReferenceCard, UnavailablePost } from "@/components/social/post";
import { postByteLimit } from "@/core/social/compose";
import { useSocialComposer } from "@/components/social/use-composer";
import {
  ComposerMedia,
  ComposerFeedback,
  ComposerTool,
} from "@/components/social/composer-tools";
import { usePersonIdentity } from "@/components/people/use-person";
import { useDialog } from "@/components/ui/dialog";
import { attachmentLimit } from "@/core/social/media";

import { useLocal } from "@/services/local-context";
import { radius, space, useTheme } from "@/theme";

const targetSchema = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("event"),
    id: z.string().regex(/^[0-9a-f]{64}$/),
  }),
  z.object({ kind: z.literal("address"), coordinate: z.string() }),
  z.object({ kind: z.literal("external"), identifier: z.string() }),
]);

function readTarget(value: string | undefined): SocialTarget | undefined {
  if (!value) return undefined;
  try {
    return targetSchema.parse(JSON.parse(value));
  } catch {
    return undefined;
  }
}

export default function SocialComposeRoute() {
  const { identity } = useLocal();
  const params = useLocalSearchParams<{
    mode?: string | string[];
    target?: string | string[];
    draft?: string | string[];
  }>();
  const modeParam = Array.isArray(params.mode) ? params.mode[0] : params.mode;
  const targetParam = Array.isArray(params.target)
    ? params.target[0]
    : params.target;
  const draftParam = Array.isArray(params.draft)
    ? params.draft[0]
    : params.draft;
  const requestedMode = modeParam === "quote" ? "quote" : "post";
  return (
    <SocialComposer
      key={JSON.stringify([
        identity.publicKey,
        draftParam,
        requestedMode,
        targetParam,
      ])}
      draftParam={draftParam}
      requestedMode={requestedMode}
      targetParam={targetParam}
    />
  );
}

function QuotedPost({
  session,
  target,
  focused,
}: {
  session?: SocialSessionHandle;
  target: SocialTarget;
  focused: boolean;
}) {
  const { t } = useTranslation("social");
  const [reference, setReference] = useState<SocialContentReference | null>();
  useEffect(() => {
    if (!session || !focused) return;
    const controller = new AbortController();
    void cachedSocialReference(session, target, controller.signal).then(
      (result) => {
        if (!controller.signal.aborted) setReference(result);
      },
      () => {
        if (!controller.signal.aborted) setReference(null);
      },
    );
    return () => controller.abort();
  }, [focused, session, target]);
  if (reference === undefined)
    return (
      <Ink kind="caption" muted>
        {t("composer.quoteContext")}
      </Ink>
    );
  return reference ? (
    <ReferenceCard
      label={t("post.quotedPost")}
      reference={reference}
      visible={focused}
    />
  ) : (
    <UnavailablePost />
  );
}

function SocialComposer({
  draftParam,
  requestedMode,
  targetParam,
}: {
  draftParam?: string;
  requestedMode: "post" | "quote";
  targetParam?: string;
}) {
  const { identity } = useLocal();
  const { name } = usePersonIdentity(identity.publicKey);
  const dialog = useDialog();

  const routeFocused = useIsFocused();
  const pathname = usePathname();
  const focused = routeFocused && pathname === "/social-compose";
  const { t } = useTranslation("social");
  const { colors } = useTheme();
  const target = useMemo(() => readTarget(targetParam), [targetParam]);

  const editor = useSocialComposer({
    draftParam,
    requestedMode,
    target,
    focused,
    onClose() {
      Keyboard.dismiss();
      if (router.canGoBack()) router.back();
      else router.replace("/social");
    },
    onSubmitted() {
      Keyboard.dismiss();
      router.replace("/social-compose/publications");
    },
  });
  const {
    fields,
    setFields,
    effectiveTarget,
    active,
    status,
    editorLocked,
    draftStatus,
    postTextBytes,
    postTextTooLong,
    textLimit,
    topicsValid,
    canAttach,
    formatLocked,
    canPublish,
    mainInput,
    titleInput,
    publish,
    publishing,
    setText,
    selectMedia,
    pendingAsset,
    uploading,
    toggleFormat,
    closeComposer,
    closing,
    saveNow,
    setDraftError,
    actionLabel,
    loaded,
  } = editor;
  async function openDrafts() {
    Keyboard.dismiss();
    try {
      if (!editorLocked) await saveNow();
      router.push("/social-compose/drafts");
    } catch {
      setDraftError(true);
    }
  }

  return (
    <Screen scroll={false} topInset>
      <KeyboardAvoidingView
        style={styles.frame}
        behavior="padding"
        automaticOffset
        enabled={focused}
        pointerEvents={focused ? "auto" : "none"}
        accessibilityElementsHidden={!focused}
        importantForAccessibility={focused ? "auto" : "no-hide-descendants"}
      >
        <View style={styles.header}>
          <IconButton
            icon="close"
            tone="plain"
            style={styles.closeButton}
            label={t("composer.close")}
            disabled={closing || publishing || uploading}
            onPress={() => void closeComposer()}
          />
          <Ink
            kind="label"
            accessibilityRole="header"
            style={styles.headerTitle}
            numberOfLines={1}
          >
            {t(
              fields.poll
                ? "composer.poll"
                : fields.mode === "post"
                  ? "composer.title"
                  : `composer.${fields.mode}`,
            )}
          </Ink>
          <View style={styles.headerActions}>
            <Pressable
              accessibilityRole="button"
              disabled={closing || publishing || uploading}
              style={({ pressed }) => [
                styles.draftsButton,
                pressed && styles.pressed,
              ]}
              onPress={() => {
                tapFeedback();
                void openDrafts();
              }}
            >
              <Ink kind="label" style={styles.accent}>
                {t("composer.drafts")}
              </Ink>
            </Pressable>
            <Action
              variant="prominent"
              style={styles.publishButton}
              disabled={!canPublish}
              onPress={() => void publish()}
            >
              {actionLabel}
            </Action>
          </View>
        </View>

        <ScrollView
          style={styles.scroll}
          contentContainerStyle={styles.page}
          keyboardShouldPersistTaps="handled"
          keyboardDismissMode="interactive"
        >
          {(!active && status !== "paused") || !loaded ? (
            <Ink kind="caption" muted>
              {status === "failed"
                ? t("unavailable")
                : t("composer.initializing")}
            </Ink>
          ) : (
            <>
              {fields.mode === "quote" ? (
                effectiveTarget ? (
                  <QuotedPost
                    session={active}
                    target={effectiveTarget}
                    focused={focused}
                  />
                ) : (
                  <UnavailablePost />
                )
              ) : null}
              <View style={styles.writingRow}>
                <Avatar
                  publicKey={identity.publicKey}
                  name={name}
                  size="md"
                  autoLoad={false}
                />
                <View style={styles.writingColumn}>
                  {fields.mode === "article" ? (
                    <>
                      <TextInput
                        ref={titleInput}
                        onLayout={editor.onInputLayout}
                        accessibilityLabel={t("composer.articleTitle")}
                        editable={!editorLocked}
                        value={fields.title}
                        onChangeText={(title) =>
                          setFields((current) => ({ ...current, title }))
                        }
                        placeholder={t("composer.articleTitle")}
                        placeholderTextColor={colors.muted}
                        style={[styles.writingInput, styles.articleTitle]}
                        maxLength={125}
                      />
                      <TextInput
                        accessibilityLabel={t("composer.articleSummary")}
                        editable={!editorLocked}
                        value={fields.summary}
                        onChangeText={(summary) =>
                          setFields((current) => ({ ...current, summary }))
                        }
                        placeholder={t("composer.articleSummary")}
                        placeholderTextColor={colors.muted}
                        style={styles.articleSummary}
                        maxLength={250}
                        multiline
                      />
                    </>
                  ) : null}
                  {fields.poll ? (
                    <>
                      <TextInput
                        ref={mainInput}
                        onLayout={editor.onInputLayout}
                        accessibilityLabel={t("composer.pollQuestion")}
                        editable={!editorLocked}
                        value={fields.text}
                        onChangeText={setText}
                        placeholder={t("composer.pollQuestion")}
                        placeholderTextColor={colors.muted}
                        style={[styles.writingInput, styles.question]}
                        maxLength={textLimit}
                        multiline
                      />
                      <PollChoices
                        choices={fields.choices}
                        maxLength={75}
                        maxChoices={32}
                        disabled={editorLocked}
                        onChange={(choices) =>
                          setFields((current) => ({ ...current, choices }))
                        }
                      />
                      <Pressable
                        disabled={editorLocked}
                        accessibilityRole="checkbox"
                        accessibilityState={{ checked: fields.multiple }}
                        onPress={() =>
                          setFields((current) => ({
                            ...current,
                            multiple: !current.multiple,
                          }))
                        }
                        style={styles.checkboxRow}
                      >
                        <View
                          style={[
                            styles.checkbox,
                            fields.multiple && styles.checked,
                          ]}
                        >
                          {fields.multiple ? (
                            <Icon
                              name="check"
                              size={14}
                              color={colors.onAccent}
                            />
                          ) : null}
                        </View>
                        <Ink kind="caption">{t("composer.multipleVotes")}</Ink>
                      </Pressable>
                    </>
                  ) : (
                    <>
                      <TextInput
                        ref={mainInput}
                        onLayout={editor.onInputLayout}
                        accessibilityLabel={t(
                          fields.mode === "article"
                            ? "composer.articleBody"
                            : "composer.placeholder",
                        )}
                        editable={!editorLocked}
                        value={fields.text}
                        onChangeText={setText}
                        placeholder={t(
                          fields.mode === "article"
                            ? "composer.articleBody"
                            : "composer.placeholder",
                        )}
                        placeholderTextColor={colors.muted}
                        multiline
                        textAlignVertical="top"
                        style={[styles.writingInput, styles.bodyInput]}
                        maxLength={postByteLimit}
                      />
                    </>
                  )}
                  {!formatLocked && (
                    <>
                      <TextInput
                        editable={!editorLocked}
                        accessibilityLabel={t("composer.topics")}
                        placeholder={t("composer.topics")}
                        placeholderTextColor={colors.muted}
                        value={fields.topics}
                        autoCapitalize="none"
                        autoCorrect={false}
                        onChangeText={(topics) =>
                          setFields((current) => ({ ...current, topics }))
                        }
                        style={styles.articleSummary}
                        maxLength={1024}
                      />
                      {!topicsValid && (
                        <Ink
                          accessibilityRole="alert"
                          kind="caption"
                          style={styles.feedback}
                        >
                          {t("composer.invalidTopics")}
                        </Ink>
                      )}
                    </>
                  )}
                </View>
              </View>
              <ComposerMedia editor={editor} />
            </>
          )}
        </ScrollView>

        <View style={styles.footer}>
          <ComposerFeedback editor={editor} />
          <View style={styles.audienceRow}>
            <Pressable
              accessibilityRole="button"
              style={({ pressed }) => [
                styles.audience,
                pressed && styles.pressed,
              ]}
              onPress={() => {
                tapFeedback();
                void dialog.show({
                  title: t("composer.publicLabel"),
                  message: t("composer.publicDetail"),
                });
              }}
            >
              <Icon name="connection" size={17} color={colors.accent} />
              <Ink kind="caption" style={styles.accent}>
                {t("composer.publicLabel")}
              </Ink>
            </Pressable>
            {draftStatus ? (
              <View style={styles.saveStatus} accessibilityLiveRegion="polite">
                <Icon
                  name={draftStatus === "saving" ? "time" : "check"}
                  size={14}
                  color={colors.muted}
                />
                <Ink kind="caption" muted style={{ flexShrink: 1 }}>
                  {t(
                    draftStatus === "saving"
                      ? "composer.savingDraft"
                      : "composer.draftSaved",
                  )}
                </Ink>
              </View>
            ) : null}
          </View>
          <View style={styles.toolBar}>
            <View style={styles.tools}>
              {canAttach ? (
                <ComposerTool
                  icon="media"
                  label={t("composer.addMedia")}
                  disabled={
                    !active ||
                    editorLocked ||
                    Boolean(pendingAsset) ||
                    fields.attachments.length >= attachmentLimit
                  }
                  onPress={() => void selectMedia()}
                />
              ) : null}
              {!formatLocked ? (
                <>
                  <ComposerTool
                    icon="poll"
                    label={
                      fields.poll
                        ? t("composer.removePollFormat")
                        : t("composer.poll")
                    }
                    selected={fields.poll}
                    disabled={editorLocked}
                    onPress={() => toggleFormat("poll")}
                  />
                  <ComposerTool
                    icon="documentFile"
                    label={
                      fields.mode === "article"
                        ? t("composer.removeArticleFormat")
                        : t("composer.addHeading")
                    }
                    selected={fields.mode === "article"}
                    disabled={editorLocked}
                    onPress={() => toggleFormat("article")}
                  />
                </>
              ) : null}
              {canAttach ? (
                <ComposerTool
                  icon="warning"
                  label={t("composer.sensitive")}
                  selected={fields.sensitive}
                  disabled={editorLocked}
                  onPress={() =>
                    setFields((current) => ({
                      ...current,
                      sensitive: !current.sensitive,
                    }))
                  }
                />
              ) : null}
            </View>
            <View style={styles.tools}>
              {postTextBytes > 0 ? (
                <Ink
                  kind="caption"
                  accessibilityLabel={t("composer.byteCount", {
                    count: postTextBytes,
                    limit: textLimit,
                  })}
                  style={[styles.count, postTextTooLong && styles.feedback]}
                >
                  {t("composer.byteFraction", {
                    count: postTextBytes,
                    limit: textLimit,
                  })}
                </Ink>
              ) : null}
              <ComposerTool
                icon="history"
                label={t("composer.publications")}
                onPress={() => {
                  Keyboard.dismiss();
                  router.push("/social-compose/publications");
                }}
              />
            </View>
          </View>
        </View>
      </KeyboardAvoidingView>
    </Screen>
  );
}

const styles = StyleSheet.create(({ colors }) => ({
  frame: { flex: 1 },
  scroll: { flex: 1 },
  page: {
    paddingHorizontal: space.lg,
    paddingTop: space.lg,
    paddingBottom: space.xl,
    gap: space.md,
  },
  header: {
    minHeight: 58,
    flexDirection: "row",
    alignItems: "center",
    paddingHorizontal: space.md,
    paddingBottom: space.xs,
    gap: space.xs,
    borderBottomWidth: StyleSheet.hairlineWidth,
    borderBottomColor: colors.line,
  },
  closeButton: { width: 44, height: 44 },
  headerTitle: { flex: 1, minWidth: 0, marginEnd: space.xs },
  headerActions: {
    flexDirection: "row",
    alignItems: "center",
    gap: space.xs,
    flexShrink: 1,
  },
  draftsButton: {
    minHeight: 44,
    justifyContent: "center",
    paddingHorizontal: space.sm,
    borderRadius: radius.control,
  },
  publishButton: { paddingHorizontal: space.md },
  accent: { color: colors.accent },
  writingRow: { flexDirection: "row", gap: space.md, alignItems: "flex-start" },
  writingColumn: { flex: 1, minWidth: 0, gap: space.sm },
  writingInput: {
    color: colors.text,
    fontSize: 22,
    lineHeight: 30,
    paddingVertical: space.xs,
    paddingHorizontal: 0,
    textAlign: "auto",
    textAlignVertical: "top",
  },
  bodyInput: { minHeight: 168 },
  question: { minHeight: 55 },
  articleTitle: { fontSize: 26, lineHeight: 33, fontWeight: "700" },
  articleSummary: {
    minHeight: 44,
    borderBottomWidth: StyleSheet.hairlineWidth,
    borderBottomColor: colors.line,
    paddingVertical: space.sm,
    paddingHorizontal: 0,
    fontSize: 17,
    color: colors.text,
    textAlign: "auto",
  },
  checkboxRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: space.sm,
    minHeight: 44,
  },
  checkbox: {
    width: 20,
    height: 20,
    borderWidth: 1.5,
    borderColor: colors.muted,
    borderRadius: radius.small,
    alignItems: "center",
    justifyContent: "center",
  },
  checked: { backgroundColor: colors.accent, borderColor: colors.accent },
  footer: {
    borderTopWidth: StyleSheet.hairlineWidth,
    borderTopColor: colors.line,
    backgroundColor: colors.background,
    paddingHorizontal: space.md,
  },
  feedback: { color: colors.danger, marginVertical: space.xs },
  audienceRow: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    minHeight: 42,
    gap: space.xs,
    borderBottomWidth: StyleSheet.hairlineWidth,
    borderBottomColor: colors.line,
  },
  saveStatus: {
    flexDirection: "row",
    alignItems: "center",
    gap: space.xs,
    flexShrink: 1,
  },
  audience: {
    flexDirection: "row",
    alignItems: "center",
    gap: space.xs,
    minHeight: 44,
    paddingHorizontal: space.xs,
    borderRadius: radius.control,
    flexShrink: 1,
  },
  toolBar: {
    flexDirection: "row",
    flexWrap: "wrap",
    justifyContent: "space-between",
    alignItems: "center",
    minHeight: 52,
  },
  tools: { flexDirection: "row", alignItems: "center", gap: 2 },
  pressed: { backgroundColor: colors.pressed },
  count: {
    color: colors.muted,
    fontVariant: ["tabular-nums"],
    marginHorizontal: space.xs,
  },
}));
