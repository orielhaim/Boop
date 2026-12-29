import { requireNativeModule } from "expo-modules-core";

// The bounded local decoder works before a protected account is opened,
// including on the initial NIP-21 deep link. Hints are never authority.
export function decodeIdentityReference(reference: string) {
  return requireNativeModule<{
    decodeIdentityReference(
      value: string,
    ): { key: string; relays: string[] } | null;
  }>("BoopMarmot").decodeIdentityReference(reference);
}
