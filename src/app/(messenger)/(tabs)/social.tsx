import { FeatureScreen } from "@/components/navigation/feature-screen";
import Following from "@/components/social/following";
import { SocialTermsGate } from "@/components/social/terms";

export default function Social() {
  return (
    <FeatureScreen feature="social">
      <SocialTermsGate tab>
        <Following />
      </SocialTermsGate>
    </FeatureScreen>
  );
}
