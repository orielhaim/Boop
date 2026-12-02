import { useEffect, useMemo, useState } from "react";
import { PixelRatio, useWindowDimensions } from "react-native";
import {
  clamp,
  useAnimatedReaction,
  useAnimatedStyle,
  useDerivedValue,
  useSharedValue,
  type SharedValue,
} from "react-native-reanimated";
import { useReservedRegions } from "react-native-reserved-regions";
import {
  Circle,
  drawAsImage,
  Group,
  Image,
  LinearGradient,
  loadImage,
  Paragraph,
  Rect,
  Skia,
  TextAlign,
  vec,
  type SkImage,
} from "react-native-skia";
import {
  absorptionEase,
  makeLiquidAbsorptionEffect,
  supportsDirectLiquidAbsorption,
  type LiquidBounds,
} from "react-native-liquid-engine/skia";
import { initialsOf } from "@/components/glassyui/glass-avatar";
import { avatarGradient } from "@/theme/tokens";
import { identiconCell } from "./person-avatar";

export const settingsAvatarBorder = 4;

async function prepareTexture({
  size,
  background,
  publicKey,
  name,
  photo,
  hasName,
}: {
  size: number;
  background: string;
  publicKey: string;
  name: string;
  photo?: string;
  hasName: boolean;
}) {
  // This path consumes the same authorized local photo as PersonAvatar.
  const data = /^data:image\/[\w.+-]+;base64,([\s\S]+)$/i.exec(
    photo ?? "",
  )?.[1];
  const image = await loadImage(
    data
      ? Uint8Array.from(atob(data), (character) => character.charCodeAt(0))
      : photo?.startsWith("file://")
        ? photo
        : null,
  ).catch(() => null);
  if (photo && !image) return null;

  const density = Math.min(3, PixelRatio.get());
  const side = Math.ceil(size * density);
  const inset = settingsAvatarBorder * density;
  const face = side - 2 * inset;
  const center = side / 2;
  const [light, dark] = avatarGradient(publicKey);
  const initials =
    !image && hasName
      ? Skia.ParagraphBuilder.Make({
          textAlign: TextAlign.Center,
          maxLines: 1,
          textStyle: {
            color: Skia.Color("white"),
            fontSize: face * 0.38,
            fontStyle: { weight: 600 },
          },
        })
          .addText(initialsOf(name))
          .build()
      : null;
  initials?.layout(side);
  const cell = 6 * density;
  try {
    return await drawAsImage(
      <Group>
        <Rect x={0} y={0} width={side} height={side} color={background} />
        <Circle cx={center} cy={center} r={face / 2}>
          <LinearGradient
            start={vec(inset, inset)}
            end={vec(side - inset, side - inset)}
            colors={[light, dark]}
          />
        </Circle>
        {image ? (
          <Group
            clip={{
              rect: { x: inset, y: inset, width: face, height: face },
              rx: face / 2,
              ry: face / 2,
            }}
          >
            <Image
              image={image}
              x={inset}
              y={inset}
              width={face}
              height={face}
              fit="cover"
            />
          </Group>
        ) : initials ? (
          <Paragraph
            paragraph={initials}
            width={side}
            x={0}
            y={center - initials.getHeight() / 2}
          />
        ) : (
          Array.from({ length: 25 }, (_, index) =>
            identiconCell(publicKey, index) ? (
              <Rect
                key={index}
                color="white"
                x={center + ((index % 5) - 2.5) * cell}
                y={center + (Math.floor(index / 5) - 2.5) * cell}
                width={cell}
                height={cell}
              />
            ) : null,
          )
        )}
      </Group>,
      { width: side, height: side },
    );
  } finally {
    image?.dispose();
    initials?.dispose();
  }
}

function useAvatarTexture(
  options: Parameters<typeof prepareTexture>[0] | null,
  useNative: boolean,
) {
  const [texture, setTexture] = useState<{
    options: NonNullable<typeof options>;
    value: { kind: "scroll"; png: string } | { kind: "skia"; image: SkImage };
  } | null>(null);
  useEffect(() => {
    if (!options) return;
    let cancelled = false;
    let ownedImage: SkImage | null = null;
    void prepareTexture(options)
      .then(async (image) => {
        if (cancelled || !image) {
          image?.dispose();
          return;
        }
        if (!useNative) {
          ownedImage = image;
          setTexture({ options, value: { kind: "skia", image } });
          return;
        }
        try {
          const png = await image.encodeToBase64();
          if (!cancelled)
            setTexture({ options, value: { kind: "scroll", png } });
        } finally {
          image.dispose();
        }
      })
      .catch(() => {
        if (!cancelled) setTexture(null);
      });
    return () => {
      cancelled = true;
      ownedImage?.dispose();
    };
  }, [options, useNative]);
  return texture?.options === options ? texture?.value : null;
}

export function useSettingsAvatarMotion({
  scrollY,
  scrollTag,
  source,
  top,
  bannerHeight,
  reduceMotion,
  background,
  publicKey,
  name,
  photo,
  hasName,
}: Omit<Parameters<typeof prepareTexture>[0], "size"> & {
  scrollY: SharedValue<number>;
  scrollTag: number | null;
  source: LiquidBounds | null;
  top: number;
  bannerHeight: number;
  reduceMotion: boolean;
}) {
  const regions = useReservedRegions();
  const { width, scale } = useWindowDimensions();

  // The app provider sits outside the navigation transition. Its origin
  // matches the edge-to-edge Settings overlay once the screen settles.
  const target = useMemo(() => {
    if (!source || top <= 0) return null;
    const pixel = 1 / scale;
    const fromX = source.x + source.width / 2;
    let nearest: LiquidBounds | null = null;
    let distance = Infinity;
    for (const region of regions) {
      const frame = region.frame;
      if (
        region.kind !== "occlusion" ||
        ![frame.x, frame.y, frame.width, frame.height].every(Number.isFinite) ||
        frame.x < 0 ||
        frame.x + frame.width > width + pixel ||
        frame.y < 0 ||
        frame.y + frame.height > top + pixel ||
        frame.width <= 0 ||
        frame.height <= 0 ||
        frame.width >= width / 2
      )
        continue;
      const offset = Math.abs(frame.x + frame.width / 2 - fromX);
      if (offset < distance) {
        nearest = frame;
        distance = offset;
      }
    }
    return nearest;
  }, [source, regions, top, width, scale]);
  const hasTarget = target !== null;
  const useNative = supportsDirectLiquidAbsorption();
  const effect = useMemo(
    () => (!reduceMotion && hasTarget ? makeLiquidAbsorptionEffect() : null),
    [reduceMotion, hasTarget],
  );
  const size = source?.width;
  const textureOptions = useMemo(
    () =>
      effect && size
        ? { size, background, publicKey, name, photo, hasName }
        : null,
    [effect, size, background, publicKey, name, photo, hasName],
  );
  const artwork = useAvatarTexture(textureOptions, useNative);
  const travel =
    source && target
      ? Math.max(1, source.y + source.height / 2 - target.y - target.height / 2)
      : bannerHeight;
  const texture =
    artwork?.kind === "scroll"
      ? scrollTag === null
        ? null
        : { ...artwork, scrollTag, travel }
      : artwork;
  const ready = Boolean(effect && texture && target);
  const engaged = useSharedValue(false);
  useAnimatedReaction(
    () => ({ atTop: scrollY.get() <= 0, ready }),
    ({ atTop, ready }) => {
      if (atTop || !ready) engaged.set(ready);
    },
  );
  const progress = useDerivedValue(() => {
    return clamp(scrollY.get() / (engaged.get() ? travel : bannerHeight), 0, 1);
  });
  const avatarStyle = useAnimatedStyle(() => {
    if (engaged.get()) return { opacity: 0, transform: [] };
    if (reduceMotion) return { opacity: 1, transform: [] };
    return {
      opacity: 1,
      transform: [{ scale: 1 - 0.75 * absorptionEase(0, 1, progress.get()) }],
    };
  });
  const liquidStyle = useAnimatedStyle(() => ({
    opacity: useNative || (engaged.get() && progress.get() < 1) ? 1 : 0,
  }));
  const liquid =
    source && target && effect && texture
      ? { effect, texture, source, target, progress, active: engaged }
      : null;
  return {
    avatarStyle,
    liquid,
    liquidStyle,
  };
}
