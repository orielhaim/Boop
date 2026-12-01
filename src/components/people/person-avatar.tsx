import { View } from "react-native";
import { StyleSheet } from "react-native-unistyles";
import {
  GlassAvatar,
  type GlassAvatarSize,
} from "@/components/glassyui/glass-avatar";

export function identiconCell(publicKey: string, index: number) {
  const column = index % 5;
  const bit = Math.floor(index / 5) * 3 + Math.min(column, 4 - column);
  return Number.parseInt(publicKey[bit], 16) % 2 === 1;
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
  const cell = size === "xl" || size === "xxl" ? 6 : 3;
  const pattern = hasName ? undefined : (
    <View style={[styles.pattern, { width: cell * 5 }]}>
      {Array.from({ length: 25 }, (_, index) => {
        return (
          <View
            key={index}
            style={{
              width: cell,
              height: cell,
              backgroundColor: identiconCell(publicKey, index)
                ? "#fff"
                : undefined,
            }}
          />
        );
      })}
    </View>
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

const styles = StyleSheet.create({
  pattern: { flexDirection: "row", flexWrap: "wrap", direction: "ltr" },
});
