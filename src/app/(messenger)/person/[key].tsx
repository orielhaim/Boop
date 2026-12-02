import { Redirect, useLocalSearchParams } from "expo-router";
import { PersonProfile } from "@/components/people/profile";
import { parsePublicIdentity, parsePublicKey } from "@/core/identity/keys";
import { useFeatureEnabled, useLocal } from "@/services/local-context";

export default function PersonRoute() {
  const { identity } = useLocal();
  const social = useFeatureEnabled("social");
  const { key, reference, profileMorph, profileOrigin } = useLocalSearchParams<{
    key: string;
    reference?: string;
    profileMorph?: string;
    profileOrigin?: string;
  }>();
  const publicKey = typeof key === "string" ? parsePublicKey(key) : null;
  if (publicKey === identity.publicKey && !social)
    return <Redirect href="/settings" />;
  const hint =
    typeof reference === "string" ? parsePublicIdentity(reference) : null;
  return (
    <PersonProfile
      publicKey={publicKey}
      self={publicKey === identity.publicKey}
      socialOrigin={profileOrigin === "social"}
      hint={hint?.key === publicKey ? reference : undefined}
      morph={
        publicKey && profileMorph === `person:${publicKey}`
          ? profileMorph
          : undefined
      }
    />
  );
}
