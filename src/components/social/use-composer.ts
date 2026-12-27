import { Directory, File, Paths } from "expo-file-system";
import { randomUUID } from "expo-crypto";
import {
  launchImageLibraryAsync,
  type ImagePickerAsset,
} from "expo-image-picker";
import {
  type ComponentRef,
  useCallback,
  useEffect,
  useEffectEvent,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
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
} from "@/core/social/mutations";
import type { SocialTarget } from "@/core/social/native";
import type { PrivateReplyTarget } from "@/core/social/wire";
import {
  useSocialRelays,
  useSocialSession,
} from "@/components/social/use-window";

import {
  draftPublicationToken,
  type EditorFields,
  newFields,
  contentFields,
  hasContent,
  toContent,
  validTopics,
  isSubmitted,
  postByteLimit,
  pollByteLimit,
  utf8ByteLength,
} from "@/core/social/compose";
import {
  attachmentLimit,
  pickedMediaType,
  publicUploadLimit,
  uploadToSocialServers,
} from "@/core/social/media";
import { useDialog } from "@/components/ui/dialog";
import { SocialBridgeError } from "@/core/social/errors";
import { useLocal } from "@/services/local-context";

type PickerAsset = {
  uri: string;
  mimeType: string;
  fileName: string | null;
  width: number | null;
  height: number | null;
  spoiler?: boolean;
};

function discardPickerFile(uri: string) {
  try {
    new File(uri).delete();
  } catch {
    /* The picker cache may have been reclaimed. */
  }
}

// The native bridge grants read access only to direct children of the picker
// cache. Keep that boundary even when a system picker returns a content grant
// or an Expo cache URL outside its usual subdirectory.
async function preparePickedFile(
  asset: ImagePickerAsset,
): Promise<PickerAsset> {
  const cache = new Directory(Paths.cache, "ImagePicker");
  const source = new File(asset.uri);
  const granted =
    Platform.OS === "android" && asset.uri.startsWith("content://");
  const owned = !granted && source.parentDirectory.uri === cache.uri;
  if (!granted && !owned && source.parentDirectory.uri !== Paths.cache.uri)
    throw new SocialBridgeError("SocialUnsafeMedia");
  let file = source;
  try {
    const mimeType = pickedMediaType(asset);
    if (!mimeType) throw new SocialBridgeError("SocialInvalidMedia");
    if ((asset.fileSize ?? source.size) > publicUploadLimit)
      throw new SocialBridgeError("SocialMediaTooLarge");
    if (!owned) {
      cache.create({ intermediates: true, idempotent: true });
      file = new File(cache, randomUUID() + source.extension);
      await source.copy(file);
    }
    const dimensions =
      Number.isSafeInteger(asset.width) &&
      Number.isSafeInteger(asset.height) &&
      asset.width > 0 &&
      asset.height > 0;
    return {
      uri: file.uri,
      mimeType,
      fileName: asset.fileName ?? null,
      width: dimensions ? asset.width : null,
      height: dimensions ? asset.height : null,
    };
  } catch (error) {
    if (owned || file !== source) discardPickerFile(file.uri);
    throw error;
  }
}

function attachmentFailure(error: unknown) {
  if (error instanceof SocialBridgeError) {
    switch (error.code) {
      case "SocialMediaTooLarge":
        return "large";
      case "SocialInvalidMedia":
        return "unsupported";
      case "SocialMediaUploadRejected":
        return "rejected";
      case "SocialMediaUploadUncertain":
        return "uncertain";
    }
  }
  return "failed";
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
  const [pendingAssets, setPendingAssets] = useState<PickerAsset[]>([]);
  const pendingAsset = pendingAssets[0];
  const [previews, setPreviews] = useState<ReadonlyMap<string, PickerAsset>>(
    () => new Map(),
  );
  const pendingFiles = useRef(new Set<string>());
  const transfer = useRef<AbortController>(undefined);
  const picker = useRef<AbortController>(undefined);
  const [uploading, setUploading] = useState(false);
  const [attachmentError, setAttachmentError] = useState<
    "failed" | "uncertain" | "large" | "unsupported" | "rejected" | "duplicate"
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
  useSyncExternalStore(mediaSdk.subscribe, mediaSdk.revision);
  const attachmentServers = mediaSdk
    .configured("attachment")
    .map((server) => server.origin);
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
  const textLimit = fields.poll ? pollByteLimit : postByteLimit;
  const postTextTooLong = fields.mode !== "reply" && postTextBytes > textLimit;
  const formatLocked =
    requestedMode !== "post" ||
    fields.mode === "reply" ||
    fields.mode === "quote";
  const canAttach = !fields.privateTarget && !bound?.parent_id;
  const topicsValid = validTopics(fields.topics);
  const canPublish =
    hasWriteRelay &&
    topicsValid &&
    content &&
    (fields.mode !== "article" || fields.title.trim()) &&
    (fields.poll
      ? fields.text.trim() &&
        fields.choices.length >= 2 &&
        fields.choices.every((choice) => choice.trim())
      : fields.mode === "quote" ||
        fields.text.trim() ||
        fields.attachments.length);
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

  function discardFile(uri: string) {
    if (!pendingFiles.current.delete(uri)) return;
    discardPickerFile(uri);
  }
  function cancelSelection() {
    if (transfer.current) return;
    for (const file of pendingAssets) discardFile(file.uri);
    setPendingAssets([]);
    setAttachmentError(undefined);
  }
  function removePending(uri: string) {
    if (transfer.current) return;
    discardFile(uri);
    setPendingAssets((current) => current.filter((item) => item.uri !== uri));
    setAttachmentError(undefined);
  }
  function togglePendingSpoiler(uri: string) {
    if (transfer.current) return;
    setPendingAssets((current) =>
      current.map((asset) =>
        asset.uri === uri && asset.mimeType.startsWith("image/")
          ? { ...asset, spoiler: !asset.spoiler }
          : asset,
      ),
    );
  }
  function removeAttachment(url: string) {
    if (editorLocked) return;
    const asset = previews.get(url);
    if (asset) {
      discardFile(asset.uri);
      setPreviews((current) => {
        const next = new Map(current);
        next.delete(url);
        return next;
      });
    }
    setFields((current) => ({
      ...current,
      attachments: current.attachments.filter((item) => item.url !== url),
    }));
  }
  useEffect(() => {
    const files = pendingFiles.current;
    return () => {
      picker.current?.abort();
      transfer.current?.abort();
      for (const uri of files) discardPickerFile(uri);
      files.clear();
    };
  }, []);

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
          if (fields.mode === "article" && !fields.identifier)
            fields.identifier = randomUUID();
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
    const remaining = attachmentLimit - fields.attachments.length;
    if (
      !canAttach ||
      editorLocked ||
      remaining <= 0 ||
      picker.current ||
      pendingAsset ||
      !active
    )
      return;
    const controller = new AbortController();
    picker.current = controller;
    Keyboard.dismiss();
    setAttachmentError(undefined);
    try {
      await saveNow().catch(() => setDraftError(true));
      if (controller.signal.aborted) return;
      const result = await launchImageLibraryAsync({
        mediaTypes: ["images", "videos"],
        allowsMultipleSelection: remaining > 1,
        selectionLimit: remaining,
        quality: 1,
        exif: false,
      });
      if (result.canceled) return;
      const selected: PickerAsset[] = [];
      for (const asset of result.assets) {
        if (pendingFiles.current.has(asset.uri)) continue;
        try {
          const file = await preparePickedFile(asset);
          if (controller.signal.aborted || selected.length >= remaining) {
            discardPickerFile(file.uri);
            continue;
          }
          pendingFiles.current.add(file.uri);
          selected.push(file);
        } catch (error) {
          if (!controller.signal.aborted)
            setAttachmentError(attachmentFailure(error));
        }
      }
      if (!controller.signal.aborted) setPendingAssets(selected);
    } catch (error) {
      if (!controller.signal.aborted)
        setAttachmentError(attachmentFailure(error));
    } finally {
      picker.current = undefined;
    }
  }

  async function confirmMedia() {
    if (
      !active ||
      !focused ||
      !pendingAsset ||
      !canAttach ||
      editorLocked ||
      transfer.current
    )
      return;
    const controller = new AbortController();
    transfer.current = controller;
    setUploading(true);
    setAttachmentError(undefined);
    const urls = new Set(fields.attachments.map(({ url }) => url));
    try {
      for (const asset of pendingAssets) {
        const uploaded = await uploadToSocialServers(
          attachmentServers,
          (origin) =>
            mediaSdk
              .configured("attachment")
              .some((server) => server.origin === origin),
          controller.signal,
          (server) =>
            uploadSocialAttachment(
              active,
              { uri: asset.uri, mime: asset.mimeType, server },
              controller.signal,
            ),
        );
        controller.signal.throwIfAborted();
        if (urls.has(uploaded.url)) {
          setAttachmentError("duplicate");
          discardFile(asset.uri);
        } else {
          urls.add(uploaded.url);
          const attachment = {
            ...uploaded,
            width: asset.width,
            height: asset.height,
            spoiler: !!asset.spoiler,
          };
          if (asset.mimeType.startsWith("image/"))
            setPreviews((current) => new Map(current).set(uploaded.url, asset));
          else discardFile(asset.uri);
          setFields((current) => ({
            ...current,
            attachments: [...current.attachments, attachment],
          }));
        }
        setPendingAssets((current) =>
          current.filter((item) => item.uri !== asset.uri),
        );
      }
    } catch (error) {
      if (!controller.signal.aborted)
        setAttachmentError(attachmentFailure(error));
    } finally {
      transfer.current = undefined;
      setUploading(false);
    }
  }

  function toggleFormat(format: "poll" | "article") {
    if (editorLocked) return;
    if (formatLocked) return;
    if (format === "poll") {
      setFields((current) => ({ ...current, poll: !current.poll }));
    } else {
      const identifier = fields.identifier || randomUUID();
      setFields((current) => ({
        ...current,
        identifier,
        mode: current.mode === "article" ? "post" : "article",
      }));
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
    textLimit,
    topicsValid,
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
    pendingAssets,
    previews,
    removeAttachment,
    removePending,
    togglePendingSpoiler,
    cancelSelection,
    confirmMedia,
    attachmentServers,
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
