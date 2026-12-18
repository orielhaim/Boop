import { Image } from "expo-image";
import { LinearGradient } from "expo-linear-gradient";
import { memo } from "react";
import { View } from "react-native";
import Svg, {
  Circle,
  Defs,
  G,
  Path,
  RadialGradient,
  Rect,
  Stop,
} from "react-native-svg";
import { StyleSheet } from "react-native-unistyles";
import { openingPalette } from "@/components/opening/brand";
import { motion, useTheme } from "@/theme";
import { avatarGradient } from "@/theme/tokens";

// The same account has the same sky in Settings, the profile and its editor.
// Keep the orbit clear of the central avatar and of the top navigation controls.
const OrbitCover = memo(function OrbitCover({
  identityKey,
}: {
  identityKey?: string;
}) {
  const { theme, colors } = useTheme();
  const palette = openingPalette[theme];
  const [from, to] = avatarGradient(identityKey);
  const dark = theme === "dark";
  const turn = ((identityKey?.charCodeAt(1) ?? 1) % 7) - 3;
  return (
    <>
      <LinearGradient
        colors={[colors.heroStart, colors.selected, colors.heroEnd]}
        start={{ x: 0.05, y: 0 }}
        end={{ x: 0.95, y: 1 }}
        style={StyleSheet.absoluteFill}
      />
      <Svg
        width="100%"
        height="100%"
        viewBox="0 0 400 190"
        preserveAspectRatio="xMidYMid slice"
      >
        <Defs>
          <RadialGradient id="planet" cx="48%" cy="92%" rx="72%" ry="84%">
            <Stop
              offset="0"
              stopColor={from}
              stopOpacity={dark ? 0.84 : 0.46}
            />
            <Stop
              offset="0.62"
              stopColor={palette.edge}
              stopOpacity={dark ? 0.27 : 0.21}
            />
            <Stop offset="1" stopColor={to} stopOpacity="0" />
          </RadialGradient>
          <RadialGradient id="sky" cx="2%" cy="25%" rx="72%" ry="82%">
            <Stop
              offset="0"
              stopColor={palette.bright}
              stopOpacity={dark ? 0.34 : 0.62}
            />
            <Stop offset="1" stopColor={palette.bright} stopOpacity="0" />
          </RadialGradient>
        </Defs>
        <Rect width="400" height="190" fill="url(#planet)" />
        <Rect width="400" height="190" fill="url(#sky)" />
        <G rotation={turn} origin="200,130">
          <Path
            d="M-25 182 C78 206 317 131 422 47"
            fill="none"
            stroke={palette.glint}
            strokeOpacity="0.46"
            strokeWidth="1.2"
          />
          <Path
            d="M-17 113 C69 169 276 200 437 173"
            fill="none"
            stroke={palette.glint}
            strokeOpacity="0.29"
          />
          <Path
            d="M-30 164 C108 121 294 101 439 155 L439 240 H-30Z"
            fill={from}
            fillOpacity="0.095"
          />
          <Path
            d="M-25 198 C89 126 256 88 415 136"
            fill="none"
            stroke={palette.glint}
            strokeOpacity="0.34"
          />
          <Circle
            cx="101"
            cy="164"
            r="8"
            fill={palette.glint}
            fillOpacity="0.21"
          />
          <Circle
            cx="101"
            cy="164"
            r="3.2"
            fill={palette.glint}
            fillOpacity="0.92"
          />
          <Circle
            cx="323"
            cy="108"
            r="5.5"
            fill={palette.glint}
            fillOpacity="0.54"
          />
          <Circle
            cx="57"
            cy="110"
            r="2"
            fill={palette.glint}
            fillOpacity="0.68"
          />
          <Circle
            cx="281"
            cy="84"
            r="1.8"
            fill={palette.glint}
            fillOpacity="0.6"
          />
          <Path
            d="M118 88 Q119 95 125 96 Q119 97 118 104 Q117 97 111 96 Q117 95 118 88 M365 144 Q366 149 370 150 Q366 151 365 156 Q364 151 360 150 Q364 149 365 144"
            fill={palette.glint}
            fillOpacity="0.8"
          />
        </G>
      </Svg>
    </>
  );
});

export function ProfileBannerArtwork({
  source,
  identityKey,
}: {
  source?: string;
  identityKey?: string;
}) {
  const { reduceTransparency, reduceMotion } = useTheme();
  return (
    <View
      pointerEvents="none"
      accessibilityElementsHidden
      importantForAccessibility="no-hide-descendants"
      style={styles.artwork}
    >
      {!reduceTransparency && <OrbitCover identityKey={identityKey} />}
      {source && (
        <Image
          source={source}
          recyclingKey={identityKey}
          contentFit="cover"
          transition={reduceMotion ? 0 : motion.image}
          style={StyleSheet.absoluteFill}
        />
      )}
    </View>
  );
}

const styles = StyleSheet.create((theme) => ({
  artwork: {
    ...StyleSheet.absoluteFill,
    overflow: "hidden",
    backgroundColor: theme.colors.selected,
  },
}));
