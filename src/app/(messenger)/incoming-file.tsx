import { File } from "expo-file-system";
import { router, useIsFocused, useLocalSearchParams } from "expo-router";
import { useEffect, useState, useSyncExternalStore } from "react";
import { useTranslation } from "react-i18next";
import { View } from "react-native";
import { StyleSheet } from "react-native-unistyles";
import { ScreenHeader } from "@/components/navigation/screen-header";
import { Action, Empty, Screen } from "@/components/ui/kit";
import { LoadingStatus } from "@/components/ui/loading-status";
import { audioFile } from "@/core/audio/types";
import { isIncomingMediaIntentUri } from "@/core/video/intent";
import { openLocalVideo } from "@/core/video/open";
import { useFileApproval } from "@/components/media/file-review";
import { videoFile } from "@/core/video/types";
import { useLocal } from "@/services/local-context";

function leave() {
  if (router.canGoBack()) router.back();
  else router.replace("/");
}

export default function IncomingFileRoute() {
  const { uri: parameter } = useLocalSearchParams<{ uri?: string }>();
  const uri =
    typeof parameter === "string" && isIncomingMediaIntentUri(parameter)
      ? parameter
      : undefined;
  const { lock, isCurrent } = useLocal();
  const review = useFileApproval();
  const state = useSyncExternalStore(lock.subscribe, lock.getState);
  const focused = useIsFocused();
  const { t } = useTranslation(["video", "common"]);
  const [failure, setFailure] = useState<string>();
  const failed = !uri || failure === uri;

  useEffect(() => {
    if (!uri || failed || !focused || !state.active || state.locked) return;
    const controller = new AbortController();
    const { signal } = controller;
    async function open(value: string) {
      try {
        const file = new File(value);
        const type = file.type;
        const name = file.name;
        if (audioFile(name, type)) {
          router.replace({
            pathname: "/audio-player",
            params: { incomingAudio: value },
          });
          return;
        }
        // Android already handed this file to Boop. Sending it back to the
        // external player chooser here could reopen the same intent in a loop.
        const opened =
          videoFile(name, type) &&
          (await openLocalVideo(value, name, type, {
            review,
            signal,
            openInBoop: true,
          }));
        if (signal.aborted || !isCurrent()) return;
        if (opened === null) return leave();
        if (!opened) setFailure(value);
      } catch {
        if (!signal.aborted && isCurrent()) setFailure(value);
      }
    }
    void open(uri);
    return () => controller.abort();
  }, [failed, focused, isCurrent, review, state.active, state.locked, uri]);

  return (
    <Screen
      scroll={false}
      navigationHeader={
        <ScreenHeader title={t("viewer.title")} onBack={leave} />
      }
    >
      <View style={styles.center}>
        {failed ? (
          <Empty icon="file" title={t("settings.openFailed")} detail="">
            <Action onPress={uri ? () => setFailure(undefined) : leave}>
              {t(uri ? "common:retry" : "common:back")}
            </Action>
          </Empty>
        ) : (
          <LoadingStatus label={t("viewer.loading")} />
        )}
      </View>
    </Screen>
  );
}

const styles = StyleSheet.create(({ space }) => ({
  center: { flex: 1, padding: space.lg, justifyContent: "center" },
}));
