import { FeatureScreen } from "@/components/navigation/feature-screen";
import Following from "@/components/social/following";

export default function Social() {
  return (
    <FeatureScreen feature="social">
      <Following />
    </FeatureScreen>
  );
}
