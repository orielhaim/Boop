import { AudioFrame } from "@/components/audio/mini-player";
import { IncomingShareHost } from "@/components/messages/incoming-share";
import { chatStackRouter } from "@/components/navigation/chat-stack-router";
import { Platform } from "react-native";
import {
  BlankStack,
  type BlankStackNavigationOptions,
} from "react-native-screen-transitions/expo-router";
import { useNavigationMotion } from "@/components/navigation/motion";
import {
  ChatNavigationProvider,
  ChatSceneBackdrop,
} from "@/components/navigation/profile-reopen";
import { ProfilePhotoControls } from "@/components/people/profile-photo-controls";
import { IdentitySheetHost } from "@/components/people/identity-sheet";
import { Easing } from "react-native-reanimated";
import { useTheme } from "@/theme";
import {
  marmotChatScene,
  profileMorphParam,
} from "@/core/marmot/conversation-route";
import { useChatsEnabled, useFeatureEnabled } from "@/services/local-context";
import { VideoFrame, videoNavigationScene } from "@/components/video/host";
import { SocialReplyProvider } from "@/components/social/reply";
import { useSocialTermsAccepted } from "@/components/social/terms";

const audioPlayerOptions: BlankStackNavigationOptions = {
  gestureEnabled: false,
  transitionSpec: {
    open: { duration: 0 },
    close: { duration: 180, easing: Easing.in(Easing.quad) },
  },
  screenStyleInterpolator: ({ current, layouts }) => {
    "worklet";
    if (current.route.name !== "audio-player" || !current.closing) return null;
    return {
      content: {
        transform: [
          { translateY: (1 - current.progress) * layouts.screen.height },
        ],
      },
    };
  },
};

export const unstable_settings = { anchor: "(tabs)" };

export default function MessengerLayout() {
  const chats = useChatsEnabled();
  const social = useFeatureEnabled("social");
  const socialTermsAccepted = useSocialTermsAccepted();
  const { reduceMotion } = useTheme();
  const { push, chat, detail, media, modal, profileMorph } =
    useNavigationMotion();

  return (
    <AudioFrame>
      <VideoFrame>
        <ChatNavigationProvider>
          <SocialReplyProvider enabled={social && socialTermsAccepted}>
            <BlankStack
              UNSTABLE_router={
                Platform.OS === "web" ? undefined : chatStackRouter
              }
              screenOptions={push}
              screenLayout={videoNavigationScene}
              sceneContainer={ChatSceneBackdrop}
            >
              {/* The inbox must already be painted when a chat or its profile closes. */}
              <BlankStack.Screen
                name="(tabs)"
                options={{ inactiveBehavior: "keep" }}
              />
              <BlankStack.Screen name="settings" />
              <BlankStack.Screen name="downloads" />
              <BlankStack.Screen
                name="video-player"
                options={{ ...media, gestureEnabled: false }}
              />
              <BlankStack.Screen
                name="audio-player"
                options={
                  reduceMotion
                    ? {
                        ...audioPlayerOptions,
                        transitionSpec: {
                          open: { duration: 0 },
                          close: { duration: 0 },
                        },
                      }
                    : audioPlayerOptions
                }
              />
              <BlankStack.Screen
                name="person/[key]"
                options={({ route }) =>
                  profileMorphParam(route.params) ? profileMorph : detail
                }
              />
              <BlankStack.Screen
                name="profile-photo/[key]"
                options={{
                  ...media,
                  overlayShown: true,
                  overlay: ProfilePhotoControls,
                }}
              />
              <BlankStack.Protected guard={social}>
                <BlankStack.Screen
                  name="social-browse/[view]"
                  options={{ ...push, inactiveBehavior: "keep" }}
                />
              </BlankStack.Protected>
              <BlankStack.Protected guard={social && socialTermsAccepted}>
                <BlankStack.Screen
                  name="social-compose"
                  options={{ ...modal, gestureEnabled: false }}
                />
                <BlankStack.Screen name="social-compose/drafts" />
                <BlankStack.Screen name="social-compose/publications" />
              </BlankStack.Protected>
              <BlankStack.Protected guard={chats}>
                <BlankStack.Screen
                  name="chat/[key]"
                  dangerouslySingular={(_, params) =>
                    typeof params?.key === "string"
                      ? JSON.stringify([
                          params.key,
                          params.view,
                          params.messageTarget,
                        ])
                      : undefined
                  }
                  options={({ route }) => {
                    const params = route.params;
                    if (params && "view" in params && params.view === "details")
                      return profileMorphParam(params) ? profileMorph : detail;
                    if (params && "view" in params && params.view === "edit")
                      return { ...push, gestureEnabled: false };
                    if (params && "key" in params && params.key === "new-group")
                      return { ...push, gestureEnabled: false };
                    // Hidden BlankStack scenes disconnect effects, including the live chat window.
                    if (marmotChatScene(route)?.kind === "conversation")
                      return chat;
                    return push;
                  }}
                />
                <BlankStack.Screen name="requests" />
                <BlankStack.Screen
                  name="shared-media"
                  options={{ ...push, inactiveBehavior: "keep" }}
                />
              </BlankStack.Protected>
            </BlankStack>
            <IdentitySheetHost />
            {Platform.OS === "android" && <IncomingShareHost />}
          </SocialReplyProvider>
        </ChatNavigationProvider>
      </VideoFrame>
    </AudioFrame>
  );
}
