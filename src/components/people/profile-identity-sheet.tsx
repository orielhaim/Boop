import * as Clipboard from "expo-clipboard";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { ScrollView, View } from "react-native";
import { StyleSheet } from "react-native-unistyles";
import { GlassSheet } from "@/components/glassyui/glass-sheet";
import { Ink } from "@/components/ui/kit";
import { CompactAction } from "@/components/ui/messenger-ui";
import { AddressSheetContent } from "./address-sheet";

type IdentityDetails = {
  address: string;
  nip05?: string | null;
  verified: boolean;
};
export function ProfileIdentitySheet({
  open,
  onOpenChange,
  ...details
}: IdentityDetails & {
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const { t } = useTranslation("contacts");
  return (
    <GlassSheet
      open={open}
      title={t("identityDetails")}
      onOpenChange={onOpenChange}
    >
      <ProfileDetails {...details} />
    </GlassSheet>
  );
}

function ProfileDetails({ address, nip05, verified }: IdentityDetails) {
  const { t } = useTranslation("contacts");
  const [copied, setCopied] = useState<boolean>();
  return (
    <ScrollView keyboardShouldPersistTaps="handled">
      <AddressSheetContent
        address={address}
        showQr
        details={
          <>
            {nip05 && (
              <View style={styles.section}>
                <View style={styles.identifierRow}>
                  <View style={styles.identifier}>
                    <Ink kind="label">{t("nip05Identifier")}</Ink>
                    <Ink selectable style={styles.claim}>
                      {nip05}
                    </Ink>
                  </View>
                  <CompactAction
                    icon="copy"
                    iconOnly
                    label={t("copyIdentifier")}
                    onPress={() => {
                      void Clipboard.setStringAsync(nip05)
                        .then(setCopied)
                        .catch(() => setCopied(false));
                    }}
                  />
                </View>
                <Ink kind="caption" muted>
                  {t(
                    verified ? "nip05VerifiedDetail" : "nip05UnverifiedDetail",
                  )}
                </Ink>
                {copied !== undefined && (
                  <Ink kind="caption" accessibilityLiveRegion="polite">
                    {t(copied ? "identifierCopied" : "identifierCopyFailed")}
                  </Ink>
                )}
              </View>
            )}
            <Ink kind="label" style={styles.publicKey}>
              {t("publicKeyLabel")}
            </Ink>
          </>
        }
      />
    </ScrollView>
  );
}

const styles = StyleSheet.create(({ space }) => ({
  section: { gap: space.xs },
  identifierRow: { flexDirection: "row", alignItems: "center", gap: space.sm },
  identifier: { flex: 1, gap: space.xs },
  claim: { writingDirection: "ltr" },
  publicKey: { marginBottom: -space.sm },
}));
