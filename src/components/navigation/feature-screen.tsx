import type { ReactNode } from "react";
import type { FeatureId } from "@/core/features/preferences";
import { useFeatureEnabled } from "@/services/local-context";

export function FeatureScreen({
  feature,
  children,
}: {
  feature: FeatureId;
  children: ReactNode;
}) {
  return useFeatureEnabled(feature) ? children : null;
}
