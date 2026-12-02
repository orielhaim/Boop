import { EXPANDED_HEIGHT } from "@/components/navigation/dock-geometry";
import { createContext, type ReactNode, useContext } from "react";
import { Platform } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

const DOCK_GAP = 12;
const TabBarInsetContext = createContext<number | null>(null);

// The provider measures only the part of the tab viewport inside system bars.
export function useTabBarBottomOffset() {
  const { bottom } = useSafeAreaInsets();
  return Platform.OS === "android"
    ? bottom + DOCK_GAP
    : Math.max(bottom - 12, DOCK_GAP);
}

export function TabBarInsetProvider({
  bottomOffset,
  children,
}: {
  bottomOffset: number | null;
  children: ReactNode;
}) {
  return (
    <TabBarInsetContext.Provider value={bottomOffset}>
      {children}
    </TabBarInsetContext.Provider>
  );
}

export function useTabBarClearance(safeBottom = 0) {
  const bottomOffset = useContext(TabBarInsetContext);
  return bottomOffset === null
    ? safeBottom
    : Math.max(safeBottom, bottomOffset + EXPANDED_HEIGHT + DOCK_GAP);
}
