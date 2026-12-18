import { File } from "expo-file-system";
import { randomUUID } from "expo-crypto";
import { launchImageLibraryAsync } from "expo-image-picker";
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
  Platform,
  type LayoutChangeEvent,
  type TextInput,
} from "react-native";
import { KeyboardController } from "react-native-keyboard-controller";
import { useTranslation } from "react-i18next";
import {
  socialAction,
  uploadSocialAttachment,
  type SocialDraft,
  type SocialDraftContent,
  type SocialPostAttachment,
} from "@/core/social/mutations";
import type { SocialTarget } from "@/core/social/native";
import type { PrivateReplyTarget } from "@/core/social/wire";
import {
  useSocialRelays,
  useSocialSession,
} from "@/components/social/use-window";

import {
  draftPublicationToken,
  replyContent,
  isSubmitted,
  postByteLimit,
  pollByteLimit,
  utf8ByteLength,
} from "@/core/social/compose";
import { useDialog } from "@/components/ui/dialog";
import { SocialBridgeError } from "@/core/social/errors";
import { useLocal } from "@/services/local-context";

type ComposeMode = "post" | "reply" | "quote" | "poll" | "article";

type PickerAsset = {
  uri: string;
  mimeType: string | null;
  fileName: string | null;
};
type EditorFields = {
  mode: ComposeMode;
  privateTarget?: PrivateReplyTarget;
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
  bound?: PrivateReplyTarget,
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
      return replyContent(post, target, fields.privateTarget, bound);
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

function contentFields(content: SocialDraftContent): EditorFields {
  switch (content.kind) {
    case "private_reply":
      return {
        ...newFields("reply"),
        text: content.text,
        privateTarget: content.target,
      };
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

export type SocialComposer = ReturnType<typeof useSocialComposer>;
export function useSocialComposer({
  draftParam,
  requestedMode,
  privateTarget,
  target,
  focused,
  onClose,
  onSubmitted,
}: {
  draftParam?: string;
  requestedMode: "post" | "reply" | "quote";
  privateTarget?: PrivateReplyTarget;
  target?: SocialTarget;
  focused: boolean;
  onClose: () => void;
  onSubmitted: () => void;
}) {
  const { mediaSdk } = useLocal();
  const dialog = useDialog();
  const { session, status } = useSocialSession();
  const hasWriteRelay = useSocialRelays().some(({ write }) => write);

  const { t } = useTranslation("social");
  const [fields, setFields] = useState<EditorFields>(() => ({
    ...newFields(requestedMode),
    privateTarget,
  }));
  const [draftTarget, setDraftTarget] = useState<SocialTarget>();
  const [draftError, setDraftError] = useState(false);
  const [draftProgress, setDraftProgress] = useState<{
    content: SocialDraftContent;
    state: "saving" | "saved";
  }>();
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
  const effectiveTarget = draftParam ? draftTarget : target;
  const submitted = useRef(false);

  const latestDraft = useRef<SocialDraft | undefined>(undefined);
  const persistedContent = useRef<SocialDraftContent | undefined>(undefined);
  const restored = useRef(false);
  const writeQueue = useRef(Promise.resolve());
  const attachmentServer = mediaSdk.configured("attachment")[0]?.origin;
  const active = session && status === "active" ? session : undefined;
  const [original, setOriginal] = useState<{
    fields: EditorFields;
    content: SocialDraftContent;
  }>();
  const bound = privateTarget ?? original?.fields.privateTarget;
  const content = useMemo(
    () =>
      original?.fields === fields
        ? original.content
        : toContent(fields, effectiveTarget, bound),
    [fields, effectiveTarget, original, bound],
  );
  const editorLocked =
    !loaded ||
    alreadySubmitted ||
    publishing ||
    uploading ||
    receiptCheckFailed ||
    closing;
  const draftStatus =
    !editorLocked && draftProgress?.content === content
      ? draftProgress?.state
      : undefined;
  const postTextBytes = useMemo(
    () => (fields.mode === "reply" ? 0 : utf8ByteLength(fields.text)),
    [fields.mode, fields.text],
  );
  const postTextTooLong =
    fields.mode !== "poll" &&
    fields.mode !== "reply" &&
    postTextBytes > postByteLimit;
  const formatLocked =
    requestedMode !== "post" ||
    fields.mode === "reply" ||
    fields.mode === "quote";
  const canAttach =
    fields.mode === "post" ||
    (fields.mode === "reply" && !fields.privateTarget) ||
    fields.mode === "quote";
  const canChangeFormat =
    !formatLocked && !fields.sensitive && fields.attachments.length === 0;
  const canTogglePoll =
    canChangeFormat &&
    ((fields.mode === "post" && postTextBytes <= pollByteLimit) ||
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

  // The native field may attach before it is sized (notably after a popup
  // closes). Android then accepts focus but rejects the IME show request.
  const [inputLaidOut, setInputLaidOut] = useState(false);
  const onInputLayout = useCallback(
    ({ nativeEvent: { layout } }: LayoutChangeEvent) => {
      if (layout.width > 0 && layout.height > 0) setInputLaidOut(true);
    },
    [],
  );
  const focusInput = useCallback(() => {
    if (!focused || !active || editorLocked) return;
    const input = (fields.mode === "article" ? titleInput : mainInput).current;
    if (!input) return;
    if (!input.isFocused()) {
      input.focus();
    } else if (Platform.OS === "android" && !KeyboardController.isVisible()) {
      // Back can dismiss the IME while leaving this EditText focused.
      // React Native ignores focus() for the current input in that state.
      KeyboardController.setFocusTo("current");
    }
  }, [active, editorLocked, fields.mode, focused]);

  useEffect(() => {
    if (!inputLaidOut) return;
    const frame = requestAnimationFrame(focusInput);
    return () => cancelAnimationFrame(frame);
  }, [focusInput, inputLaidOut]);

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
        if (
          saved &&
          (saved.content.kind === "reply" ||
            saved.content.kind === "private_reply") ===
            (requestedMode === "reply")
        ) {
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
              setAlreadySubmitted(isSubmitted(receipt));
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
          const fields = contentFields(saved.content);
          persistedContent.current = saved.content;
          setOriginal({ fields, content: saved.content });
          setFields(fields);
          if (saved.content.kind === "reply")
            setDraftTarget(saved.content.parent);
          if (saved.content.kind === "private_reply")
            setDraftTarget({ kind: "event", id: saved.content.target.post_id });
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
  }, [active, draftParam, requestedMode]);

  useEffect(() => {
    if (
      !active ||
      !loaded ||
      editorLocked ||
      !content ||
      persistedContent.current === content ||
      (!hasContent(content) && !latestDraft.current)
    )
      return;
    let current = true;
    const timer = setTimeout(() => {
      if (exitPending.current || submitted.current) return;
      if (requestedMode !== "reply")
        setDraftProgress({ content, state: "saving" });
      void persistDraft(content)
        .then((saved) => {
          if (!current) return;
          setDraftError(false);
          if (requestedMode !== "reply")
            setDraftProgress(saved ? { content, state: "saved" } : undefined);
        })
        .catch(() => {
          if (!current) return;
          setDraftError(true);
          setDraftProgress(undefined);
        });
    }, 450);
    return () => {
      current = false;
      clearTimeout(timer);
    };
  }, [active, content, editorLocked, loaded, persistDraft, requestedMode]);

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
    if (
      !active ||
      !focused ||
      editorLocked ||
      !canPublish ||
      postTextTooLong ||
      pendingAsset ||
      submitted.current ||
      exitPending.current
    )
      return;
    submitted.current = true;
    setPublishError(false);
    setPublishing(true);
    let saved: SocialDraft | undefined;
    let sent = false;
    try {
      saved = await saveNow(true);
      if (saved) {
        const receipt = await socialAction(active, {
          kind: "publish_draft",
          id: saved.id,
          revision: saved.revision,
        });
        sent = isSubmitted(receipt);
      }
    } catch {
      if (saved) {
        try {
          const receipt = await socialAction(active, {
            kind: "publication",
            token: draftPublicationToken(saved),
          });
          sent = isSubmitted(receipt);
        } catch {
          setReceiptCheckFailed(true);
        }
      }
    }
    if (sent) {
      // Stay locked through the closing animation. The already-submitted
      // warning belongs only to a draft reopened with a previous receipt.
      onSubmitted();
      return;
    }
    submitted.current = false;
    setPublishing(false);
    setPublishError(true);
  }

  async function selectMedia() {
    if (!canAttach || editorLocked) return;
    Keyboard.dismiss();
    setAttachmentError(undefined);
    try {
      await saveNow();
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
    if (!active || !pendingAsset || !canAttach || editorLocked) return;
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
    if (exitPending.current || publishing || uploading || submitted.current)
      return;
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
      onClose();
      leaving = true;
    } finally {
      if (!leaving) {
        exitPending.current = false;
        setClosing(false);
      }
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

  return {
    fields,
    setFields,
    draftParam,
    hasWriteRelay,
    effectiveTarget,
    active,
    status,
    editorLocked,
    draftStatus,
    postTextBytes,
    postTextTooLong,
    canToggleArticle,
    canTogglePoll,
    canAttach,
    formatLocked,
    canPublish: Boolean(
      active &&
      !editorLocked &&
      canPublish &&
      !postTextTooLong &&
      !pendingAsset,
    ),
    mainInput,
    titleInput,
    focusInput,
    onInputLayout,
    publish,
    publishing,
    setText,
    selectMedia,
    pendingAsset,
    setPendingAsset,
    confirmMedia,
    attachmentServer,
    uploading,
    toggleFormat,
    closeComposer,
    closing,
    saveNow,
    setDraftError,
    targetMode,
    actionLabel,
    attachmentError,
    draftError,
    publishError,
    alreadySubmitted,
    receiptCheckFailed,
    loaded,
  };
}
function hasContent(content: SocialDraftContent) {
  switch (content.kind) {
    case "private_reply":
      return Boolean(content.text);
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
