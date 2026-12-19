export const albumGap = 2;

export type AlbumFrame = {
  width: number;
  height: number;
  borderRadius: number;
};

/** Lay out the same ordered tiles before and after the encrypted send. Neither
 * image decoding nor a late video poster may change a row's measurements. */
export function albumFrames(count: number, width: number) {
  if (count < 2 || width < 8) return [];
  const frames: AlbumFrame[] = [];
  while (frames.length < count) {
    const remaining = count - frames.length;
    // Give three-item albums a landscape lead, and never leave a single orphan
    // in the last row of larger albums.
    const columns =
      count === 3 && !frames.length ? 1 : remaining % 3 !== 0 ? 2 : 3;
    const available = Math.floor(width) - (columns - 1) * albumGap;
    const side = Math.floor(available / columns);
    const height = columns === 1 ? Math.round(width * 0.56) : side;
    for (let i = 0; i < columns; i++) {
      frames.push({
        width: i === columns - 1 ? available - i * side : side,
        height,
        borderRadius: 6,
      });
    }
  }
  return frames;
}
