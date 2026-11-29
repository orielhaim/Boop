import {
  AttachmentMenu,
  type AttachmentMenuRenderProps,
  ChatContext,
  type IChatContext,
  useChatContext,
} from "@kesha-antonov/react-native-chat";
import { type ReactNode, useLayoutEffect } from "react";
import { useTranslation } from "react-i18next";
import { ScrollView, View } from "react-native";
import { StyleSheet } from "react-native-unistyles";
import { useStore } from "zustand";
import { createStore } from "zustand/vanilla";
import { GlassSurface } from "@/components/glassyui/glass-surface";
import { Action, Icon } from "@/components/ui/kit";
import { namespaces } from "@/i18n";
import { space, useTheme } from "@/theme";

type AttachmentTrayRequest = AttachmentMenuRenderProps & {
  chat: IChatContext;
};

export const createAttachmentTray = () =>
  createStore<AttachmentTrayRequest | null>(() => null);

type AttachmentTrayStore = ReturnType<typeof createAttachmentTray>;

export function AttachmentTrayTrigger({
  visible,
  tabs,
  onClose,
  onSend,
  tray,
  allowed,
}: AttachmentMenuRenderProps & {
  tray: AttachmentTrayStore;
  allowed: boolean;
}) {
  const chat = useChatContext();
  useLayoutEffect(() => {
    if (visible && !allowed) onClose();
    tray.setState(
      visible && allowed ? { visible, tabs, onClose, onSend, chat } : null,
      true,
    );
  }, [allowed, chat, onClose, onSend, tabs, tray, visible]);
  useLayoutEffect(() => () => tray.setState(null, true), [tray]);
  return null;
}

export function AttachmentTrayBoundary({
  children,
  tray,
}: {
  children: ReactNode;
  tray: AttachmentTrayStore;
}) {
  const open = useStore(tray, Boolean);
  return (
    <View
      style={styles.content}
      accessibilityElementsHidden={open}
      importantForAccessibility={open ? "no-hide-descendants" : "auto"}
    >
      {children}
    </View>
  );
}

export function AttachmentTray({
  tray,
  onQuickAction,
}: {
  tray: AttachmentTrayStore;
  onQuickAction?: (action: "poll" | "tasklist" | "contact" | "timer") => void;
}) {
  const { t } = useTranslation(namespaces);
  const { colors } = useTheme();
  const request = useStore(tray);
  if (!request) return null;
  const { chat, ...menu } = request;
  return (
    <ChatContext.Provider value={chat}>
      <View style={styles.layer}>
        {onQuickAction && (
          <View
            style={[
              styles.quickActionsBar,
              { backgroundColor: colors.overlay, borderColor: colors.line },
            ]}
          >
            <ScrollView
              horizontal
              showsHorizontalScrollIndicator={false}
              contentContainerStyle={styles.quickActionsContent}
            >
              <Action
                size="sm"
                variant="soft"
                onPress={() => {
                  menu.onClose();
                  onQuickAction("poll");
                }}
              >
                <Icon name="poll" size={16} color={colors.accent} />
                {t("messages:marmot.newPoll")}
              </Action>
              <Action
                size="sm"
                variant="soft"
                onPress={() => {
                  menu.onClose();
                  onQuickAction("tasklist");
                }}
              >
                <Icon name="taskList" size={16} color={colors.accent} />
                {t("messages:marmot.newTaskList")}
              </Action>
              <Action
                size="sm"
                variant="soft"
                onPress={() => {
                  menu.onClose();
                  onQuickAction("contact");
                }}
              >
                <Icon name="person" size={16} color={colors.accent} />
                {t("messages:marmot.shareContact")}
              </Action>
              <Action
                size="sm"
                variant="soft"
                onPress={() => {
                  menu.onClose();
                  onQuickAction("timer");
                }}
              >
                <Icon name="time" size={16} color={colors.accent} />
                {t("messages:marmot.newSharedTimer")}
              </Action>
            </ScrollView>
          </View>
        )}
        <View style={styles.menuBody}>
          <AttachmentMenu
            {...menu}
            inline
            isGalleryGridEnabled={false}
            background={
              <GlassSurface
                preset="overlay"
                elevation="none"
                style={styles.background}
              />
            }
          />
        </View>
      </View>
    </ChatContext.Provider>
  );
}

const styles = StyleSheet.create({
  content: { flex: 1 },
  layer: {
    ...StyleSheet.absoluteFillObject,
    zIndex: 30,
  },
  quickActionsBar: {
    borderBottomWidth: StyleSheet.hairlineWidth,
    paddingVertical: space.xs,
  },
  quickActionsContent: {
    paddingHorizontal: space.sm,
    gap: space.xs,
  },
  menuBody: {
    flex: 1,
  },
  background: {
    ...StyleSheet.absoluteFillObject,
    borderRadius: 0,
    borderTopLeftRadius: 12,
    borderTopRightRadius: 12,
  },
});
