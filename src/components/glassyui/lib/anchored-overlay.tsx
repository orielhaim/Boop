import {
  createContext,
  type ComponentRef,
  type ReactNode,
  useCallback,
  useContext,
  useEffect,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import {
  BackHandler,
  StyleSheet,
  useWindowDimensions,
  View,
  type ViewProps,
} from "react-native";
import type { AnchoredRect } from "./anchored-placement";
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
const AnchoredOverlayFrameContext = createContext<AnchoredRect | null>(null);

export function useAnchoredOverlayFrame() {
  return useContext(AnchoredOverlayFrameContext);
}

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
  const host = useRef<ComponentRef<typeof View>>(null);
  const window = useWindowDimensions();
  const [frame, setFrame] = useState<AnchoredRect | null>(null);
  const measure = useCallback(() => {
    host.current?.measureInWindow((x, y, width, height) => {
      if (!host.current || width <= 0 || height <= 0) return;
      setFrame((previous) =>
        previous?.x === x &&
        previous.y === y &&
        previous.width === width &&
        previous.height === height
          ? previous
          : { x, y, width, height },
      );
    });
  }, []);
  useEffect(measure, [measure, present, window.height, window.width]);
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
      ref={host}
      collapsable={false}
      onLayout={measure}
      pointerEvents="box-none"
      style={[StyleSheet.absoluteFill, styles.host]}
    >
      <AnchoredOverlayFrameContext.Provider value={frame}>
        {frame &&
          entries.map((entry, index) => (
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
      </AnchoredOverlayFrameContext.Provider>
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
