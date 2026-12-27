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

type AttachmentRowProps = {
  label: string;
  position: number;
  imageUri?: string;
  image: boolean;
  spoiler?: boolean;
  disabled: boolean;
  onSpoiler(): void;
  onRemove(): void;
};

function AttachmentRow({
  label,
  position,
  imageUri,
  image,
  spoiler,
  disabled,
  onSpoiler,
  onRemove,
}: AttachmentRowProps) {
  const { t } = useTranslation("social");
  const { colors } = useTheme();
  return (
    <View style={styles.attachmentRow}>
      {image && imageUri ? (
        <Image
          source={{ uri: imageUri }}
          style={styles.preview}
          contentFit="cover"
          cachePolicy="none"
          blurRadius={spoiler ? 12 : 0}
          recyclingKey={imageUri}
        />
      ) : (
        <View style={styles.preview}>
          <Icon
            name={image ? "media" : "play"}
            color={colors.accent}
            size={20}
          />
        </View>
      )}
      <Ink kind="caption" numberOfLines={2} style={styles.attachmentLabel}>
        {label}
      </Ink>
      {image && (
        <ComposerTool
          icon="eyeOff"
          selected={spoiler}
          disabled={disabled}
          label={t(spoiler ? "composer.removeSpoiler" : "composer.addSpoiler", {
            position,
          })}
          onPress={onSpoiler}
        />
      )}
      <IconButton
        icon="trash"
        tone="plain"
        disabled={disabled}
        label={t("composer.removeMedia") + " · " + position}
        onPress={onRemove}
      />
    </View>
  );
}

export function ComposerMedia({ editor }: { editor: SocialComposer }) {
  const {
    fields,
    editorLocked,
    setFields,
    pendingAsset,
    pendingAssets,
    previews,
    removeAttachment,
    removePending,
    togglePendingSpoiler,
    cancelSelection,
    uploading,
    attachmentServers,
    active,
    confirmMedia,
  } = editor;
  const { t } = useTranslation("social");
  return (
    <>
      {fields.attachments.length ? (
        <View style={styles.attachments}>
          {fields.attachments.map((attachment, index) => {
            const preview = previews.get(attachment.url);
            return (
              <AttachmentRow
                key={attachment.url}
                position={index + 1}
                label={
                  attachment.alt ||
                  preview?.fileName ||
                  index + 1 + " · " + hostLabel(attachment.url)
                }
                image={attachment.mime_type.startsWith("image/")}
                imageUri={preview?.uri}
                spoiler={attachment.spoiler}
                disabled={editorLocked}
                onSpoiler={() =>
                  setFields((current) => ({
                    ...current,
                    attachments: current.attachments.map((file) =>
                      file.url === attachment.url
                        ? { ...file, spoiler: !file.spoiler }
                        : file,
                    ),
                  }))
                }
                onRemove={() => removeAttachment(attachment.url)}
              />
            );
          })}
          <Ink kind="caption" muted>
            {t("composer.mediaMayRemain")}
          </Ink>
        </View>
      ) : null}
      {pendingAsset ? (
        <Card style={styles.pendingCard}>
          {pendingAssets.length > 1 && (
            <Ink kind="label">
              {t("composer.filesSelected", { count: pendingAssets.length })}
            </Ink>
          )}
          <View style={styles.attachments}>
            {pendingAssets.map((file, index) => (
              <AttachmentRow
                key={file.uri}
                position={index + 1 + fields.attachments.length}
                label={file.fileName || file.mimeType}
                image={file.mimeType.startsWith("image/")}
                imageUri={file.uri}
                spoiler={file.spoiler}
                disabled={editorLocked}
                onSpoiler={() => togglePendingSpoiler(file.uri)}
                onRemove={() => removePending(file.uri)}
              />
            ))}
          </View>
          <Ink kind="caption" muted>
            {attachmentServers.length
              ? t("composer.uploadHost", {
                  host: attachmentServers.map(hostLabel).join(", "),
                })
              : t("composer.uploadNoHost")}
          </Ink>
          <View style={styles.pendingActions}>
            <Action
              variant="soft"
              disabled={editorLocked}
              onPress={cancelSelection}
            >
              {t("composer.cancelAttachment")}
            </Action>
            <Action
              variant="prominent"
              disabled={editorLocked || !active || !attachmentServers.length}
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
          {attachmentError
            ? t(
                (
                  {
                    uncertain: "composer.uploadUncertain",
                    failed: "composer.attachmentFailed",
                    large: "composer.attachmentLarge",
                    unsupported: "composer.unsupportedMedia",
                    rejected: "composer.uploadRejected",
                    duplicate: "composer.duplicateMedia",
                  } as const
                )[attachmentError],
              )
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
    paddingStart: space.xs,
    paddingVertical: space.xs,
    backgroundColor: colors.recessed,
    borderRadius: radius.control,
  },
  attachmentLabel: { flex: 1 },
  pendingCard: { padding: space.md, gap: space.md },
  pendingActions: {
    flexDirection: "row",
    flexWrap: "wrap",
    justifyContent: "flex-end",
    gap: space.xs,
  },
  preview: {
    width: 44,
    height: 44,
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
