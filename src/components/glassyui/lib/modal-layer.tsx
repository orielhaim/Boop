import { useCallback, useState, type ReactNode } from "react";
import { type ModalProps } from "react-native";
import { DialogModal } from "@/components/ui/dialog";

// Without these, iOS turns a landscape screen back to portrait while a layer is open.
const ORIENTATIONS = [
  "portrait",
  "portrait-upside-down",
  "landscape",
  "landscape-left",
  "landscape-right",
] satisfies ModalProps["supportedOrientations"];

/**
 * Whether a layer is on screen. It turns true with `open` and stays true until the layer calls
 * `hide` at the end of its exit, so the exit can play. Under Reduce Motion it turns false at once.
 */
export function useLayerPresence(open: boolean, reduceMotion: boolean) {
  const [present, setPresent] = useState(open);

  if (open && !present) setPresent(true);

  if (!open && present && reduceMotion) setPresent(false);

  const hide = useCallback(() => setPresent(false), []);

  return [present, hide] as const;
}

type ModalLayerHostProps = {
  children: ReactNode;
  /** Android's back button and the web's Escape key. */
  onRequestClose: () => void;
};

/** React Native's Modal, set up for a layer that draws its own scrim and animates itself. */
export function ModalLayerHost({
  children,
  onRequestClose,
}: ModalLayerHostProps) {
  return (
    <DialogModal
      animationType="none"
      navigationBarTranslucent
      onRequestClose={onRequestClose}
      statusBarTranslucent
      supportedOrientations={ORIENTATIONS}
      transparent
    >
      {children}
    </DialogModal>
  );
}
