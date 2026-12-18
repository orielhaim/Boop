import { useState } from "react";
import { useTranslation } from "react-i18next";
import { usePersonIdentity } from "@/components/people/use-person";
import { PersonAvatar } from "@/components/people/person-avatar";
import { toNpub } from "@/core/identity/keys";
import { isolateText } from "@/i18n/format";
import { ListGroup, ListRow } from "@/components/ui/list-group";
import { namespaces } from "@/i18n";

function AdminChoice({
  member,
  checked,
  disabled,
  toggle,
}: {
  member: string;
  checked: boolean;
  disabled: boolean;
  toggle: () => void;
}) {
  const { name, contact, profile } = usePersonIdentity(member);
  return (
    <ListRow
      title={name}
      leading={
        <PersonAvatar
          name={name}
          hasName={!!(contact?.name || profile?.name)}
          publicKey={member}
        />
      }
      detail={isolateText(toNpub(member))}
      detailLines={0}
      selected={checked}
      selectionRole="checkbox"
      disabled={disabled}
      onPress={toggle}
    />
  );
}

export function GroupAdminGrants({
  members,
  selected,
  change,
  disabled,
}: {
  members: string[];
  selected: ReadonlySet<string>;
  change: (admins: Set<string>) => void;
  disabled: boolean;
}) {
  const { t } = useTranslation(namespaces);
  const [expanded, setExpanded] = useState(false);
  const [limit, setLimit] = useState(8);
  if (!members.length) return null;
  return (
    <ListGroup>
      <ListRow
        title={t("messages:marmot.inviteAdmins")}
        value={String(selected.size)}
        expanded={expanded}
        disabled={disabled}
        detail={
          expanded || selected.size
            ? t("messages:marmot.inviteAdminsHelp")
            : undefined
        }
        detailLines={5}
        onPress={() => setExpanded((value) => !value)}
      />
      {expanded &&
        members.slice(0, limit).map((member) => (
          <AdminChoice
            key={member}
            member={member}
            checked={selected.has(member)}
            disabled={disabled}
            toggle={() => {
              const next = new Set(selected);
              if (next.has(member)) next.delete(member);
              else next.add(member);
              change(next);
            }}
          />
        ))}
      {expanded && members.length > limit && (
        <ListRow
          title={t("messages:marmot.loadMore")}
          onPress={() => setLimit((n) => n + 8)}
        />
      )}
    </ListGroup>
  );
}
