import type { ReactNode } from "react";
import { View } from "react-native";
import { StyleSheet } from "react-native-unistyles";
import { useTranslation } from "react-i18next";
import { IllustratedEmptyState } from "@/components/ui/illustrated-empty-state";
import { Icon, type IconName } from "@/components/ui/kit";
import { useTheme } from "@/theme";

type Scene =
  | "following"
  | "discover"
  | "bookmarks"
  | "liked"
  | "privateBookmarks"
  | "search"
  | "noResults"
  | "notifications"
  | "profile"
  | "thread"
  | "replies"
  | "drafts"
  | "publications"
  | "library"
  | "list"
  | "manageLists"
  | "hashtag"
  | "community"
  | "relay"
  | "unavailable";

export function SocialEmptyState({
  scene,
  title,
  detail,
  children,
}: {
  scene: Scene;
  title?: string;
  detail?: string;
  children?: ReactNode;
}) {
  const { t } = useTranslation("social");
  return (
    <IllustratedEmptyState
      artwork={<SocialArtwork scene={scene} />}
      title={title ?? t(`emptyStates.${scene}.title`)}
      detail={detail ?? t(`emptyStates.${scene}.detail`)}
      style={styles.empty}
    >
      {children}
    </IllustratedEmptyState>
  );
}

function Tile({
  x,
  y,
  w,
  h,
  tilt,
  round = false,
  raised = false,
  children,
}: {
  x: number;
  y: number;
  w: number;
  h: number;
  tilt?: string;
  round?: boolean;
  raised?: boolean;
  children?: ReactNode;
}) {
  return (
    <View
      style={[
        styles.tile,
        raised ? styles.raised : styles.recessed,
        round && styles.round,
        {
          left: x,
          top: y,
          width: w,
          height: h,
          transform: tilt ? [{ rotate: tilt }] : undefined,
        },
      ]}
    >
      {children}
    </View>
  );
}

function Mark({ name, size = 34 }: { name: IconName; size?: number }) {
  const { colors } = useTheme();
  return (
    <Icon name={name} size={size} weight="duotone" color={colors.accent} />
  );
}

function Lines({ wide = 43 }: { wide?: number }) {
  return (
    <View style={styles.lines}>
      <View style={[styles.stroke, { width: wide }]} />
      <View style={[styles.stroke, { width: wide * 0.65 }]} />
    </View>
  );
}

function Track({
  x,
  y,
  w,
  h,
  angle,
}: {
  x: number;
  y: number;
  w: number;
  h: number;
  angle?: string;
}) {
  return (
    <View
      style={[
        styles.track,
        {
          left: x,
          top: y,
          width: w,
          height: h,
          transform: angle ? [{ rotate: angle }] : undefined,
        },
      ]}
    />
  );
}

function Dot({ x, y, size = 9 }: { x: number; y: number; size?: number }) {
  return (
    <View
      style={[styles.dot, { left: x, top: y, width: size, height: size }]}
    />
  );
}

function SocialArtwork({ scene }: { scene: Scene }) {
  let composition: ReactNode;
  switch (scene) {
    case "following":
      composition = (
        <>
          <Tile x={22} y={19} w={125} h={63} tilt="-10deg">
            <Lines wide={57} />
          </Tile>
          <Tile x={73} y={69} w={116} h={57} tilt="10deg">
            <Lines />
          </Tile>
          <Tile x={51} y={43} w={113} h={64} raised>
            <Mark name="people" />
            <Lines />
          </Tile>
        </>
      );
      break;
    case "discover":
      composition = (
        <>
          <Track x={31} y={19} w={146} h={106} angle="-24deg" />
          <Track x={31} y={19} w={146} h={106} angle="28deg" />
          <Dot x={26} y={77} size={13} />
          <Dot x={163} y={45} />
          <Dot x={127} y={112} />
          <Tile x={66} y={33} w={76} h={76} round raised>
            <Mark name="compass" size={44} />
          </Tile>
        </>
      );
      break;
    case "bookmarks":
    case "privateBookmarks":
      composition = (
        <>
          <Tile x={42} y={25} w={82} h={99} tilt="-17deg">
            <Lines />
          </Tile>
          <Tile x={85} y={25} w={82} h={99} tilt="17deg">
            <Lines />
          </Tile>
          <Tile x={62} y={19} w={85} h={108} raised>
            <Mark name="bookmark" size={43} />
            <Lines wide={36} />
          </Tile>
          {scene === "privateBookmarks" && (
            <Tile x={130} y={90} w={38} h={38} round raised>
              <Mark name="timedLock" size={22} />
            </Tile>
          )}
        </>
      );
      break;
    case "search":
    case "noResults":
      composition = (
        <>
          <Tile x={30} y={38} w={123} h={65} tilt="-11deg">
            <Lines wide={69} />
          </Tile>
          <View style={styles.searchHandle} />
          <Tile x={93} y={23} w={73} h={73} round raised>
            <Mark name={scene === "search" ? "search" : "subtract"} size={36} />
          </Tile>
          <Dot x={43} y={110} />
          <Dot x={180} y={27} />
        </>
      );
      break;
    case "notifications":
      composition = (
        <>
          <Track x={40} y={9} w={126} h={126} />
          <Track x={53} y={22} w={100} h={100} />
          <Dot x={44} y={35} />
          <Dot x={152} y={94} />
          <Tile x={55} y={31} w={97} h={81} tilt="-8deg" raised>
            <Mark name="bell" size={44} />
          </Tile>
          <Tile x={141} y={31} w={29} h={29} round raised>
            <Mark name="check" size={16} />
          </Tile>
        </>
      );
      break;
    case "profile":
      composition = (
        <>
          <Track x={42} y={29} w={124} h={86} angle="-25deg" />
          <Tile x={48} y={64} w={112} h={63} raised>
            <View style={styles.portraitSpacer} />
            <Lines wide={61} />
          </Tile>
          <Tile x={71} y={15} w={66} h={66} round raised>
            <Mark name="person" size={40} />
          </Tile>
          <Dot x={146} y={36} />
          <Dot x={51} y={22} />
        </>
      );
      break;
    case "thread":
    case "replies":
      composition = (
        <>
          <View style={styles.threadStem} />
          <Tile x={32} y={15} w={116} h={41} raised>
            <Mark name="chat" size={25} />
            <Lines />
          </Tile>
          <Tile x={62} y={66} w={99} h={26} />
          <Tile x={87} y={103} w={86} h={23} />
          <Dot x={36} y={74} />
          <Dot x={36} y={110} />
        </>
      );
      break;
    case "list":
    case "library":
    case "manageLists":
    case "liked":
      composition = (
        <>
          <Tile x={57} y={20} w={93} h={104} tilt="14deg">
            <Lines wide={52} />
          </Tile>
          <Tile x={36} y={25} w={97} h={106} tilt="-10deg" raised>
            <Lines wide={53} />
            <Lines wide={53} />
            <Lines wide={53} />
          </Tile>
          <Tile x={124} y={69} w={47} h={47} round raised>
            <Mark
              name={
                scene === "liked"
                  ? "heart"
                  : scene === "library"
                    ? "archive"
                    : scene === "manageLists"
                      ? "add"
                      : "people"
              }
              size={26}
            />
          </Tile>
        </>
      );
      break;
    case "drafts":
      composition = (
        <>
          <Tile x={35} y={27} w={99} h={92} tilt="-13deg">
            <Lines wide={51} />
          </Tile>
          <Tile x={68} y={18} w={91} h={109} tilt="7deg" raised>
            <Lines wide={49} />
            <Lines wide={47} />
            <Lines wide={39} />
          </Tile>
          <Tile x={126} y={78} w={47} h={47} round raised>
            <Mark name="edit" size={26} />
          </Tile>
          <Dot x={33} y={102} />
        </>
      );
      break;
    case "publications":
      composition = (
        <>
          <Track x={28} y={42} w={150} h={66} angle="-27deg" />
          <Track x={40} y={54} w={131} h={45} angle="-27deg" />
          <Dot x={31} y={88} size={13} />
          <Dot x={164} y={42} />
          <Tile x={63} y={34} w={82} h={78} tilt="-11deg" raised>
            <Mark name="send" size={42} />
          </Tile>
          <Tile x={131} y={83} w={35} h={35} round raised>
            <Mark name="history" size={19} />
          </Tile>
        </>
      );
      break;
    case "hashtag":
      composition = (
        <>
          <Tile x={45} y={35} w={120} h={74} tilt="-14deg">
            <Lines />
          </Tile>
          <Tile x={65} y={23} w={81} h={99} tilt="11deg" raised>
            <Mark name="hashtag" size={45} />
          </Tile>
          <Dot x={31} y={83} />
          <Dot x={170} y={45} size={13} />
        </>
      );
      break;
    case "community":
      composition = (
        <>
          <Track x={31} y={21} w={146} h={104} angle="-20deg" />
          <Tile x={48} y={33} w={119} h={76} tilt="8deg">
            <Lines wide={58} />
          </Tile>
          <Tile x={66} y={25} w={77} h={77} round raised>
            <Mark name="people" size={40} />
          </Tile>
          <Dot x={27} y={95} />
          <Dot x={172} y={40} size={12} />
        </>
      );
      break;
    case "relay":
      composition = (
        <>
          <Track x={25} y={38} w={158} h={69} angle="-19deg" />
          <Dot x={31} y={80} size={12} />
          <Dot x={163} y={52} size={12} />
          <Tile x={56} y={30} w={96} h={84} raised>
            <Mark name="connection" size={43} />
          </Tile>
        </>
      );
      break;
    case "unavailable":
      composition = (
        <>
          <Tile x={41} y={32} w={124} h={89} tilt="-9deg">
            <Lines wide={67} />
          </Tile>
          <Tile x={76} y={26} w={69} h={69} round raised>
            <Mark name="info" size={37} />
          </Tile>
        </>
      );
      break;
  }
  return <View style={styles.scene}>{composition}</View>;
}

const styles = StyleSheet.create(({ colors, radius }) => ({
  empty: { paddingHorizontal: 20 },
  scene: { width: 208, height: 144, direction: "ltr" },
  tile: {
    position: "absolute",
    alignItems: "center",
    justifyContent: "center",
    gap: 7,
    borderRadius: radius.control,
    borderWidth: 1,
    borderColor: colors.line,
  },
  recessed: { backgroundColor: colors.recessed },
  raised: { backgroundColor: colors.raised, borderBottomWidth: 3 },
  round: { borderRadius: radius.round },
  lines: { gap: 5 },
  stroke: {
    height: 3,
    borderRadius: radius.round,
    backgroundColor: colors.line,
  },
  track: {
    position: "absolute",
    borderWidth: 1,
    borderColor: colors.line,
    borderRadius: radius.round,
  },
  dot: {
    position: "absolute",
    borderRadius: radius.round,
    backgroundColor: colors.selected,
    borderWidth: 1,
    borderColor: colors.accent,
  },
  searchHandle: {
    position: "absolute",
    left: 146,
    top: 72,
    width: 10,
    height: 44,
    borderRadius: radius.round,
    backgroundColor: colors.selected,
    transform: [{ rotate: "-43deg" }],
  },
  portraitSpacer: { height: 11 },
  threadStem: {
    position: "absolute",
    left: 40,
    top: 35,
    width: 2,
    height: 86,
    backgroundColor: colors.line,
  },
}));
