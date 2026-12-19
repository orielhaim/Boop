import { router, usePathname } from "expo-router";
import { useEffect, useRef, type ReactNode } from "react";
import { View } from "react-native";
import { useStore } from "zustand";
import { videoOrigin } from "@/core/video/types";
import { useLocal } from "@/services/local-context";
import { audioNavigationScene } from "@/components/audio/mini-player";
import { FloatingVideo } from "./floating";
import { Captions } from "./captions";
import { selectedExternal } from "@/core/video/subtitles/tracks";

function VideoCoveredScene({ children }: { children: ReactNode }) {
  const { video } = useLocal();
  const covered = useStore(
    video.store,
    (state) => state.current?.presentation === "full",
  );
  return (
    <View
      collapsable={false}
      pointerEvents={covered ? "none" : "auto"}
      accessibilityElementsHidden={covered}
      importantForAccessibility={covered ? "no-hide-descendants" : "auto"}
      style={{ flex: 1 }}
    >
      {children}
    </View>
  );
}

export function videoNavigationScene(
  props: Parameters<typeof audioNavigationScene>[0],
) {
  return audioNavigationScene({
    ...props,
    children:
      props.route.name === "video-player" ? (
        props.children
      ) : (
        <VideoCoveredScene>{props.children}</VideoCoveredScene>
      ),
  });
}

export function VideoFrame({ children }: { children: ReactNode }) {
  const { video } = useLocal();
  const { current, preferences, captionAppearance } = useStore(video.store);
  const path = usePathname();
  const presentation = current?.presentation;
  const source = current?.source;
  const player = current?.player;
  const session = current?.id;
  const routed = useRef<number | undefined>(undefined);
  const external =
    current?.subtitles.rendering === "fallback"
      ? selectedExternal(current.subtitles)
      : undefined;

  useEffect(() => {
    if (presentation !== "full" || session == null) {
      routed.current = undefined;
      return;
    }
    // A native Back changes the pathname before the old route unmounts.
    // Opening is a transition of the playback session, never a response to
    // that pathname alone. Otherwise we push a second, already empty viewer.
    if (routed.current === session) return;
    routed.current = session;
    if (path === "/video-player") return;
    const origin =
      source?.kind === "attachment" && source.source.kind === "marmot"
        ? videoOrigin(source.source.target)
        : undefined;
    const navigate = path === "/incoming-file" ? router.replace : router.push;
    navigate({
      pathname: "/video-player",
      params: origin ? { origin } : {},
    });
  }, [path, presentation, session, source]);

  return (
    <>
      {children}
      {current?.presentation === "floating" &&
        path !== "/video-player" &&
        player && (
          <FloatingVideo
            key={current.id}
            player={player}
            dimensions={current.source.dimensions}
            background={current.background}
            captions={(bounds) =>
              external && (
                <Captions
                  player={player}
                  track={external}
                  offset={current.subtitles.offset}
                  appearance={captionAppearance}
                  controlsVisible={Boolean(bounds)}
                  bounds={bounds}
                  compact
                />
              )
            }
            allowPiP={current.allowPiP && preferences.pipMode === "system"}
            onPictureInPictureChange={(active) =>
              video.pictureInPicture(player, active)
            }
            title={current.source.title}
            poster={
              current.source.thumbhash
                ? { thumbhash: current.source.thumbhash }
                : undefined
            }
            onClose={() => void video.close()}
            onExpand={() => video.present("full")}
          />
        )}
    </>
  );
}
