import { ScreenHeader } from "@/components/navigation/screen-header";
import { router } from "expo-router";
import { useTranslation } from "react-i18next";
import { useDialog } from "@/components/ui/dialog";
import { SettingsMenuRow } from "@/components/settings/menu-row";
import { ListGroup, ListRow } from "@/components/ui/list-group";
import { Screen } from "@/components/ui/kit";
import { usePrivacy } from "@/components/ui/privacy-actions";
import { nameOrAddress, useContacts } from "@/db/contacts";
import { namespaces } from "@/i18n";

export default function IncomingCalls() {
  const { t } = useTranslation(namespaces);
  const dialog = useDialog();
  const privacy = usePrivacy();
  const data = useContacts().filter((contact) => contact.allowIncomingVideo);
  return (
    <Screen
      navigationHeader={<ScreenHeader title={t("security:incomingCalls")} />}
    >
      <ListGroup>
        <SettingsMenuRow
          title={t("security:whoCanCall")}
          value={privacy.preferences().calls}
          options={[
            { value: "everyone", label: t("security:everyone") },
            { value: "contacts", label: t("security:contactsOnly") },
            { value: "nobody", label: t("security:nobody") },
          ]}
          onChange={(value) => {
            try {
              privacy.set("calls", value);
            } catch {
              void dialog.show({
                title: t("security:privacyWriteFailed"),
                tone: "error",
              });
            }
          }}
        />
      </ListGroup>
      <ListGroup title={t("security:videoAllowlist")}>
        {data.length ? (
          data.map((contact) => (
            <ListRow
              key={contact.publicKey}
              title={nameOrAddress(contact.name, contact.publicKey)}
              icon="person"
              onPress={() =>
                router.push({
                  pathname: "/person/[key]",
                  params: { key: contact.publicKey },
                })
              }
            />
          ))
        ) : (
          <ListRow title={t("security:noApproved")} />
        )}
      </ListGroup>
    </Screen>
  );
}
