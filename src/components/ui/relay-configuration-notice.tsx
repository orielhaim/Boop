import { router } from "expo-router";
import { useSyncExternalStore } from "react";
import { useTranslation } from "react-i18next";
import { useLocal } from "@/services/local-context";
import { ListGroup, ListRow } from "./list-group";

export function RelayConfigurationNotice({
  feature,
}: {
  feature: "chats" | "calls";
}) {
  const { accountRelays } = useLocal();
  const { t } = useTranslation("connections");
  const { lists, eligible } = useSyncExternalStore(
    accountRelays.subscribe,
    accountRelays.snapshot,
  );
  const available = eligible.some(
    (relay) =>
      relay.purposes.includes(feature) &&
      (feature === "calls"
        ? relay.read || relay.discovery
        : relay.read && relay.write),
  );
  if (!lists || available) return null;
  return (
    <ListGroup>
      <ListRow
        title={t(
          feature === "calls" ? "callsRelayRequired" : "chatsRelayRequired",
        )}
        detail={t("configureRelays")}
        icon="connection"
        onPress={() => router.push("/settings/connections")}
      />
    </ListGroup>
  );
}
