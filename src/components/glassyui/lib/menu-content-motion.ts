import type { AnchoredRect } from "./anchored-placement";
import type { readMenuMorph } from "./menu-morph";

export function menuForegroundBlur({
  travel,
  rows,
  blur,
}: Pick<ReturnType<typeof readMenuMorph>, "travel" | "rows" | "blur">) {
  "worklet";
  if (travel >= 0.995 && blur <= 0.015) return 0;
  const rowPresence = Math.min(1, Math.max(0, travel) * 6);
  const rowBlur = 5 * (1 - Math.min(1, Math.max(0, rows))) * rowPresence;
  return Math.min(9, 5 * Math.min(1, Math.max(0, blur)) + rowBlur);
}

export function projectMenuContent(
  field: AnchoredRect,
  layout: AnchoredRect,
  zoom: number,
) {
  "worklet";
  return {
    translateX: field.x + field.width / 2 - layout.x - layout.width / 2,
    translateY: field.y + field.height / 2 - layout.y - layout.height / 2,
    scaleX: (zoom * field.width) / Math.max(1, layout.width),
    scaleY: (zoom * field.height) / Math.max(1, layout.height),
  };
}
