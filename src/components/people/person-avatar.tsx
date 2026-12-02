import Svg, { Path } from "react-native-svg";
import {
  GlassAvatar,
  type GlassAvatarSize,
} from "@/components/glassyui/glass-avatar";

export function identiconCell(publicKey: string, index: number) {
  const column = index % 5;
  const bit = Math.floor(index / 5) * 3 + Math.min(column, 4 - column);
  return Number.parseInt(publicKey[bit], 16) % 2 === 1;
}

function Identicon({ publicKey, size }: { publicKey: string; size: number }) {
  let path = "";
  for (let index = 0; index < 25; index++) {
    if (identiconCell(publicKey, index)) {
      path += `M${index % 5} ${Math.floor(index / 5)}h1v1h-1Z`;
    }
  }
  return (
    <Svg width={size} height={size} viewBox="0 0 5 5">
      <Path d={path} fill="#fff" />
    </Svg>
  );
}

export function PersonAvatar({
  publicKey,
  name,
  photo,
  hasName,
  animateArrival,
  size = "md",
}: {
  publicKey: string;
  name: string;
  photo?: string;
  hasName: boolean;
  animateArrival?: boolean;
  size?: GlassAvatarSize;
}) {
  const pattern = hasName ? undefined : (
    <Identicon
      publicKey={publicKey}
      size={size === "xl" || size === "xxl" ? 30 : 15}
    />
  );
  return (
    <GlassAvatar
      name={name}
      identityKey={publicKey}
      src={photo}
      size={size}
      fallback={pattern}
      animateArrival={animateArrival}
    />
  );
}
