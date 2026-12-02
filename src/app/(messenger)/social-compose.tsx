import { File } from "expo-file-system";
import { randomUUID } from "expo-crypto";
import { Image } from "expo-image";
import { launchImageLibraryAsync } from "expo-image-picker";
import {
  router,
  useIsFocused,
  useLocalSearchParams,
  usePathname,
} from "expo-router";
import {
  type ComponentRef,
  useCallback,
  useEffect,
  useEffectEvent,
  useMemo,
  useRef,
  useState,
} from "react";
import {
  BackHandler,
  Keyboard,
  Pressable,
  ScrollView,
  TextInput,
  View,
} from "react-native";
import { StyleSheet } from "react-native-unistyles";
import { KeyboardAvoidingView } from "react-native-keyboard-controller";
import { useTranslation } from "react-i18next";
import { z } from "zod";
import {
  Action,
  Avatar,
  Card,
  Icon,
  IconButton,
  type IconName,
  Ink,
  Screen,
  tapFeedback,
} from "@/components/ui/kit";
import {
  socialAction,
  uploadSocialAttachment,
  draftPublicationToken,
  type SocialDraft,
  type SocialDraftContent,
  type SocialPostAttachment,
} from "@/core/social/mutations";
import type { SocialTarget } from "@/core/social/native";
import {
  useSocialRelays,
  useSocialSession,
} from "@/components/social/use-window";
import { usePersonIdentity } from "@/components/people/use-person";
import { useDialog } from "@/components/ui/dialog";
import { SocialBridgeError } from "@/core/social/errors";
import { useLocal } from "@/services/local-context";
import { radius, space, useTheme } from "@/theme";

type ComposeMode = "post" | "reply" | "quote" | "poll" | "article";

type PickerAsset = {
  uri: string;
  mimeType: string | null;
  fileName: string | null;
};
type EditorFields = {
  mode: ComposeMode;
  text: string;
  title: string;
  summary: string;
  identifier: string;
  sensitive: boolean;
  attachments: SocialPostAttachment[];
  question: string;
  choices: string[];
  multiple: boolean;
};

const targetSchema = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("event"),
    id: z.string().regex(/^[0-9a-f]{64}$/),
  }),
  z.object({ kind: z.literal("address"), coordinate: z.string() }),
  z.object({ kind: z.literal("external"), identifier: z.string() }),
]);

const newFields = (mode: ComposeMode): EditorFields => ({
  mode,
  text: "",
  title: "",
  summary: "",
  identifier: mode === "article" ? randomUUID() : "",
  sensitive: false,
  attachments: [],
  question: "",
  choices: ["", ""],
  multiple: false,
});

function toContent(
  fields: EditorFields,
  target?: SocialTarget,
): SocialDraftContent | undefined {
  const post = {
    text: fields.text,
    hashtags: [],
    mentioned_authors: [],
    sensitive: fields.sensitive,
    attachments: fields.attachments,
  };
  switch (fields.mode) {
    case "reply":
      if (!target) return undefined;
      return { kind: "reply", post, parent: target };
    case "quote":
      if (!target) return undefined;
      return { kind: "quote", post, target };
    case "poll":
      return {
        kind: "poll",
        poll: {
          question: fields.question,
          choices: fields.choices.map((label, index) => ({
            id: `choice${index + 1}`,
            label,
          })),
          multiple: fields.multiple,
          ends_at: null,
        },
      };
    case "article":
      return {
        kind: "article",
        article: {
          identifier: fields.identifier,
          title: fields.title,
          summary: fields.summary || null,
          text: fields.text,
        },
      };
    case "post":
      return { kind: "post", post };
  }
}

function readTarget(value: string | undefined): SocialTarget | undefined {
  if (!value) return undefined;
  try {
    return targetSchema.parse(JSON.parse(value));
  } catch {
    return undefined;
  }
}

function hostLabel(origin: string) {
  try {
    return new URL(origin).host;
  } catch {
    return origin;
  }
}

function utf8ByteLength(value: string) {
  return Array.from(value).reduce((length, character) => {
    const point = character.codePointAt(0) ?? 0;
    return (
      length +
      (point <= 0x7f ? 1 : point <= 0x7ff ? 2 : point <= 0xffff ? 3 : 4)
    );
  }, 0);
}

function contentFields(content: SocialDraftContent): EditorFields {
  switch (content.kind) {
    case "post":
    case "reply":
    case "quote":
      return {
        ...newFields(content.kind),
        text: content.post.text,
        attachments: content.post.attachments,
        sensitive: content.post.sensitive,
      };
    case "poll":
      return {
        ...newFields("poll"),
        question: content.poll.question,
        choices: content.poll.choices.map(({ label }) => label),
        multiple: content.poll.multiple,
      };
    case "article":
      return {
        ...newFields("article"),
        identifier: content.article.identifier,
        title: content.article.title,
        summary: content.article.summary ?? "",
        text: content.article.text,
      };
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
  const requestedMode: ComposeMode =
    modeParam === "reply" || modeParam === "quote" ? modeParam : "post";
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

function SocialComposer({
  draftParam,
  requestedMode,
  targetParam,
}: {
  draftParam?: string;
  requestedMode: ComposeMode;
  targetParam?: string;
}) {
  const { mediaSdk, identity } = useLocal();
  const { name } = usePersonIdentity(identity.publicKey);
  const dialog = useDialog();
  const { session, status } = useSocialSession();
  const hasWriteRelay = useSocialRelays().some(({ write }) => write);
  const routeFocused = useIsFocused();
  const pathname = usePathname();
  const focused = routeFocused && pathname === "/social-compose";
  const { t } = useTranslation("social");
  const { colors } = useTheme();
  const target = useMemo(() => readTarget(targetParam), [targetParam]);
  const [fields, setFields] = useState(() => newFields(requestedMode));
  const [draftTarget, setDraftTarget] = useState<SocialTarget>();
  const [draftError, setDraftError] = useState(false);
  const [publishing, setPublishing] = useState(false);
  const [publishError, setPublishError] = useState(false);
  const [pendingAsset, setPendingAsset] = useState<PickerAsset>();
  const [uploading, setUploading] = useState(false);
  const [attachmentError, setAttachmentError] = useState<
    "failed" | "uncertain"
  >();
  const [loaded, setLoaded] = useState(!draftParam);
  const [alreadySubmitted, setAlreadySubmitted] = useState(false);
  const [receiptCheckFailed, setReceiptCheckFailed] = useState(false);
  const [closing, setClosing] = useState(false);
  const exitPending = useRef(false);
  const effectiveTarget = target ?? draftTarget;
  const latestDraft = useRef<SocialDraft | undefined>(undefined);
  const persistedContent = useRef<SocialDraftContent | undefined>(undefined);
  const restored = useRef(false);
  const writeQueue = useRef(Promise.resolve());
  const attachmentServer = mediaSdk.configured("attachment")[0]?.origin;
  const active = session && status === "active" ? session : undefined;
  const content = useMemo(
    () => toContent(fields, effectiveTarget),
    [fields, effectiveTarget],
  );
  const editorLocked =
    !loaded ||
    alreadySubmitted ||
    publishing ||
    uploading ||
    receiptCheckFailed ||
    closing;
  const postTextBytes = utf8ByteLength(fields.text);
  const postTextTooLong = fields.mode !== "poll" && postTextBytes > 8192;
  const formatLocked =
    requestedMode !== "post" ||
    fields.mode === "reply" ||
    fields.mode === "quote";
  const canAttach =
    fields.mode === "post" ||
    fields.mode === "reply" ||
    fields.mode === "quote";
  const canChangeFormat =
    !formatLocked && !fields.sensitive && fields.attachments.length === 0;
  const canTogglePoll =
    canChangeFormat &&
    ((fields.mode === "post" && utf8ByteLength(fields.text) <= 2048) ||
      (fields.mode === "poll" &&
        fields.choices.every((choice) => !choice.trim())));
  const canToggleArticle =
    canChangeFormat &&
    (fields.mode === "post" ||
      (fields.mode === "article" &&
        !fields.title.trim() &&
        !fields.summary.trim()));
  const canPublish =
    hasWriteRelay &&
    Boolean(
      content &&
      (fields.mode === "poll"
        ? fields.question.trim() &&
          fields.choices.length >= 2 &&
          fields.choices.every((choice) => choice.trim())
        : fields.mode === "article"
          ? fields.title.trim() && fields.text.trim()
          : fields.mode === "quote" ||
            fields.text.trim() ||
            fields.attachments.length),
    );
  const mainInput = useRef<ComponentRef<typeof TextInput>>(null);
  const titleInput = useRef<ComponentRef<typeof TextInput>>(null);

  const persistDraft = useCallback(
    (value: SocialDraftContent) => {
      if (!active) return Promise.resolve(undefined);
      const work = writeQueue.current.then(async () => {
        const existing = latestDraft.current;
        if (existing && persistedContent.current === value) return existing;
        const saved = existing
          ? await socialAction(active, {
              kind: "update_draft",
              id: existing.id,
              revision: existing.revision,
              content: value,
            })
          : await socialAction(active, {
              kind: "create_draft",
              content: value,
            });
        latestDraft.current = saved;
        persistedContent.current = value;
        return saved;
      });
      writeQueue.current = work.then(
        () => {},
        () => {},
      );
      return work;
    },
    [active],
  );

  useEffect(() => {
    if (!focused || !loaded || alreadySubmitted || receiptCheckFailed) return;
    const frame = requestAnimationFrame(() => {
      (fields.mode === "article" ? titleInput : mainInput).current?.focus();
    });
    return () => cancelAnimationFrame(frame);
  }, [focused, loaded, alreadySubmitted, receiptCheckFailed, fields.mode]);

  useEffect(() => {
    if (!pendingAsset) return;
    return () => {
      try {
        new File(pendingAsset.uri).delete();
      } catch {
        /* A selected cache file may already be gone. */
      }
    };
  }, [pendingAsset]);

  useEffect(() => {
    if (!active || !draftParam || restored.current) return;
    const controller = new AbortController();
    void socialAction(
      active,
      { kind: "read_draft", id: draftParam },
      controller.signal,
    )
      .then(async (saved) => {
        if (controller.signal.aborted) return;
        if (saved) {
          try {
            const receipt = await socialAction(
              active,
              {
                kind: "publication",
                token: draftPublicationToken(saved),
              },
              controller.signal,
            );
            if (!controller.signal.aborted) {
              setAlreadySubmitted(
                Boolean(
                  receipt &&
                  receipt.state !== "rejected" &&
                  receipt.state !== "cancelled",
                ),
              );
              setReceiptCheckFailed(false);
            }
          } catch {
            if (!controller.signal.aborted) {
              setAlreadySubmitted(true);
              setReceiptCheckFailed(true);
            }
          }
          if (controller.signal.aborted) return;
          latestDraft.current = saved;
          setFields(contentFields(saved.content));
          if (saved.content.kind === "reply")
            setDraftTarget(saved.content.parent);
          if (saved.content.kind === "quote")
            setDraftTarget(saved.content.target);
        } else {
          setDraftError(true);
          setAlreadySubmitted(true);
        }
        restored.current = true;
        setLoaded(true);
      })
      .catch(() => {
        if (!controller.signal.aborted) {
          setDraftError(true);
          setAlreadySubmitted(true);
          setLoaded(true);
        }
      });
    return () => controller.abort();
  }, [active, draftParam]);

  useEffect(() => {
    if (
      !active ||
      !loaded ||
      editorLocked ||
      !content ||
      (!hasContent(content) && !latestDraft.current)
    )
      return;
    const timer = setTimeout(() => {
      if (exitPending.current) return;
      void persistDraft(content)
        .then(() => setDraftError(false))
        .catch(() => setDraftError(true));
    }, 450);
    return () => clearTimeout(timer);
  }, [active, content, editorLocked, loaded, persistDraft]);

  async function saveNow(force = false) {
    const latest = content;
    if (
      !active ||
      !latest ||
      (!force && !hasContent(latest) && !latestDraft.current)
    )
      return latestDraft.current;
    const saved = await persistDraft(latest);
    setDraftError(false);
    return saved;
  }

  async function publish() {
    if (!active || editorLocked || !canPublish || postTextTooLong) return;
    Keyboard.dismiss();
    setPublishError(false);
    setPublishing(true);
    try {
      const saved = await saveNow(true);
      if (!saved) return;
      await socialAction(active, {
        kind: "publish_draft",
        id: saved.id,
        revision: saved.revision,
      });
      setAlreadySubmitted(true);
      router.replace("/social-compose/publications");
    } catch {
      try {
        const saved = latestDraft.current;
        if (saved) {
          const receipt = await socialAction(active, {
            kind: "publication",
            token: draftPublicationToken(saved),
          });
          if (
            receipt &&
            receipt.state !== "rejected" &&
            receipt.state !== "cancelled"
          )
            setAlreadySubmitted(true);
        }
      } catch {
        setAlreadySubmitted(true);
        setReceiptCheckFailed(true);
      }
      setPublishError(true);
    } finally {
      setPublishing(false);
    }
  }

  async function selectMedia() {
    Keyboard.dismiss();
    setAttachmentError(undefined);
    try {
      const result = await launchImageLibraryAsync({
        mediaTypes: ["images", "videos"],
        allowsMultipleSelection: false,
        exif: false,
      });
      if (result.canceled) return;
      const asset = result.assets[0];
      if (!asset || !asset.uri.startsWith("file://"))
        throw new Error("Selected media is unavailable");
      setPendingAsset({
        uri: asset.uri,
        mimeType: asset.mimeType ?? null,
        fileName: asset.fileName ?? null,
      });
    } catch {
      setAttachmentError("failed");
    }
  }

  async function confirmMedia() {
    if (!active || !pendingAsset || uploading) return;
    setUploading(true);
    setAttachmentError(undefined);
    try {
      if (!attachmentServer)
        throw new Error("Attachment server is not configured");
      const mime = pendingAsset.mimeType;
      if (!mime || (!mime.startsWith("image/") && !mime.startsWith("video/")))
        throw new Error("Selected media type is unsupported");
      const uploaded = await uploadSocialAttachment(active, {
        uri: pendingAsset.uri,
        mime,
        server: attachmentServer,
      });
      setFields((current) => ({
        ...current,
        attachments: [...current.attachments, uploaded],
      }));
      setPendingAsset(undefined);
      try {
        new File(pendingAsset.uri).delete();
      } catch {
        /* The OS cache may already have removed the picked file. */
      }
    } catch (error) {
      setAttachmentError(
        error instanceof SocialBridgeError &&
          error.code === "SocialMediaUploadUncertain"
          ? "uncertain"
          : "failed",
      );
    } finally {
      setUploading(false);
    }
  }

  function toggleFormat(format: "poll" | "article") {
    if (editorLocked) return;
    if (format === "poll" && canTogglePoll) {
      setFields((current) =>
        current.mode === "poll"
          ? { ...newFields("post"), text: current.question }
          : { ...newFields("poll"), question: current.text },
      );
    } else if (format === "article" && canToggleArticle) {
      setFields((current) =>
        current.mode === "article"
          ? { ...newFields("post"), text: current.text }
          : { ...newFields("article"), text: current.text },
      );
    }
  }

  async function closeComposer() {
    if (exitPending.current || publishing || uploading) return;
    exitPending.current = true;
    setClosing(true);
    let leaving = false;
    try {
      if (active && !editorLocked) {
        const hasDraftContent = content && hasContent(content);
        // A draft may still be getting its ID if the user just cleared the editor.
        if (!hasDraftContent) await writeQueue.current;
        if (hasDraftContent || latestDraft.current) {
          Keyboard.dismiss();
          const selection = await dialog.show({
            title: t("composer.leaveTitle"),
            tone: "info",
            actions: [
              {
                label: t("composer.saveDraft"),
                tone: "primary",
                ...(persistedContent.current !== content && {
                  run: () => saveNow(),
                }),
              },
              {
                label: t("composer.discard"),
                tone: "danger",
                run: async (signal) => {
                  await writeQueue.current;
                  const draft = latestDraft.current;
                  if (!draft) return;
                  await socialAction(
                    active,
                    {
                      kind: "discard_draft",
                      id: draft.id,
                      revision: draft.revision,
                    },
                    signal,
                  );
                },
              },
              { label: t("composer.keep"), tone: "cancel" },
            ],
          });
          if (selection !== 0 && selection !== 1) return;
        }
      }
      if (router.canGoBack()) router.back();
      else router.replace("/social");
      leaving = true;
    } finally {
      if (!leaving) {
        exitPending.current = false;
        setClosing(false);
      }
    }
  }

  async function openDrafts() {
    Keyboard.dismiss();
    try {
      if (!editorLocked) await saveNow();
      router.push("/social-compose/drafts");
    } catch {
      setDraftError(true);
    }
  }

  const onHardwareBack = useEffectEvent(() => {
    void closeComposer();
    return true;
  });
  useEffect(() => {
    if (!focused) return;
    const listener = BackHandler.addEventListener("hardwareBackPress", () => {
      return onHardwareBack();
    });
    return () => listener.remove();
  }, [focused]);

  const targetMode =
    fields.mode === "reply" || fields.mode === "quote" ? fields.mode : null;
  const actionLabel = publishing
    ? t("composer.publishing")
    : t(targetMode === "reply" ? "composer.reply" : "composer.publish");
  const setText = (text: string) => {
    setPublishError(false);
    setFields((current) => ({ ...current, text }));
  };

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
              fields.mode === "post"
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
              disabled={
                !active ||
                editorLocked ||
                !canPublish ||
                postTextTooLong ||
                Boolean(pendingAsset)
              }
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
          {!active || !loaded ? (
            <Ink kind="caption" muted>
              {status === "failed"
                ? t("unavailable")
                : t("composer.initializing")}
            </Ink>
          ) : (
            <>
              {targetMode ? (
                <View style={styles.context}>
                  <Icon
                    name={targetMode === "reply" ? "reply" : "quote"}
                    size={17}
                    color={colors.accent}
                  />
                  <Ink kind="caption" muted>
                    {t(
                      effectiveTarget
                        ? `composer.${targetMode}Context`
                        : "composer.invalidTarget",
                    )}
                  </Ink>
                </View>
              ) : null}
              <View style={styles.writingRow}>
                <Avatar
                  publicKey={identity.publicKey}
                  name={name}
                  size="md"
                  autoLoad={false}
                />
                <View style={styles.writingColumn}>
                  {fields.mode === "poll" ? (
                    <>
                      <TextInput
                        ref={mainInput}
                        accessibilityLabel={t("composer.pollQuestion")}
                        editable={!editorLocked}
                        value={fields.question}
                        onChangeText={(question) =>
                          setFields((current) => ({ ...current, question }))
                        }
                        placeholder={t("composer.pollQuestion")}
                        placeholderTextColor={colors.muted}
                        style={[styles.writingInput, styles.question]}
                        maxLength={500}
                        multiline
                      />
                      <View style={styles.pollOptions}>
                        {fields.choices.map((choice, index) => (
                          <View key={index} style={styles.choiceRow}>
                            <Ink
                              kind="caption"
                              muted
                              style={styles.choiceNumber}
                            >
                              {index + 1}
                            </Ink>
                            <TextInput
                              accessibilityLabel={t("composer.choice", {
                                number: index + 1,
                              })}
                              editable={!editorLocked}
                              value={choice}
                              onChangeText={(value) =>
                                setFields((current) => ({
                                  ...current,
                                  choices: current.choices.map((item, i) =>
                                    i === index ? value : item,
                                  ),
                                }))
                              }
                              placeholder={t("composer.choice", {
                                number: index + 1,
                              })}
                              placeholderTextColor={colors.muted}
                              style={styles.choiceInput}
                              maxLength={75}
                            />
                            {fields.choices.length > 2 ? (
                              <IconButton
                                icon="close"
                                tone="plain"
                                iconSize={15}
                                disabled={editorLocked}
                                label={t("composer.removeChoice")}
                                onPress={() =>
                                  setFields((current) => ({
                                    ...current,
                                    choices: current.choices.filter(
                                      (_, i) => i !== index,
                                    ),
                                  }))
                                }
                              />
                            ) : null}
                          </View>
                        ))}
                        <Pressable
                          accessibilityRole="button"
                          disabled={editorLocked || fields.choices.length >= 32}
                          style={({ pressed }) => [
                            styles.addChoice,
                            pressed && styles.pressed,
                          ]}
                          onPress={() =>
                            setFields((current) => ({
                              ...current,
                              choices: [...current.choices, ""],
                            }))
                          }
                        >
                          <Icon name="add" size={17} color={colors.accent} />
                          <Ink kind="label" style={styles.accent}>
                            {t("composer.addChoice")}
                          </Ink>
                        </Pressable>
                      </View>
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
                      {fields.mode === "article" ? (
                        <>
                          <TextInput
                            ref={titleInput}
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
                      <TextInput
                        ref={mainInput}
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
                        maxLength={8192}
                      />
                    </>
                  )}
                </View>
              </View>
              {fields.attachments.length ? (
                <View style={styles.attachments}>
                  {fields.attachments.map((attachment, index) => (
                    <View
                      key={`${attachment.url}-${index}`}
                      style={styles.attachmentRow}
                    >
                      <Icon name="media" color={colors.accent} size={20} />
                      <Ink
                        kind="caption"
                        numberOfLines={1}
                        style={styles.attachmentLabel}
                      >
                        {attachment.alt || hostLabel(attachment.url)}
                      </Ink>
                      <IconButton
                        icon="trash"
                        tone="plain"
                        disabled={editorLocked}
                        label={t("composer.removeMedia")}
                        onPress={() =>
                          setFields((current) => ({
                            ...current,
                            attachments: current.attachments.filter(
                              (_, i) => i !== index,
                            ),
                          }))
                        }
                      />
                    </View>
                  ))}
                  <Ink kind="caption" muted>
                    {t("composer.mediaMayRemain")}
                  </Ink>
                </View>
              ) : null}
              {pendingAsset ? (
                <Card style={styles.pendingCard}>
                  <View style={styles.pendingInfo}>
                    {pendingAsset.mimeType?.startsWith("image/") ? (
                      <Image
                        source={{ uri: pendingAsset.uri }}
                        style={styles.preview}
                        contentFit="cover"
                      />
                    ) : (
                      <View style={styles.preview}>
                        <Icon name="media" size={28} color={colors.accent} />
                      </View>
                    )}
                    <View style={styles.pendingCopy}>
                      <Ink kind="label" numberOfLines={2}>
                        {pendingAsset.fileName ?? t("composer.addMedia")}
                      </Ink>
                      <Ink kind="caption" muted>
                        {attachmentServer
                          ? t("composer.uploadHost", {
                              host: hostLabel(attachmentServer),
                            })
                          : t("composer.uploadNoHost")}
                      </Ink>
                    </View>
                  </View>
                  <View style={styles.pendingActions}>
                    <Action
                      variant="soft"
                      disabled={uploading}
                      onPress={() => setPendingAsset(undefined)}
                    >
                      {t("composer.cancelAttachment")}
                    </Action>
                    <Action
                      variant="prominent"
                      disabled={uploading || !active || !attachmentServer}
                      onPress={() => void confirmMedia()}
                    >
                      {uploading
                        ? t("composer.uploading")
                        : t("composer.addToPost")}
                    </Action>
                  </View>
                </Card>
              ) : null}
            </>
          )}
        </ScrollView>

        <View style={styles.footer}>
          {attachmentError ||
          draftError ||
          publishError ||
          receiptCheckFailed ||
          alreadySubmitted ||
          (active && !hasWriteRelay) ? (
            <Ink
              kind="caption"
              accessibilityRole="alert"
              style={styles.feedback}
            >
              {attachmentError === "uncertain"
                ? t("composer.uploadUncertain")
                : attachmentError
                  ? t("composer.attachmentFailed")
                  : receiptCheckFailed
                    ? t("composer.receiptCheckFailed")
                    : alreadySubmitted
                      ? t("composer.alreadySubmitted")
                      : draftError
                        ? t("composer.saveFailed")
                        : !hasWriteRelay
                          ? t("composer.noWriteRelays")
                          : t("composer.publishFailed")}
            </Ink>
          ) : null}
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
                    fields.attachments.length >= 8
                  }
                  onPress={() => void selectMedia()}
                />
              ) : null}
              {!formatLocked ? (
                <>
                  <ComposerTool
                    icon="poll"
                    label={
                      fields.mode === "poll"
                        ? t("composer.removePollFormat")
                        : t("composer.poll")
                    }
                    selected={fields.mode === "poll"}
                    disabled={editorLocked || !canTogglePoll}
                    onPress={() => toggleFormat("poll")}
                  />
                  <ComposerTool
                    icon="documentFile"
                    label={
                      fields.mode === "article"
                        ? t("composer.removeArticleFormat")
                        : t("composer.article")
                    }
                    selected={fields.mode === "article"}
                    disabled={editorLocked || !canToggleArticle}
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
              {fields.mode !== "poll" && postTextBytes > 0 ? (
                <Ink
                  kind="caption"
                  accessibilityLabel={t("composer.byteCount", {
                    count: postTextBytes,
                    limit: 8192,
                  })}
                  style={[styles.count, postTextTooLong && styles.feedback]}
                >
                  {t("composer.byteFraction", {
                    count: postTextBytes,
                    limit: 8192,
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

function ComposerTool({
  icon,
  label,
  selected = false,
  disabled = false,
  onPress,
}: {
  icon: IconName;
  label: string;
  selected?: boolean;
  disabled?: boolean;
  onPress: () => void;
}) {
  const { colors } = useTheme();
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={label}
      accessibilityState={{ selected, disabled }}
      disabled={disabled}
      style={({ pressed }) => [
        styles.tool,
        selected && styles.toolSelected,
        disabled && !selected && styles.toolDisabled,
        pressed && styles.pressed,
      ]}
      onPress={() => {
        tapFeedback();
        onPress();
      }}
    >
      <Icon
        name={icon}
        size={21}
        color={colors.accent}
        weight={selected ? "fill" : "regular"}
      />
    </Pressable>
  );
}
function hasContent(content: SocialDraftContent) {
  switch (content.kind) {
    case "post":
    case "reply":
    case "quote":
      return Boolean(
        content.post.text ||
        content.post.attachments.length ||
        content.post.sensitive,
      );
    case "poll":
      return Boolean(
        content.poll.question ||
        content.poll.choices.some(({ label }) => label),
      );
    case "article":
      return Boolean(
        content.article.title ||
        content.article.summary ||
        content.article.text,
      );
  }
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
  context: {
    alignSelf: "flex-start",
    maxWidth: "100%",
    borderRadius: radius.control,
    backgroundColor: colors.recessed,
    flexDirection: "row",
    alignItems: "center",
    gap: space.xs,
    paddingHorizontal: space.md,
    paddingVertical: space.xs,
  },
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
  pollOptions: {
    gap: space.xs,
    padding: space.xs,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: colors.line,
    borderRadius: radius.group,
    backgroundColor: colors.grouped,
  },
  choiceRow: {
    flexDirection: "row",
    alignItems: "center",
    borderRadius: radius.input,
    backgroundColor: colors.recessed,
    minHeight: 46,
    paddingStart: space.xs,
  },
  choiceNumber: {
    minWidth: 29,
    textAlign: "center",
    fontVariant: ["tabular-nums"],
  },
  choiceInput: {
    flex: 1,
    minHeight: 44,
    paddingStart: 0,
    paddingEnd: space.xs,
    color: colors.text,
    fontSize: 16,
    textAlign: "auto",
  },
  addChoice: {
    flexDirection: "row",
    alignItems: "center",
    gap: space.xs,
    paddingHorizontal: space.sm,
    minHeight: 44,
    alignSelf: "flex-start",
    borderRadius: radius.control,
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
  attachments: { gap: space.xs },
  attachmentRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: space.sm,
    paddingStart: space.md,
    backgroundColor: colors.recessed,
    borderRadius: radius.control,
  },
  attachmentLabel: { flex: 1 },
  pendingCard: { padding: space.md, gap: space.md },
  pendingInfo: { flexDirection: "row", alignItems: "center", gap: space.md },
  pendingCopy: { flex: 1, gap: space.xs },
  pendingActions: {
    flexDirection: "row",
    flexWrap: "wrap",
    justifyContent: "flex-end",
    gap: space.xs,
  },
  preview: {
    width: 58,
    height: 58,
    borderRadius: radius.input,
    backgroundColor: colors.recessed,
    alignItems: "center",
    justifyContent: "center",
  },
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
  tool: {
    minWidth: 44,
    minHeight: 44,
    borderRadius: radius.control,
    alignItems: "center",
    justifyContent: "center",
  },
  toolSelected: { backgroundColor: colors.selected },
  toolDisabled: { opacity: 0.35 },
  pressed: { backgroundColor: colors.pressed },
  count: {
    color: colors.muted,
    fontVariant: ["tabular-nums"],
    marginHorizontal: space.xs,
  },
}));
