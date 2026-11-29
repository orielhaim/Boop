import {
  createContext,
  type ReactNode,
  useContext,
  useEffect,
  useState,
  useSyncExternalStore,
} from "react";
import { BackHandler, StyleSheet, View, type ViewProps } from "react-native";
import {
  createAnchoredOverlayRegistry,
  type AnchoredOverlayRegistry,
} from "./anchored-overlay-registry";

export { placeAnchoredOverlay } from "./anchored-placement";
export type {
  AnchoredPlacement,
  AnchoredPlacementInput,
  AnchoredRect,
} from "./anchored-placement";
export type {
  AnchoredOverlayApi,
  AnchoredOverlayEntry,
  AnchoredOverlayRegistry,
  OverlayScope,
} from "./anchored-overlay-registry";
const AnchoredOverlayContext = createContext<AnchoredOverlayRegistry | null>(
  null,
);

/** A same-window overlay layer. Nest one inside a native modal to host overlays in that window. */
export function AnchoredOverlayProvider({ children }: { children: ReactNode }) {
  const [registry] = useState(createAnchoredOverlayRegistry);

  return (
    <AnchoredOverlayContext.Provider value={registry}>
      {children}
    </AnchoredOverlayContext.Provider>
  );
}

/** Mount next to the content in the same native window as the overlay's anchor. */
export function AnchoredOverlayHost() {
  const registry = useContext(AnchoredOverlayContext);
  if (!registry)
    throw new Error(
      "AnchoredOverlayHost must be used within AnchoredOverlayProvider",
    );
  const entries = useSyncExternalStore(
    registry.subscribe,
    registry.getSnapshot,
    registry.getSnapshot,
  );
  const present = entries.length > 0;
  useEffect(() => {
    if (!present) return;
    const back = BackHandler.addEventListener(
      "hardwareBackPress",
      registry.requestClose,
    );
    return () => back.remove();
  }, [present, registry]);
  return (
    <View
      pointerEvents="box-none"
      style={[StyleSheet.absoluteFill, styles.host]}
    >
      {entries.map((entry, index) => (
        <View
          key={entry.key}
          pointerEvents="box-none"
          style={[
            StyleSheet.absoluteFill,
            { elevation: index + 1, zIndex: index + 1 },
          ]}
        >
          {entry.scope ? entry.scope(entry.content) : entry.content}
        </View>
      ))}
    </View>
  );
}

export function AnchoredOverlayBackground({
  accessibilityElementsHidden,
  importantForAccessibility,
  ...props
}: ViewProps) {
  const registry = useAnchoredOverlay();
  const covered = useSyncExternalStore(
    registry.subscribe,
    () => registry.getSnapshot().some((entry) => entry.modal),
    () => false,
  );
  return (
    <View
      {...props}
      accessibilityElementsHidden={covered || accessibilityElementsHidden}
      importantForAccessibility={
        covered ? "no-hide-descendants" : importantForAccessibility
      }
    />
  );
}

export function useAnchoredOverlay() {
  const context = useContext(AnchoredOverlayContext);
  if (!context)
    throw new Error(
      "useAnchoredOverlay must be used within AnchoredOverlayProvider",
    );
  return context;
}

const styles = StyleSheet.create({ host: { zIndex: 1000 } });
