import * as Clipboard from "expo-clipboard";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { View } from "react-native";
import { StyleSheet } from "react-native-unistyles";
import {
  GlassSheet,
  GlassSheetContent,
} from "@/components/glassyui/glass-sheet";
import { Ink } from "@/components/ui/kit";
import { CompactAction } from "@/components/ui/messenger-ui";
import { AddressSheetContent } from "./address-sheet";

export function ProfileIdentitySheet({
  address,
  nip05,
  verified,
  mode,
  onChange,
}: {
  address: string;
  nip05?: string | null;
  verified: boolean;
  mode: "details" | "qr" | null;
  onChange: (mode: "details" | "qr" | null) => void;
}) {
  const { t } = useTranslation("contacts");
  const [copied, setCopied] = useState<boolean>();
  return (
    <GlassSheet
      open={mode !== null}
      onOpenChange={(open) => {
        if (!open) {
          onChange(null);
          setCopied(undefined);
        }
      }}
    >
      <GlassSheetContent>
        <AddressSheetContent
          address={address}
          title={mode === "qr" ? undefined : t("identityDetails")}
          showQr={mode === "qr"}
          onShowQr={() => onChange("qr")}
          details={
            mode !== "qr" && (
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
                        verified
                          ? "nip05VerifiedDetail"
                          : "nip05UnverifiedDetail",
                      )}
                    </Ink>
                    {copied !== undefined && (
                      <Ink kind="caption" accessibilityLiveRegion="polite">
                        {t(
                          copied ? "identifierCopied" : "identifierCopyFailed",
                        )}
                      </Ink>
                    )}
                  </View>
                )}
                <Ink kind="label" style={styles.publicKey}>
                  {t("publicKeyLabel")}
                </Ink>
              </>
            )
          }
        />
      </GlassSheetContent>
    </GlassSheet>
  );
}

const styles = StyleSheet.create(({ space }) => ({
  section: { gap: space.xs },
  identifierRow: { flexDirection: "row", alignItems: "center", gap: space.sm },
  identifier: { flex: 1, gap: space.xs },
  claim: { writingDirection: "ltr" },
  publicKey: { marginBottom: -space.sm },
}));
