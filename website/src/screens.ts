import type { ImageMetadata } from "astro";

const images = import.meta.glob<ImageMetadata>(
  "../../screenshots/android/*.png",
  {
    eager: true,
    import: "default",
  },
);

export function screen(name: string) {
  const image = images[`../../screenshots/android/${name}.png`];
  if (!image) throw new Error(`Missing Android capture: ${name}`);
  return image;
}
