import { ScreenHeader } from "@/components/navigation/screen-header";
import { AddressSheetContent } from "@/components/people/address-sheet";
import { usePerson } from "@/components/people/use-person";
import { PersonAvatar } from "@/components/people/person-avatar";
import { ProfileBannerArtwork } from "@/components/people/profile-banner-artwork";
import { router } from "expo-router";
import { useTranslation } from "react-i18next";
import { View } from "react-native";
import { StyleSheet } from "react-native-unistyles";
import { useIdentitySheet } from "@/components/people/identity-sheet";
import { useDialog } from "@/components/ui/dialog";
import { ListGroup, ListRow } from "@/components/ui/list-group";
import { Card, Ink, Screen } from "@/components/ui/kit";
import { toNpub } from "@/core/identity/keys";
import { namespaces } from "@/i18n";
import { useChatsEnabled, useLocal } from "@/services/local-context";

export default function Identity() {
  const { t } = useTranslation(namespaces);
  const { identity, storedAccounts, selectStoredAccount } = useLocal();
  const chats = useChatsEnabled();
  const showSheet = useIdentitySheet();
  const dialog = useDialog();
  const { name, photo, profile } = usePerson(identity.publicKey, false);

  function switchAccount(key: string) {
    void dialog.show({
      title: t("security:replaceIdentity"),
      message: t("security:replacementWarning"),
      actions: [
        { label: t("common:cancel"), tone: "cancel" },
        {
          label: t("security:replaceIdentity"),
          run: async () => selectStoredAccount(key),
        },
      ],
    });
  }

  return (
    <Screen
      compact
      navigationHeader={<ScreenHeader title={t("settings:identity")} />}
    >
      <Card>
        <View style={styles.cover}>
          <ProfileBannerArtwork identityKey={identity.publicKey} />
        </View>
        <View style={styles.profile}>
          <View style={styles.avatar}>
            <PersonAvatar
              publicKey={identity.publicKey}
              name={name}
              photo={photo}
              hasName={!!profile?.name}
              size="lg"
            />
          </View>
          <View style={styles.heading}>
            <Ink kind="heading" numberOfLines={2}>
              {name}
            </Ink>
            <Ink kind="caption" muted>
              {t("settings:publicAddress")}
            </Ink>
          </View>
        </View>
        <AddressSheetContent
          address={identity.npub}
          showQr={false}
          onShowQr={() => showSheet("qr")}
        />
      </Card>
      {chats && (
        <ListGroup>
          <ListRow
            icon="lock"
            title={t("messages:marmot.backups")}
            onPress={() => router.push("/settings/identity/backup")}
          />
        </ListGroup>
      )}
      {storedAccounts.length > 0 && (
        <ListGroup title={t("security:storedIdentities")}>
          {storedAccounts.map((account) => {
            const address = toNpub(account.key);
            return (
              <ListRow
                key={account.key}
                icon="key"
                title={`${address.slice(0, 14)}…${address.slice(-8)}`}
                detail={account.signedOut ? t("messenger:signIn") : undefined}
                onPress={() => switchAccount(account.key)}
              />
            );
          })}
        </ListGroup>
      )}
      <ListGroup>
        <ListRow
          icon="download"
          title={t("security:exportIdentityKey")}
          onPress={() =>
            router.push({
              pathname: "/settings/identity-keys",
              params: { mode: "export" },
            })
          }
        />
        <ListRow
          icon="key"
          title={t("security:importIdentityKey")}
          onPress={() => router.push("/settings/identity-keys")}
        />
      </ListGroup>
    </Screen>
  );
}

const styles = StyleSheet.create(({ space, radius, colors }) => ({
  cover: { height: 78 },
  profile: {
    flexDirection: "row",
    alignItems: "center",
    paddingHorizontal: space.md,
    gap: space.md,
    marginTop: -space.xl,
  },
  avatar: {
    borderRadius: radius.round,
    backgroundColor: colors.raised,
    padding: space.xs,
  },
  heading: { flex: 1, paddingTop: space.xl + space.xs },
}));
