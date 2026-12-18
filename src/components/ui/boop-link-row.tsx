import { useTranslation } from "react-i18next";
import { Linking } from "react-native";
import { namespaces } from "@/i18n";
import { useDialog } from "./dialog";
import { Icon } from "./icon";
import { ListRow } from "./list-group";

const links = {
  website: {
    path: "/",
    label: "messenger:website",
    icon: "language",
    error: "common:dialogActionFailed",
  },
  privacy: {
    path: "/privacy",
    label: "security:privacyPolicy",
    icon: "lock",
    error: "security:privacyPolicyOpenFailed",
  },
  social: {
    path: "/social-policy",
    label: "social:terms.read",
    icon: "social",
    error: "social:terms.openFailed",
  },
} as const;

export function BoopLinkRow({ page }: { page: keyof typeof links }) {
  const { t } = useTranslation(namespaces);
  const dialog = useDialog();
  const { path, label, icon, error } = links[page];
  return (
    <ListRow
      title={t(label)}
      icon={icon}
      trailing={<Icon name="openExternal" size={18} />}
      onPress={() => {
        void Linking.openURL("https://boop.orielhaim.com" + path).catch(() =>
          dialog.show({ title: t(error), tone: "error" }),
        );
      }}
    />
  );
}
