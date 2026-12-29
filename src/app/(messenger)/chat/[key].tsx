import { useSyncExternalStore } from "react";
import { useLocal } from "@/services/local-context";
import { ScreenHeader } from "@/components/navigation/screen-header";
import { useLocalSearchParams } from "expo-router";
import { useTranslation } from "react-i18next";
import {
  MarmotConversationScreen,
  OpenMarmotDirect,
} from "@/components/messages/marmot-conversation";
import {
  MarmotGroupDetailsScreen,
  NewMarmotGroup,
} from "@/components/messages/marmot-group";
import { Empty, Screen } from "@/components/ui/kit";
import { parsePublicKey } from "@/core/identity/keys";
import { namespaces } from "@/i18n";

export default function ChatRoute() {
  const { t } = useTranslation(namespaces);
  const { key, view, messageTarget, profileMorph, openingPeer } =
    useLocalSearchParams<{
      key?: string;
      view?: string;
      messageTarget?: string;
      profileMorph?: string;
      openingPeer?: string;
    }>();
  const { marmotChats, marmotSession } = useLocal();
  const requested =
    typeof key === "string"
      ? /^marmot-([a-f0-9]{2,512})$/u.exec(key)?.[1]
      : undefined;
  const group = useSyncExternalStore(
    marmotSession.subscribe,
    () => requested && marmotChats.conversationKey(requested),
  );
  if (key === "new-group") return <NewMarmotGroup />;
  if (typeof key === "string") {
    if (group)
      return view === "details" || view === "call" || view === "edit" ? (
        <MarmotGroupDetailsScreen
          key={`${group}:${view}`}
          id={group}
          editing={view === "edit"}
          morph={
            view === "details" && profileMorph === `group:${group}`
              ? profileMorph
              : undefined
          }
        />
      ) : (
        <MarmotConversationScreen
          key={messageTarget ? `${group}:${messageTarget}` : group}
          id={group}
          openingPeer={
            typeof openingPeer === "string"
              ? (parsePublicKey(openingPeer) ?? undefined)
              : undefined
          }
          messageTarget={messageTarget}
          initialPanel={view === "search" ? view : undefined}
        />
      );
    const peer = parsePublicKey(key);
    if (peer) return <OpenMarmotDirect key={peer} peer={peer} />;
  }
  const title = t("messages:unavailable");
  return (
    <Screen navigationHeader={<ScreenHeader title={title} />}>
      <Empty icon="chat" title={title} detail={t("messages:unavailableHint")} />
    </Screen>
  );
}
