import { Image } from "expo-image";
import { useTranslation } from "react-i18next";
import { ScrollView, View } from "react-native";
import { StyleSheet } from "react-native-unistyles";
import { ScreenHeader } from "@/components/navigation/screen-header";
import { Action, Icon, Ink, Screen } from "@/components/ui/kit";
import { LoadingStatus } from "@/components/ui/loading-status";
import { radius, space } from "@/theme";

const artwork = require("../../../assets/images/chat-opening.webp");

type State =
  | { kind: "opening"; recipient?: string }
  | { kind: "unavailable"; detail: string; retry?: () => void };

export function ChatOpening({
  title,
  state,
  onBack,
  pending,
}: {
  title: string;
  state: State;
  onBack?: () => void;
  pending?: readonly { token: string; text: string }[];
}) {
  const { t } = useTranslation(["messages", "common"]);
  return (
    <Screen
      scroll={false}
      navigationHeader={<ScreenHeader title={title} onBack={onBack} />}
    >
      <ScrollView contentContainerStyle={styles.content}>
        <View style={styles.illustration} accessible={false}>
          <View style={styles.halo} />
          <Image
            source={artwork}
            contentFit="contain"
            accessible={false}
            style={styles.artwork}
          />
        </View>
        {state.kind === "opening" ? (
          <>
            <LoadingStatus label={t("messages:marmot.openingChat")} />
            {state.recipient ? (
              <Ink kind="heading" style={styles.copy} numberOfLines={2}>
                {state.recipient}
              </Ink>
            ) : null}
          </>
        ) : (
          <>
            <Ink
              kind="heading"
              style={styles.copy}
              accessibilityLiveRegion="polite"
            >
              {t("messages:unavailable")}
            </Ink>
            <Ink muted style={styles.copy}>
              {state.detail}
            </Ink>
            {state.retry ? (
              <Action variant="prominent" onPress={state.retry}>
                {t("common:retry")}
              </Action>
            ) : null}
          </>
        )}
        {pending?.map(({ token, text }) => (
          <View key={token} style={styles.pending}>
            <Ink style={styles.pendingText}>{text}</Ink>
            <View
              accessible
              accessibilityLabel={t("messages:messagePending")}
              testID="message-status-pending"
            >
              <Icon name="time" size={16} />
            </View>
          </View>
        ))}
      </ScrollView>
    </Screen>
  );
}

const styles = StyleSheet.create(({ colors }) => ({
  content: {
    flexGrow: 1,
    justifyContent: "center",
    alignItems: "center",
    gap: space.md,
    paddingHorizontal: space.xxl,
    paddingBottom: space.xxl,
  },
  illustration: {
    width: 216,
    maxWidth: "100%",
    aspectRatio: 1,
    justifyContent: "center",
    alignItems: "center",
  },
  halo: {
    width: "78%",
    aspectRatio: 1,
    borderRadius: radius.round,
    borderWidth: 1,
    borderColor: colors.line,
    backgroundColor: colors.recessed,
  },
  artwork: { position: "absolute", width: "100%", height: "100%" },
  copy: { maxWidth: 320, textAlign: "center" },
  pending: {
    flexDirection: "row",
    alignItems: "center",
    alignSelf: "stretch",
    gap: space.sm,
    padding: space.md,
    borderRadius: radius.card,
    backgroundColor: colors.recessed,
  },
  pendingText: { flex: 1 },
}));
