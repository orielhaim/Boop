import { useCallback, useState } from "react";
import { useTranslation } from "react-i18next";
import { useDialog } from "@/components/ui/dialog";
import { ListGroup, ListRow } from "@/components/ui/list-group";
import { toNpub } from "@/core/identity/keys";
import type { MarmotGroupDetails } from "@/core/marmot/native";
import { useContactDirectory } from "@/db/contacts";
import { namespaces, resolveLanguage } from "@/i18n";
import { formatDateTime, isolateText } from "@/i18n/format";
import { useLocal } from "@/services/local-context";
import { useMarmotQuery, useMarmotRefresh } from "./use-marmot-query";

const PAGE_SIZE = 12;

export function GroupInvitations({
  group,
  members,
  visible,
  initialOpen,
}: {
  group: string;
  members: MarmotGroupDetails["members"];
  visible: boolean;
  initialOpen: boolean;
}) {
  const { t, i18n } = useTranslation(namespaces);
  const dialog = useDialog();
  const { marmotChats } = useLocal();
  const [expanded, setExpanded] = useState(initialOpen);
  const [limit, setLimit] = useState(PAGE_SIZE);
  const read = useCallback(
    () => marmotChats.invitationReport(group),
    [group, marmotChats],
  );
  const query = useMarmotQuery(
    read,
    "inviteDeliveryChanged",
    group,
    expanded && visible,
  );
  const { value, refresh, active, busy } = query;
  const { byKey } = useContactDirectory(active);

  // Deliveries have events. A plan can also change before any Welcome
  // exists, for example when a batch exhausts its directory retries.
  useMarmotRefresh(query, value?.active && !query.error ? 10_000 : undefined);

  const names = new Map(
    active
      ? members.map(
          (person) => [person.id, person.name || person.npub] as const,
        )
      : [],
  );
  const name = (key: string) =>
    byKey.get(key)?.name || names.get(key) || isolateText(toNpub(key));
  const dismissed = (id: string) =>
    void query.run(async () => {
      await marmotChats.dismissExpiredInvitation(id);
      return read();
    });
  const report = active ? value : undefined;
  const total = report ? report.rows.length + report.expired.length : 0;
  return (
    <ListGroup>
      <ListRow
        title={t("messages:marmot.invites.title")}
        icon="connection"
        expanded={expanded}
        onPress={() => setExpanded((current) => !current)}
        detail={expanded ? t("messages:marmot.invites.help") : undefined}
        detailLines={4}
      />
      {active && query.error && (
        <ListRow
          title={t("common:retry")}
          detail={t("messages:marmot.invites.unavailable")}
          icon="refresh"
          onPress={refresh}
          disabled={busy}
        />
      )}
      {active && busy && !report && (
        <ListRow title={t("messages:marmot.invites.loading")} />
      )}
      {report && !total && !query.error && (
        <ListRow title={t("messages:marmot.invites.empty")} />
      )}
      {report?.expired.slice(0, limit).map((item) => (
        <ListRow
          key={item.id}
          icon="warning"
          title={
            item.own
              ? t("messages:marmot.invites.ownDevice")
              : name(item.account)
          }
          detail={t("messages:marmot.invites.expired", {
            date: formatDateTime(
              item.expiredAt * 1000,
              resolveLanguage(i18n.resolvedLanguage),
            ),
          })}
          detailLines={4}
          disabled={query.phase === "command"}
          onPress={() =>
            void dialog.show({
              title: t("messages:marmot.invites.dismissTitle"),
              message: t("messages:marmot.invites.dismissHelp"),
              actions: [
                { label: t("common:cancel"), tone: "cancel" },
                {
                  label: t("messages:marmot.invites.dismiss"),
                  onSelect: () => dismissed(item.id),
                },
              ],
            })
          }
        />
      ))}
      {report?.rows
        .slice(0, Math.max(0, limit - report.expired.length))
        .map((row) => {
          const status =
            row.status === "relay_accepted"
              ? t("messages:marmot.invites.stored", {
                  accepted: row.accepted,
                  total: row.devices,
                })
              : t(`messages:marmot.invites.${row.status}`);
          const reason = row.reason
            ? t(`messages:marmot.invites.${row.reason}`)
            : undefined;
          return (
            <ListRow
              key={row.account}
              title={name(row.account)}
              detail={reason ? status + " · " + reason : status}
              detailLines={5}
            />
          );
        })}
      {total > limit && (
        <ListRow
          title={t("messages:marmot.loadMore")}
          onPress={() => setLimit((n) => n + PAGE_SIZE)}
        />
      )}
    </ListGroup>
  );
}
