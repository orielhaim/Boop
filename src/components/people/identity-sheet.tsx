import { useIsFocused } from "expo-router";
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useState,
  type ReactNode,
} from "react";
import { useTranslation } from "react-i18next";
import { Keyboard, ScrollView } from "react-native";
import { GlassTray, GlassTrayScreen } from "@/components/glassyui/glass-tray";
import { useFeatureConfiguration, useLocal } from "@/services/local-context";
import { namespaces } from "@/i18n";
import { AddressScanner } from "./address-scanner";
import { AddressSheetContent } from "./address-sheet";
import { ContactEditor, RecipientPicker } from "./recipient-picker";

type SheetContent =
  "scan" | "qr" | "newConversation" | "newCall" | "addContact";
type Sheet = { open: boolean; content: SheetContent };

const IdentitySheetContext = createContext<
  ((content: SheetContent) => void) | null
>(null);
const SheetState = createContext<(Sheet & { close: () => void }) | null>(null);

export function useIdentitySheet() {
  const show = useContext(IdentitySheetContext);
  if (!show) throw new Error("IdentitySheetProvider is missing");
  return show;
}

export function IdentitySheetProvider({
  obscured,
  children,
}: {
  obscured: boolean;
  children: ReactNode;
}) {
  const { enabled } = useFeatureConfiguration();
  const [sheet, setSheet] = useState<Sheet>({ open: false, content: "qr" });
  const available =
    !obscured &&
    (sheet.content !== "newConversation" || enabled.chats) &&
    (sheet.content !== "newCall" || enabled.calls);
  if (!available && sheet.open) setSheet({ ...sheet, open: false });

  const show = useCallback(
    (content: SheetContent) => setSheet({ open: true, content }),
    [],
  );
  const close = useCallback(() => {
    Keyboard.dismiss();
    setSheet((previous) =>
      previous.open ? { ...previous, open: false } : previous,
    );
  }, []);

  return (
    <IdentitySheetContext.Provider value={show}>
      <SheetState.Provider value={available ? { ...sheet, close } : null}>
        {children}
      </SheetState.Provider>
    </IdentitySheetContext.Provider>
  );
}

// Mount under the messenger navigator so an incoming call can take over the window.
export function IdentitySheetHost() {
  const { t } = useTranslation(namespaces);
  const { identity } = useLocal();
  const focused = useIsFocused();
  const sheet = useContext(SheetState);
  useEffect(() => {
    if (!focused && sheet?.open) sheet.close();
  }, [focused, sheet]);
  if (!sheet || !focused) return null;
  const { content, open, close } = sheet;
  return (
    <GlassTray
      open={open}
      initialScreen={content}
      onOpenChange={close}
      presentation="sheet"
    >
      <GlassTrayScreen name="newConversation" title={t("messages:newChat")}>
        <RecipientPicker mode="chat" active={open} close={close} />
      </GlassTrayScreen>
      <GlassTrayScreen name="newCall" title={t("calls:newCall")}>
        <RecipientPicker mode="call" active={open} close={close} />
      </GlassTrayScreen>
      <GlassTrayScreen name="addContact" title={t("navigation:addContact")}>
        <ContactEditor close={close} />
      </GlassTrayScreen>
      <GlassTrayScreen name="scan" title={t("navigation:scan")}>
        <AddressScanner open={open} close={close} />
      </GlassTrayScreen>
      <GlassTrayScreen name="scanCall" title={t("calls:scanToCall")}>
        <AddressScanner open={open} forCall close={close} />
      </GlassTrayScreen>
      <GlassTrayScreen name="qr" title={t("settings:yourAddress")}>
        <ScrollView keyboardShouldPersistTaps="handled">
          <AddressSheetContent address={identity.npub} showQr />
        </ScrollView>
      </GlassTrayScreen>
    </GlassTray>
  );
}
