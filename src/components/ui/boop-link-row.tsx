import { useTranslation } from "react-i18next";
import { Linking } from "react-native";
import { namespaces } from "@/i18n";
import { useDialog } from "./dialog";
import { Icon } from "./icon";
import { ListRow } from "./list-group";
import { useLinkMenu } from "./link-menu";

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
  const menu = useLinkMenu(page);
  const { path, label, icon, error } = links[page];
  const url = "https://boop.orielhaim.com" + path;
  const open = () => {
    void Linking.openURL(url).catch(() =>
      dialog.show({ title: t(error), tone: "error" }),
    );
  };
  return (
    <ListRow
      title={t(label)}
      icon={icon}
      trailing={<Icon name="openExternal" size={18} />}
      {...menu.bind({ url, open })}
    />
  );
}
