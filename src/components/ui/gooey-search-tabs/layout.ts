export const searchSize = 48;
export const searchGap = 8;
export const trackInset = 4;

// One inset on either end of the track. Fractional widths keep the last
// selection flush with the end even if the available space is indivisible.
export function tabGeometry(width: number, count: number, fontScale: number) {
  const track = Math.max(0, width - searchSize - searchGap);
  const slot = count > 0 ? Math.max(0, track - 2 * trackInset) / count : 0;
  const mode =
    slot >= 24 + 42 * fontScale
      ? "both"
      : slot >= 46 * fontScale
        ? "text"
        : "icon";
  return { track, slot, mode, fullLabels: slot >= 26 + 110 * fontScale };
}
