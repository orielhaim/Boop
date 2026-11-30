import { Redirect, useIsFocused, useLocalSearchParams } from "expo-router";
import { useMemo } from "react";
import { useTranslation } from "react-i18next";
import { ScreenHeader } from "@/components/navigation/screen-header";
import { PersonProfile } from "@/components/people/profile";
import { SocialProfileHeader } from "@/components/social/browse-screens";
import { SocialFeed } from "@/components/social/following";
import { Screen } from "@/components/ui/kit";
import { parsePublicIdentity, parsePublicKey } from "@/core/identity/keys";
import { useFeatureEnabled, useLocal } from "@/services/local-context";

export default function PersonRoute() {
  const { identity } = useLocal();
  const social = useFeatureEnabled("social");
  const { key, reference, profileMorph, view } = useLocalSearchParams<{
    key: string;
    reference?: string;
    profileMorph?: string;
    view?: string;
  }>();
  const publicKey = typeof key === "string" ? parsePublicKey(key) : null;
  if (view === "social") {
    return social && publicKey ? (
      <PublicProfile publicKey={publicKey} />
    ) : (
      <Redirect href="/" />
    );
  }
  if (publicKey === identity.publicKey) return <Redirect href="/settings" />;
  const hint =
    typeof reference === "string" ? parsePublicIdentity(reference) : null;
  return (
    <PersonProfile
      publicKey={publicKey}
      hint={hint?.key === publicKey ? reference : undefined}
      morph={
        publicKey && profileMorph === `person:${publicKey}`
          ? profileMorph
          : undefined
      }
    />
  );
}

function PublicProfile({ publicKey }: { publicKey: string }) {
  const focused = useIsFocused();
  const { t } = useTranslation("social");
  const feed = useMemo(
    () => ({ kind: "profile" as const, public_key: publicKey }),
    [publicKey],
  );
  return (
    <Screen
      scroll={false}
      navigationHeader={<ScreenHeader title={t("profile")} />}
    >
      <SocialFeed
        feed={feed}
        active={focused}
        header={<SocialProfileHeader publicKey={publicKey} />}
      />
    </Screen>
  );
}
