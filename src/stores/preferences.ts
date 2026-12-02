import { create } from "zustand";

export type ThemeChoice = "system" | "light" | "dark";
export const themes: ThemeChoice[] = ["system", "light", "dark"];
export const favoritesDisplayKey = "contacts.favorites-display";
export const favoritesDisplays = ["cool", "boring"] as const;
export type FavoritesDisplay = (typeof favoritesDisplays)[number];
export const defaultFavoritesDisplay: FavoritesDisplay = "cool";

export const useAppPreferences = create<{
  theme: ThemeChoice;
  haptics: boolean;
  favoritesDisplay: FavoritesDisplay;
}>(() => ({
  theme: "system",
  haptics: true,
  favoritesDisplay: defaultFavoritesDisplay,
}));
