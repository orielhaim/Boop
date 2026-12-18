import { Image } from "expo-image";
import { Pressable, View } from "react-native";
import { StyleSheet } from "react-native-unistyles";
import { useTranslation } from "react-i18next";
import {
  Action,
  Card,
  Icon,
  IconButton,
  type IconName,
  Ink,
  tapFeedback,
} from "@/components/ui/kit";
import { radius, space, useTheme } from "@/theme";
import type { SocialComposer } from "./use-composer";
function hostLabel(origin: string) {
  try {
    return new URL(origin).host;
  } catch {
    return origin;
  }
}

export function ComposerMedia({ editor }: { editor: SocialComposer }) {
  const {
    fields,
    editorLocked,
    setFields,
    pendingAsset,
    setPendingAsset,
    uploading,
    attachmentServer,
    active,
    confirmMedia,
  } = editor;
  const { colors } = useTheme();
  const { t } = useTranslation("social");
  return (
    <>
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
              {uploading ? t("composer.uploading") : t("composer.addToPost")}
            </Action>
          </View>
        </Card>
      ) : null}
    </>
  );
}
export function ComposerFeedback({ editor }: { editor: SocialComposer }) {
  const {
    attachmentError,
    draftError,
    publishError,
    receiptCheckFailed,
    alreadySubmitted,
    active,
    hasWriteRelay,
  } = editor;
  const { t } = useTranslation("social");
  return (
    <>
      {attachmentError ||
      draftError ||
      publishError ||
      receiptCheckFailed ||
      alreadySubmitted ||
      (active && !hasWriteRelay) ? (
        <Ink kind="caption" accessibilityRole="alert" style={styles.feedback}>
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
    </>
  );
}
export function ComposerTool({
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

const styles = StyleSheet.create(({ colors }) => ({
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

  feedback: { color: colors.danger, marginVertical: space.xs },
}));
