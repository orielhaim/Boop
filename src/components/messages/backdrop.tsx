import { LinearGradient } from "expo-linear-gradient";
import { memo } from "react";
import { Image } from "react-native";
import { StyleSheet } from "react-native-unistyles";
import type { ConversationMaterial } from "@/theme/tokens";

export const ConversationBackdrop = memo(function ConversationBackdrop({
  material,
  contours,
}: {
  material: ConversationMaterial;
  contours: boolean;
}) {
  return (
    <LinearGradient
      pointerEvents="none"
      colors={material.canvas}
      start={{ x: 0.15, y: 0 }}
      end={{ x: 0.85, y: 1 }}
      style={StyleSheet.absoluteFill}
    >
      {contours && (
        <Image
          accessible={false}
          pointerEvents="none"
          source={require("../../../assets/images/chat-contours.png")}
          resizeMode="cover"
          style={[
            StyleSheet.absoluteFill,
            styles.lines,
            { tintColor: material.contours },
          ]}
        />
      )}
    </LinearGradient>
  );
});

const styles = StyleSheet.create({
  lines: { width: "100%", height: "100%", opacity: 0.25 },
});
