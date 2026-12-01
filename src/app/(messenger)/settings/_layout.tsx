import { BlankStack } from "react-native-screen-transitions/expo-router";
import { useNavigationMotion } from "@/components/navigation/motion";
import { navigationScene } from "@/components/navigation/scene";
import { SocialSettingsProvider } from "@/components/settings/social-settings-state";
import { useChatsEnabled, useFeatureEnabled } from "@/services/local-context";

export const unstable_settings = { anchor: "index" };

export default function SettingsLayout() {
  const chatsEnabled = useChatsEnabled();
  const socialEnabled = useFeatureEnabled("social");
  const { push } = useNavigationMotion();

  return (
    <SocialSettingsProvider>
      <BlankStack screenOptions={push} screenLayout={navigationScene}>
        <BlankStack.Screen name="index" />
        <BlankStack.Screen name="devices" />
        <BlankStack.Screen name="connections" />
        <BlankStack.Screen name="connections/relays/[relay]" />
        <BlankStack.Screen name="connections/relays/add" />
        <BlankStack.Screen name="connections/relays/published" />
        <BlankStack.Screen
          name="identity-keys"
          options={{ gestureEnabled: false }}
        />
        <BlankStack.Protected guard={socialEnabled}>
          <BlankStack.Screen name="social/index" />
          <BlankStack.Screen name="social/engagement" />
          <BlankStack.Screen name="social/content-types" />
          <BlankStack.Screen name="social/muted-accounts" />
          <BlankStack.Screen name="social/muted-words" />
          <BlankStack.Screen name="social/muted-hashtags" />
          <BlankStack.Screen name="social/hidden-posts" />
          <BlankStack.Screen name="social/notifications" />
          <BlankStack.Screen name="social/search-privacy" />
        </BlankStack.Protected>
        <BlankStack.Protected guard={chatsEnabled}>
          <BlankStack.Screen name="identity/backup" />
          <BlankStack.Screen name="language/translation/index" />
          <BlankStack.Screen name="language/translation/target" />
          <BlankStack.Screen name="language/translation/excluded" />
          <BlankStack.Screen name="language/translation/models" />
          <BlankStack.Screen name="language/voice-transcription/index" />
          <BlankStack.Screen name="language/voice-transcription/models" />
        </BlankStack.Protected>
      </BlankStack>
    </SocialSettingsProvider>
  );
}
