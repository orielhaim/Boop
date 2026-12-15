import { ScreenHeader } from "@/components/navigation/screen-header";
import { useMemo, useState, useSyncExternalStore } from "react";
import { useTranslation } from "react-i18next";
import { GlassInput } from "@/components/glassyui/glass-input";
import { ListGroup, ListRow } from "@/components/ui/list-group";
import { Action, Empty, Screen } from "@/components/ui/kit";
import { useBlockAction } from "@/components/ui/privacy-actions";
import { parsePublicKey, toNpub } from "@/core/identity/keys";
import { useContactDirectory } from "@/db/contacts";
import { namespaces } from "@/i18n";
import { useLocal } from "@/services/local-context";

function BlockedRow({
  publicKey,
  title,
}: {
  publicKey: string;
  title: string;
}) {
  const action = useBlockAction(publicKey);
  return (
    <ListRow
      title={title}
      detail={`${toNpub(publicKey).slice(0, 19)}…`}
      value={action.label}
      onPress={action.disabled ? undefined : action.onPress}
    />
  );
}

export default function BlockedUsers() {
  const { t } = useTranslation(namespaces);
  const {
    identity,
    privacy: { blocks },
  } = useLocal();
  const [filter, setFilter] = useState("");
  const target = parsePublicKey(filter);
  const action = useBlockAction(target ?? "");
  const query = filter.trim().toLowerCase();
  const snapshot = useSyncExternalStore(blocks.subscribe, blocks.snapshot);
  const { byKey } = useContactDirectory();
  const people = useMemo(
    () =>
      (snapshot.status === "ready" ? [...snapshot.keys] : []).map((key) => ({
        key,
        name: byKey.get(key)?.name.trim(),
        address: toNpub(key),
      })),
    [snapshot, byKey],
  );
  const matches = people.filter(
    ({ key, name, address }) =>
      key.includes(query) ||
      address.includes(query) ||
      name?.toLowerCase().includes(query),
  );
  return (
    <Screen
      navigationHeader={<ScreenHeader title={t("security:blockedUsers")} />}
    >
      <GlassInput
        value={filter}
        onChangeText={setFilter}
        placeholder={t("security:searchBlocked")}
        accessibilityLabel={t("security:searchBlocked")}
      />
      {target && target !== identity.publicKey && !action.blocked && (
        <Action disabled={action.disabled} onPress={action.onPress}>
          {t("security:block")}
        </Action>
      )}
      {snapshot.status === "unavailable" && (
        <Action onPress={blocks.retry}>{t("common:retry")}</Action>
      )}
      {snapshot.status !== "ready" ? (
        <Empty
          icon="lock"
          title={t(
            snapshot.status === "loading"
              ? "security:loadingBlocked"
              : "security:blockedUnavailable",
          )}
          detail=""
        />
      ) : matches.length ? (
        <ListGroup>
          {matches.map(({ key, name, address }) => (
            <BlockedRow
              key={key}
              publicKey={key}
              title={name || `${address.slice(0, 23)}…`}
            />
          ))}
        </ListGroup>
      ) : (
        <Empty icon="lock" title={t("security:noBlocked")} detail="" />
      )}
    </Screen>
  );
}
