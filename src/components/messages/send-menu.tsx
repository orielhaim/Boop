import {
  Send,
  type IMessage,
  type SendProps,
} from "@kesha-antonov/react-native-chat";
import { useEffect, useState } from "react";
import { Keyboard } from "react-native";
import { useTranslation } from "react-i18next";
import { GlassDropdown } from "@/components/glassyui/glass-dropdown";

export type SendMenuProps<T extends IMessage> = SendProps<T> & {
  onOpenLater: () => void;
};

export function SendMenu<T extends IMessage>({
  onOpenLater,
  ...props
}: SendMenuProps<T>) {
  const [open, setOpen] = useState(false);
  const { t } = useTranslation("messages");
  useEffect(() => {
    if (!open) return;
    const keyboard = Keyboard.addListener("keyboardDidHide", () =>
      setOpen(false),
    );
    return () => keyboard.remove();
  }, [open]);

  // Chat Kit owns ordinary sends and suppresses the tap following a long press.
  // The in-window overlay preserves the composer's input connection.
  return (
    <GlassDropdown open={open} onOpenChange={setOpen}>
      <GlassDropdown.Trigger activation="manual" glass={false}>
        <Send
          {...props}
          sendButtonProps={{
            ...props.sendButtonProps,
            hitSlop: props.sendButtonProps?.hitSlop ?? 6,
            ...(open && { enabled: false }),
            accessibilityState: {
              ...props.sendButtonProps?.accessibilityState,
              expanded: open,
            },
            onLongPress: (...args) => {
              props.sendButtonProps?.onLongPress?.(...args);
              setOpen(true);
            },
            accessibilityActions: [
              ...(props.sendButtonProps?.accessibilityActions ?? []).filter(
                (action) => action.name !== "longpress",
              ),
              { name: "longpress", label: t("sendOptions") },
            ],
            onAccessibilityAction: (event) => {
              props.sendButtonProps?.onAccessibilityAction?.(event);
              if (event.nativeEvent.actionName === "longpress") setOpen(true);
            },
          }}
        />
      </GlassDropdown.Trigger>
      <GlassDropdown.Content placement="above" alignment="end">
        <GlassDropdown.Item icon="timedLock" onSelect={onOpenLater}>
          {t("openLater")}
        </GlassDropdown.Item>
      </GlassDropdown.Content>
    </GlassDropdown>
  );
}
