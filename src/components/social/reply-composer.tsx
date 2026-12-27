import {
  useEffect,
  useEffectEvent,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { useTranslation } from "react-i18next";
import {
  Pressable,
  ScrollView,
  TextInput,
  View,
  useWindowDimensions,
} from "react-native";
import { useReanimatedKeyboardAnimation } from "react-native-keyboard-controller";
import Animated, {
  Easing,
  useAnimatedStyle,
  useSharedValue,
  withTiming,
} from "react-native-reanimated";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { StyleSheet } from "react-native-unistyles";
import { scheduleOnRN } from "react-native-worklets";
import {
  Action,
  Avatar,
  IconButton,
  Icon,
  Ink,
  tapFeedback,
} from "@/components/ui/kit";
import type { PrivateReplyTarget } from "@/core/social/wire";
import { useDialog } from "@/components/ui/dialog";
import { attachmentLimit } from "@/core/social/media";
import {
  cachedSocialReference,
  browseSocial,
  type SocialTarget,
} from "@/core/social/native";
import { isolateText } from "@/i18n/format";
import { useLocal } from "@/services/local-context";
import { space, useTheme } from "@/theme";
import {
  ComposerMedia,
  ComposerFeedback,
  ComposerTool,
} from "./composer-tools";
import { useSocialComposer, type SocialComposer } from "./use-composer";

type ReplyParent = {
  id: string;
  author: ReplyAuthor;
  expires_at: number | null;
  excerpt: string | null;
};

export type ReplyRequest = {
  entry?: "expanded" | "media";
  draftId?: string;
  target?: SocialTarget;
  parent?: ReplyParent;
  privateTarget?: PrivateReplyTarget;
  recipient?: ReplyAuthor;
};

type ReplyAuthor = {
  public_key: string;
  name: string | null;
  display_name?: string | null;
};
function ReplyAudience({
  editor,
  parent,
  allowPrivate,
}: {
  editor: SocialComposer;
  parent?: ReplyParent;
  allowPrivate: boolean;
}) {
  const { t } = useTranslation("social");
  const { colors } = useTheme();
  const dialog = useDialog();
  const { fields, editorLocked, loaded } = editor;
  const selected = fields.privateTarget;
  const locked = Boolean(selected?.parent_id);
  const available =
    allowPrivate &&
    !locked &&
    !editor.pendingAsset &&
    !fields.attachments.length &&
    !fields.sensitive;
  if (!loaded) return null;
  const disabled = !available || editorLocked;
  const select = async (value: string) => {
    if (!parent || disabled || (value === "private") === Boolean(selected))
      return;
    tapFeedback();
    if (value === "public" && fields.text.trim()) {
      const choice = await dialog.show({
        title: t("composer.makePublicTitle"),
        message: t("composer.makePublicDetail"),
        actions: [
          { label: t("composer.keepPrivate"), tone: "cancel" },
          { label: t("composer.switchPublic"), tone: "primary" },
        ],
      });
      editor.focusInput();
      if (choice !== 1) return;
    }
    editor.setFields((current) => {
      if (
        current.privateTarget !== selected ||
        current.privateTarget?.parent_id ||
        current.attachments.length ||
        current.sensitive
      )
        return current;
      return {
        ...current,
        privateTarget:
          value === "private"
            ? { post_id: parent.id, parent_id: null }
            : undefined,
      };
    });
  };
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={t(
        selected ? "composer.private_reply" : "composer.publicLabel",
      )}
      accessibilityState={{ disabled }}
      disabled={disabled}
      onPress={() => void select(selected ? "public" : "private")}
      style={({ pressed }) => [
        styles.audienceStatus,
        pressed && styles.pressed,
      ]}
    >
      <Icon
        name={selected ? "timedLock" : "language"}
        size={18}
        weight={selected ? "fill" : "regular"}
        color={colors.accent}
      />
      <Ink kind="caption" numberOfLines={1} style={styles.address}>
        {t(selected ? "composer.private" : "composer.public")}
      </Ink>
    </Pressable>
  );
}

function ParentExcerpt({
  parent,
  label,
}: {
  parent?: ReplyParent;
  label: string;
}) {
  const { t } = useTranslation("social");
  if (!parent)
    return (
      <Ink style={styles.recipient} numberOfLines={1} muted>
        {label}
      </Ink>
    );
  const name =
    parent.author.display_name?.trim() ||
    parent.author.name?.trim() ||
    t("post.unknownAuthor");
  return (
    <View style={styles.parent}>
      <View style={styles.lineColumn}>
        <Avatar
          name={name}
          publicKey={parent.author.public_key}
          size="sm"
          autoLoad={false}
        />
        <View style={styles.line} />
      </View>
      <View style={styles.copy}>
        <Ink kind="label" numberOfLines={1}>
          {name}
        </Ink>
        {parent.excerpt ? (
          <Ink numberOfLines={3}>
            {parent.excerpt.trim().replace(/\s+/gu, " ")}
          </Ink>
        ) : null}
        <Ink kind="caption" numberOfLines={1} style={styles.address}>
          {label}
        </Ink>
      </View>
    </View>
  );
}

export function ReplyComposer({
  request,
  finish,
}: {
  request: ReplyRequest;
  finish: () => void;
}) {
  const { t } = useTranslation("social");
  const { colors, reduceMotion } = useTheme();
  const { identity, initialProfile } = useLocal();
  const insets = useSafeAreaInsets();
  const { height: keyboardHeight } = useReanimatedKeyboardAnimation();
  const [draftRecipient, setRecipient] = useState<ReplyAuthor>();
  const recipient = request.recipient ?? draftRecipient;
  const [expanded, setExpanded] = useState(request.entry === "expanded");
  const [leaving, setLeaving] = useState(false);
  const [selectOnOpen, setSelectOnOpen] = useState(request.entry === "media");
  const [draftParent, setParent] = useState<ReplyParent>();
  const [expiredId, setExpiredId] = useState<string>();
  const sourceParent = request.parent ?? draftParent;
  const parent = sourceParent?.id === expiredId ? undefined : sourceParent;
  const [inputHeight, setInputHeight] = useState(44);
  const open = useSharedValue(0);
  const full = useSharedValue(0);
  const picking = useRef(false);
  const exiting = useRef(false);
  const close = () => {
    if (exiting.current) return;
    exiting.current = true;
    setLeaving(true);
    editor.mainInput.current?.blur();
    full.set(
      withTiming(0, {
        duration: reduceMotion ? 0 : 190,
        easing: Easing.out(Easing.cubic),
      }),
    );
    open.set(
      withTiming(
        0,
        { duration: reduceMotion ? 0 : 200, easing: Easing.out(Easing.quad) },
        (finished) => {
          if (finished) scheduleOnRN(finish);
        },
      ),
    );
  };
  const editor = useSocialComposer({
    requestedMode: "reply",
    draftParam: request.draftId,
    target: request.target,
    privateTarget: request.privateTarget,
    focused: !selectOnOpen && !leaving,
    onClose: close,
    onSubmitted: close,
  });

  const { active, mainInput, effectiveTarget } = editor;
  const privateTarget = editor.fields.privateTarget;
  useEffect(() => {
    if (request.parent || !active || !effectiveTarget) return;
    const controller = new AbortController();
    if (privateTarget?.parent_id) {
      void browseSocial(
        active,
        { kind: "private_reply_context", target: privateTarget },
        controller.signal,
      )
        .then((context) => {
          if (controller.signal.aborted) return;
          setParent({
            id: context.id,
            author: context.author,
            excerpt: context.excerpt,
            expires_at: context.expires_at,
          });
          setRecipient(context.recipient);
        })
        .catch(() => {
          /* Keep unavailable private context locked. */
        });
      return () => controller.abort();
    }
    void cachedSocialReference(active, effectiveTarget, controller.signal)
      .then(({ preview }) => {
        if (!controller.signal.aborted && preview?.visibility === "visible") {
          setParent({ ...preview, excerpt: preview.title || preview.excerpt });
        }
      })
      .catch(() => {
        /* A draft can still be edited without a cached parent. */
      });
    return () => controller.abort();
  }, [active, effectiveTarget, privateTarget, request.parent]);
  useEffect(() => {
    if (!parent?.expires_at) return;
    const remaining = parent.expires_at * 1000 - Date.now();
    if (remaining > 2_147_483_647) return;
    const timer = setTimeout(
      () => setExpiredId(parent.id),
      Math.max(0, remaining),
    );
    return () => clearTimeout(timer);
  }, [parent]);

  async function pick() {
    if (picking.current || exiting.current) return;
    picking.current = true;
    try {
      await editor.selectMedia();
    } finally {
      picking.current = false;
      setSelectOnOpen(false);
    }
  }
  const pickMedia = useEffectEvent(pick);
  useEffect(() => {
    if (selectOnOpen) void pickMedia();
  }, [selectOnOpen]);
  // Back and the close controls own dismissal. Android IME hide events can
  // belong to the preceding editor or the system picker.
  useLayoutEffect(() => {
    if (leaving) return;
    open.set(
      withTiming(1, {
        duration: reduceMotion ? 0 : 225,
        easing: Easing.out(Easing.cubic),
      }),
    );
  }, [leaving, open, reduceMotion]);
  useLayoutEffect(() => {
    if (leaving) return;
    full.set(
      withTiming(expanded ? 1 : 0, {
        duration: reduceMotion ? 0 : 245,
        easing: Easing.bezier(0.2, 0.8, 0.2, 1),
      }),
    );
  }, [expanded, full, leaving, reduceMotion]);

  const anchored = request.entry !== undefined && !request.draftId;
  const { height: windowHeight } = useWindowDimensions();
  const bounds = useSharedValue(windowHeight);
  const editorHeight = useSharedValue(54);
  const referenceHeight = useSharedValue(0);
  const errorHeight = useSharedValue(0);
  const heightStyle = useAnimatedStyle(() => {
    const f = full.get();
    const progress = open.get();
    const spaceBelow = Math.max(insets.bottom, -keyboardHeight.get());
    const available = Math.max(0, bounds.get() - spaceBelow);
    const gap = space.sm * (1 - f);
    const compact =
      editorHeight.get() +
      errorHeight.get() +
      (anchored ? 0 : 44) +
      48 * progress +
      2;
    return {
      height: Math.max(
        0,
        Math.min(available - gap, compact + (available - compact) * f),
      ),
      marginHorizontal: gap,
      marginBottom: gap,
      borderRadius: 28 * (1 - f),
      opacity: anchored ? 1 : progress,
      transform: [
        {
          translateY:
            -spaceBelow + (anchored || reduceMotion ? 0 : 24 * (1 - progress)),
        },
      ],
    };
  });
  const headerStyle = useAnimatedStyle(() => ({
    height: (52 + insets.top) * full.get(),
    opacity: full.get(),
  }));
  const referenceStyle = useAnimatedStyle(() => ({
    height: referenceHeight.get() * full.get(),
    opacity: full.get(),
  }));
  const recipientStyle = useAnimatedStyle(() => ({
    height: 44 * (1 - full.get()),
    opacity: 1 - full.get(),
  }));
  const toolsStyle = useAnimatedStyle(() => ({
    height: 48 * open.get(),
    opacity: open.get(),
    transform: [{ translateY: (1 - open.get()) * 8 }],
  }));
  const scrimStyle = useAnimatedStyle(() => ({ opacity: full.get() }));
  const peer = recipient ?? parent?.author;
  const name =
    peer?.display_name?.trim() ||
    peer?.name?.trim() ||
    (peer ? t("post.unknownAuthor") : undefined);
  const label = name
    ? t("composer.replyTo", { name: isolateText(name) })
    : t(privateTarget ? "composer.private_reply" : "composer.replyContext");
  const { fields, editorLocked, canPublish, actionLabel, pendingAsset } =
    editor;
  const disabled =
    editor.publishing || editor.uploading || editor.closing || leaving;
  const closeEditor = () => void editor.closeComposer();
  const size = Math.min(Math.max(44, inputHeight), expanded ? 280 : 124);
  const replyButton = (
    <Action
      size="sm"
      style={styles.submit}
      variant="prominent"
      accessibilityLabel={
        privateTarget ? t("composer.sendPrivate") : actionLabel
      }
      disabled={!canPublish || leaving}
      onPress={() => void editor.publish()}
    >
      {editor.publishing ? t("composer.reply") : actionLabel}
    </Action>
  );
  return (
    <View
      style={styles.host}
      onLayout={({ nativeEvent }) => bounds.set(nativeEvent.layout.height)}
      accessibilityViewIsModal
      pointerEvents={leaving ? "none" : "auto"}
    >
      <Animated.View
        pointerEvents="none"
        style={[styles.backdrop, scrimStyle]}
      />
      <Pressable
        accessible={false}
        style={StyleSheet.absoluteFill}
        onPress={closeEditor}
      />
      <Animated.View
        pointerEvents="box-none"
        style={[
          styles.container,
          { paddingLeft: insets.left, paddingRight: insets.right },
        ]}
      >
        <Animated.View style={[styles.sheet, heightStyle]}>
          <Animated.View
            pointerEvents={expanded ? "auto" : "none"}
            accessibilityElementsHidden={!expanded}
            importantForAccessibility={
              expanded ? "auto" : "no-hide-descendants"
            }
            style={[styles.clip, headerStyle]}
          >
            <View
              style={[styles.header, { paddingTop: space.xs + insets.top }]}
            >
              <IconButton
                icon="close"
                label={t("composer.close")}
                tone="plain"
                disabled={disabled}
                onPress={closeEditor}
              />
              {expanded ? replyButton : null}
            </View>
          </Animated.View>
          <ScrollView
            keyboardShouldPersistTaps="always"
            removeClippedSubviews={false}
            keyboardDismissMode="interactive"
            contentContainerStyle={styles.scrollContent}
            style={styles.scroll}
            bounces={false}
          >
            <Animated.View
              accessibilityElementsHidden={!expanded}
              importantForAccessibility={
                expanded ? "auto" : "no-hide-descendants"
              }
              style={[styles.clip, referenceStyle]}
            >
              <View
                style={styles.reference}
                onLayout={({ nativeEvent }) =>
                  referenceHeight.set(nativeEvent.layout.height)
                }
              >
                <ParentExcerpt parent={parent} label={label} />
              </View>
            </Animated.View>
            {!anchored ? (
              <Animated.View
                style={[styles.clip, recipientStyle]}
                pointerEvents={expanded ? "none" : "auto"}
                accessibilityElementsHidden={expanded}
                importantForAccessibility={
                  expanded ? "no-hide-descendants" : "auto"
                }
              >
                <View style={styles.context}>
                  <Ink
                    kind="caption"
                    numberOfLines={1}
                    style={styles.recipient}
                  >
                    {label}
                  </Ink>
                  <IconButton
                    icon="close"
                    label={t("composer.close")}
                    tone="plain"
                    disabled={disabled}
                    onPress={closeEditor}
                  />
                </View>
              </Animated.View>
            ) : null}
            <View
              onLayout={({ nativeEvent }) =>
                editorHeight.set(nativeEvent.layout.height)
              }
            >
              <View style={styles.row}>
                <View style={styles.avatar}>
                  <Avatar
                    name={initialProfile.name || identity.publicKey}
                    publicKey={identity.publicKey}
                    size="sm"
                    autoLoad={false}
                  />
                </View>
                <TextInput
                  ref={mainInput}
                  onLayout={editor.onInputLayout}
                  accessibilityLabel={t(
                    privateTarget
                      ? "composer.writePrivate"
                      : "media.writeReply",
                  )}
                  placeholder={t(
                    privateTarget
                      ? "composer.writePrivate"
                      : "media.writeReply",
                  )}
                  importantForAutofill={privateTarget ? "no" : "auto"}
                  placeholderTextColor={colors.muted}
                  value={fields.text}
                  editable={!editorLocked && !leaving}
                  onChangeText={editor.setText}
                  onContentSizeChange={(event) =>
                    setInputHeight(
                      Math.ceil(event.nativeEvent.contentSize.height),
                    )
                  }
                  selectionColor={colors.accent}
                  multiline
                  style={[styles.input, { height: size }]}
                />
                <IconButton
                  icon={expanded ? "exitFullscreen" : "fullscreen"}
                  label={t(
                    expanded
                      ? "composer.collapseReply"
                      : "composer.expandReply",
                  )}
                  tone="plain"
                  disabled={disabled}
                  onPress={() => {
                    setExpanded((current) => !current);
                    editor.focusInput();
                  }}
                />
              </View>
              {fields.attachments.length || pendingAsset ? (
                <View style={styles.attachments}>
                  <ComposerMedia editor={editor} />
                </View>
              ) : null}
            </View>
            {expanded ? (
              <Pressable
                accessible={false}
                onPress={() => editor.focusInput()}
                style={styles.focusSpace}
              />
            ) : null}
          </ScrollView>
          <View
            style={styles.feedback}
            onLayout={({ nativeEvent }) =>
              errorHeight.set(nativeEvent.layout.height)
            }
          >
            <ComposerFeedback editor={editor} />
          </View>
          <Animated.View style={[styles.tools, toolsStyle]}>
            <ReplyAudience
              editor={editor}
              parent={parent}
              allowPrivate={Boolean(
                parent && parent.author.public_key !== identity.publicKey,
              )}
            />
            {editor.canAttach ? (
              <ComposerTool
                icon="media"
                label={t("composer.addMedia")}
                disabled={
                  editorLocked ||
                  Boolean(pendingAsset) ||
                  fields.attachments.length >= attachmentLimit
                }
                onPress={() => void pick()}
              />
            ) : null}
            <View style={styles.grow} />
            {!expanded ? replyButton : null}
          </Animated.View>
        </Animated.View>
      </Animated.View>
    </View>
  );
}

const styles = StyleSheet.create(({ colors, space }) => ({
  host: { ...StyleSheet.absoluteFill, zIndex: 20 },
  backdrop: { ...StyleSheet.absoluteFill, backgroundColor: colors.grouped },
  container: { flex: 1, justifyContent: "flex-end" },
  sheet: {
    maxHeight: "100%",
    flexShrink: 1,
    overflow: "hidden",
    backgroundColor: colors.grouped,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: colors.line,
  },
  header: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    paddingHorizontal: space.xs,
    paddingVertical: space.xs,
  },
  audienceStatus: {
    flexDirection: "row",
    alignItems: "center",
    gap: space.xs,
    paddingHorizontal: space.sm,
    minHeight: 44,
    flexShrink: 1,
  },
  pressed: { opacity: 0.66 },
  parent: {
    flexDirection: "row",
    gap: space.sm,
    paddingHorizontal: space.sm,
    paddingTop: space.sm,
  },
  copy: { flex: 1, gap: space.xs, paddingBottom: space.sm },
  lineColumn: { alignItems: "center", gap: space.xs },
  line: { width: 2, borderRadius: 1, flex: 1, backgroundColor: colors.line },
  address: { color: colors.accent },
  recipient: { flex: 1, paddingStart: space.lg, color: colors.accent },
  context: { flexDirection: "row", alignItems: "center", paddingEnd: space.xs },
  grow: { flexGrow: 1 },
  scroll: { flex: 1 },
  clip: { overflow: "hidden" },
  reference: { position: "absolute", start: 0, end: 0, top: 0 },
  scrollContent: { flexGrow: 1 },
  row: {
    flexDirection: "row",
    alignItems: "flex-start",
    paddingStart: space.sm,
    paddingEnd: space.xs,
    gap: space.sm,
    minHeight: 54,
    paddingVertical: 5,
  },
  avatar: { paddingTop: 6 },
  input: {
    flex: 1,
    color: colors.text,
    fontSize: 16,
    lineHeight: 22,
    paddingHorizontal: 0,
    paddingVertical: 11,
    textAlignVertical: "top",
    textAlign: "auto",
  },
  attachments: { paddingHorizontal: space.md, paddingVertical: space.sm },
  focusSpace: { flexGrow: 1, minHeight: 24 },
  tools: {
    flexDirection: "row",
    alignItems: "center",
    overflow: "hidden",
    paddingStart: space.xs,
    paddingEnd: space.md,
    paddingBottom: space.xs,
  },
  submit: {
    alignSelf: "center",
    justifyContent: "center",
    marginStart: space.md,
    marginEnd: space.xs,
  },
  feedback: { paddingHorizontal: space.lg },
}));
