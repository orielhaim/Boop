import {
  AttachmentMenu,
  type AttachmentMenuRenderProps,
  ChatContext,
  type IChatContext,
  useChatContext,
} from "@kesha-antonov/react-native-chat";
import { type ReactNode, useLayoutEffect } from "react";
import { useTranslation } from "react-i18next";
import { View } from "react-native";
import { StyleSheet } from "react-native-unistyles";
import { useStore } from "zustand";
import { createStore } from "zustand/vanilla";
import { GlassSurface } from "@/components/glassyui/glass-surface";
import { Icon } from "@/components/ui/kit";
import type { MarmotUpload } from "@/core/marmot/native";
import { useGallerySelection } from "./embedded-gallery";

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
  onContact,
  onMedia,
  draft,
}: {
  tray: AttachmentTrayStore;
  onContact: () => void;
  onMedia: (files: MarmotUpload[], caption: string) => Promise<boolean>;
  draft: string;
}) {
  const request = useStore(tray);
  if (!request) return null;
  return (
    <OpenTray
      request={request}
      onContact={onContact}
      onMedia={onMedia}
      draft={draft}
    />
  );
}

function OpenTray({
  request,
  onContact,
  onMedia,
  draft,
}: {
  request: AttachmentTrayRequest;
  onContact: () => void;
  onMedia: (files: MarmotUpload[], caption: string) => Promise<boolean>;
  draft: string;
}) {
  const { t } = useTranslation("navigation");
  const { chat, ...menu } = request;
  const gallery = useGallerySelection({
    onSend: onMedia,
    onClose: menu.onClose,
    draft,
  });
  return (
    <ChatContext.Provider value={chat}>
      <View style={styles.layer} accessibilityViewIsModal>
        <AttachmentMenu
          {...menu}
          inline
          isGalleryGridEnabled={false}
          galleryQuality={1}
          panelHeight={{ gallery: gallery.panelHeight }}
          mediaSelection={gallery.selection}
          renderPanel={({ tab, openGallery }) =>
            tab === "gallery" ? gallery.panel(openGallery) : null
          }
          extraAction={{
            label: t("contact"),
            icon: (color, size) => (
              <Icon name="person" color={color} size={size} />
            ),
            onPress: () => {
              menu.onClose();
              onContact();
            },
          }}
          renderBackground={() => (
            <GlassSurface
              preset="overlay"
              elevation="none"
              style={styles.background}
            />
          )}
        />
      </View>
    </ChatContext.Provider>
  );
}

const styles = StyleSheet.create({
  content: { flex: 1 },
  layer: {
    ...StyleSheet.absoluteFillObject,
    // Chat Kit reverses the tab row itself for an RTL chat.
    direction: "ltr",
    zIndex: 30,
  },
  background: {
    ...StyleSheet.absoluteFillObject,
    borderRadius: 0,
    borderTopLeftRadius: 12,
    borderTopRightRadius: 12,
  },
});
