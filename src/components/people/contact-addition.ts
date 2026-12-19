import { useNavigation } from "expo-router";
import { useTranslation } from "react-i18next";
import { AccessibilityInfo, Keyboard } from "react-native";
import { useDialog } from "@/components/ui/dialog";
import { saveContact } from "@/db/queries";
import { namespaces } from "@/i18n";
import { isolateText } from "@/i18n/format";
import { useLocal } from "@/services/local-context";

export function useContactAddition() {
  const { db, lock, privacy, profiles, contacts, identity, isCurrent } =
    useLocal();
  const { t } = useTranslation(namespaces);
  const dialog = useDialog();
  const navigation = useNavigation();

  return (
    key: string,
    name: string,
    allowed?: () => boolean,
    added?: () => void,
  ) => {
    const foreground = lock.foregroundGuard();
    function eligible() {
      return (
        isCurrent() &&
        foreground() &&
        navigation.isFocused() &&
        key !== identity.publicKey &&
        !privacy.isBlocked(key) &&
        !contacts.get(key) &&
        (!allowed || allowed())
      );
    }
    if (!eligible()) return;
    void dialog.show({
      title: t("contacts:confirmAdd", { name: isolateText(name) }),
      actions: [
        { label: t("common:cancel"), tone: "cancel" },
        {
          label: t("contacts:addToContacts"),
          tone: "primary",
          onSelect: () => {
            if (!eligible()) return;
            try {
              saveContact(db, key, profiles.profile(key)?.name?.trim() ?? "");
              contacts.refresh();
              added?.();
              Keyboard.dismiss();
              AccessibilityInfo.announceForAccessibility(t("common:saved"));
            } catch {
              void dialog.show({
                title: t("contacts:saveError"),
                tone: "error",
              });
            }
          },
        },
      ],
    });
  };
}
