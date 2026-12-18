import { useTranslation } from "react-i18next";
import { useDialog } from "@/components/ui/dialog";
import { namespaces } from "@/i18n";
import { isolateText } from "@/i18n/format";
import { useLocal } from "@/services/local-context";
import { removeContact } from "@/db/queries";

export function useContactRemoval() {
  const { db, lock, contacts, isCurrent } = useLocal();
  const { t } = useTranslation(namespaces);
  const dialog = useDialog();

  return (key: string, name: string, removed?: () => void) => {
    const foreground = lock.foregroundGuard();
    void dialog.show({
      title: t("messenger:confirmRemoval", { name: isolateText(name) }),
      tone: "danger",
      actions: [
        { label: t("common:cancel"), tone: "cancel" },
        {
          label: t("messenger:removePerson"),
          tone: "danger",
          run: async (signal) => {
            if (signal.aborted || !isCurrent() || !foreground()) return;
            removeContact(db, key);
            contacts.refresh();
            removed?.();
          },
        },
      ],
    });
  };
}
