use nostr::prelude::{Event, EventId, Kind, PublicKey, RelayUrl, Tag, UnsignedEvent};
use rusqlite::{Connection, OptionalExtension};
use serde_json::Value;

use crate::{SocialError, host::parse_account, protocol, publication, relay::RelayEndpoint};

#[derive(Clone, Copy, Debug, PartialEq, Eq, uniffi::Enum)]
pub enum IdentityKind {
    Profile,
    Follows,
    RelayDeclaration,
    Mutes,
}

impl IdentityKind {
    pub(crate) fn event_kind(self) -> Kind {
        match self {
            Self::Profile => Kind::Metadata,
            Self::Follows => Kind::ContactList,
            Self::RelayDeclaration => Kind::RelayList,
            Self::Mutes => Kind::MuteList,
        }
    }

    pub(crate) fn from_kind(kind: Kind) -> Option<Self> {
        match kind {
            Kind::Metadata => Some(Self::Profile),
            Kind::ContactList => Some(Self::Follows),
            Kind::RelayList => Some(Self::RelayDeclaration),
            Kind::MuteList => Some(Self::Mutes),
            _ => None,
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, uniffi::Enum)]
pub enum ProfileField {
    Name,
    DisplayName,
    About,
    Picture,
    Banner,
    Nip05,
    Lud16,
    Website,
}

impl ProfileField {
    fn key(self) -> &'static str {
        match self {
            Self::Name => "name",
            Self::DisplayName => "display_name",
            Self::About => "about",
            Self::Picture => "picture",
            Self::Banner => "banner",
            Self::Nip05 => "nip05",
            Self::Lud16 => "lud16",
            Self::Website => "website",
        }
    }
}

#[derive(Clone, Debug, PartialEq, Eq, uniffi::Enum)]
pub enum IdentityBase {
    Current { event_id: String },
    Initialize,
}

#[derive(Clone, Debug, PartialEq, Eq, uniffi::Enum)]
pub enum IdentityChange {
    SetProfileField {
        field: ProfileField,
        value: Option<String>,
    },
    SetFollow {
        pubkey: String,
        following: bool,
    },
    SetRelay {
        url: String,
        read: bool,
        write: bool,
    },
    SetMutedAccount {
        pubkey: String,
        muted: bool,
    },
    SetMuteListEntry {
        entry: crate::ListEntry,
        privacy: crate::ListPrivacy,
        present: bool,
    },
}

#[derive(Clone, uniffi::Record)]
pub struct HostIdentityRequest {
    pub version: u16,
    pub account: String,
    pub generation: u64,
    pub base: IdentityBase,
    pub change: IdentityChange,
    pub unsigned_json: Option<String>,
}

pub(crate) fn migrate(db: &Connection) -> Result<(), SocialError> {
    db.execute_batch(
        "CREATE TABLE host_identity_receipts (
            token TEXT PRIMARY KEY,
            request TEXT NOT NULL,
            complete INTEGER NOT NULL DEFAULT 0 CHECK(complete IN (0,1))
        ) WITHOUT ROWID;",
    )
    .map_err(private_error)
}

pub(crate) fn migrate_receipt_ordering(db: &Connection) -> Result<(), SocialError> {
    db.execute_batch(
        "ALTER TABLE host_identity_receipts ADD COLUMN base_event_id TEXT;
         ALTER TABLE host_identity_receipts ADD COLUMN base_created_at INTEGER;",
    )
    .map_err(private_error)
}

#[derive(Debug, PartialEq, Eq)]
pub(crate) enum HostReceipt {
    Missing,
    Confirmed,
    Uncertain {
        base_event_id: Option<String>,
        base_created_at: Option<u64>,
    },
}

pub(crate) fn host_receipt(
    db: &Connection,
    token: &str,
    request: &str,
) -> Result<HostReceipt, SocialError> {
    let existing: Option<(String, bool, Option<String>, Option<i64>)> = db
        .query_row(
            "SELECT request, complete, base_event_id, base_created_at FROM host_identity_receipts WHERE token=?1",
            [token],
            |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?)),
        )
        .optional()
        .map_err(private_error)?;
    match existing {
        Some((old, _, _, _)) if old != publication::fingerprint(request) => {
            Err(SocialError::PublicationConflict)
        }
        Some((_, true, _, _)) => Ok(HostReceipt::Confirmed),
        Some((_, false, base_event_id, base_created_at)) => Ok(HostReceipt::Uncertain {
            base_event_id,
            base_created_at: base_created_at.and_then(|time| u64::try_from(time).ok()),
        }),
        None => {
            if publication::status_for_request(db, token, request)?.is_some() {
                return Err(SocialError::PublicationConflict);
            }
            Ok(HostReceipt::Missing)
        }
    }
}

pub(crate) fn has_host_receipt(db: &Connection, token: &str) -> Result<bool, SocialError> {
    db.query_row(
        "SELECT EXISTS(SELECT 1 FROM host_identity_receipts WHERE token=?1)",
        [token],
        |row| row.get(0),
    )
    .map_err(private_error)
}

pub(crate) fn claim_host_receipt(
    db: &Connection,
    token: &str,
    request: &str,
    base: &IdentityBase,
    base_head: Option<&Event>,
) -> Result<(), SocialError> {
    match host_receipt(db, token, request)? {
        HostReceipt::Missing => {}
        HostReceipt::Confirmed => return Err(SocialError::PublicationConflict),
        HostReceipt::Uncertain { .. } => return Err(SocialError::HostIdentityMutation),
    }
    let count: u32 = db
        .query_row("SELECT count(*) FROM host_identity_receipts", [], |row| {
            row.get(0)
        })
        .map_err(private_error)?;
    if count >= 4096 {
        return Err(SocialError::PrivateStorageFull);
    }
    let ordering = match (base, base_head) {
        (IdentityBase::Current { event_id }, Some(event))
            if EventId::from_hex(event_id).ok() == Some(event.id) =>
        {
            Some((event.id.to_hex(), event.created_at.as_secs() as i64))
        }
        (IdentityBase::Initialize, None) | (IdentityBase::Current { .. }, None) => None,
        _ => return Err(SocialError::IdentityConflict),
    };
    db.execute(
        "INSERT INTO host_identity_receipts(token, request, base_event_id, base_created_at) VALUES (?1, ?2, ?3, ?4)",
        rusqlite::params![
            token,
            publication::fingerprint(request),
            ordering.as_ref().map(|(id, _)| id),
            ordering.as_ref().map(|(_, created_at)| created_at),
        ],
    )
    .map_err(private_error)?;
    Ok(())
}

pub(crate) fn mute_change_observed(
    head: crate::HostMuteList,
    base_event_id: Option<&str>,
    base_created_at: Option<u64>,
    head_event: Option<&Event>,
    change: &IdentityChange,
) -> Result<bool, SocialError> {
    let Some(id) = head.event_id.and_then(|id| EventId::from_hex(&id).ok()) else {
        return Ok(false);
    };
    let Some(head_event) = head_event.filter(|event| event.id == id) else {
        return Ok(false);
    };
    if !ranks_after_base(base_event_id, base_created_at, head_event) {
        return Ok(false);
    }
    let IdentityChange::SetMuteListEntry {
        entry,
        privacy,
        present,
    } = change
    else {
        return Ok(false);
    };
    let requested = entry.tag(crate::ListKind::Mutes)?;
    let tags = match privacy {
        crate::ListPrivacy::Public => head.public_tags,
        crate::ListPrivacy::Private => head.private_tags,
    };
    let found = tags
        .into_iter()
        .filter_map(|tag| Tag::parse(tag).ok())
        .any(|tag| {
            crate::ListEntry::from_tag(&tag, crate::ListKind::Mutes)
                .and_then(|entry| entry.tag(crate::ListKind::Mutes).ok())
                .is_some_and(|tag| tag == requested)
        });
    Ok(found == *present)
}

pub(crate) fn is_successor(base: &IdentityBase, current: EventId) -> bool {
    match base {
        IdentityBase::Current { event_id } => {
            EventId::from_hex(event_id).is_ok_and(|previous| previous != current)
        }
        IdentityBase::Initialize => true,
    }
}

pub(crate) fn ranks_after_base(
    base_event_id: Option<&str>,
    base_created_at: Option<u64>,
    event: &Event,
) -> bool {
    let (Some(base_event_id), Some(base_created_at)) = (base_event_id, base_created_at) else {
        return false;
    };
    let Some(base_id) = EventId::from_hex(base_event_id).ok() else {
        return false;
    };
    event.created_at.as_secs() > base_created_at
        || (event.created_at.as_secs() == base_created_at && event.id < base_id)
}

pub(crate) fn change_observed(
    account: PublicKey,
    event: &Event,
    base: &IdentityBase,
    change: &IdentityChange,
) -> bool {
    is_successor(base, event.id)
        && matches!(
            prepare(
                account,
                &IdentityBase::Current {
                    event_id: event.id.to_hex()
                },
                Some(event),
                change
            ),
            Ok(None)
        )
}

pub(crate) fn finish_host_receipt(
    db: &Connection,
    token: &str,
    outcome: &Result<(), SocialError>,
    dispatched: bool,
) -> Result<(), SocialError> {
    let statement = match outcome {
        Ok(()) => "UPDATE host_identity_receipts SET complete=1 WHERE token=?1 AND complete=0",
        Err(
            SocialError::IdentityConflict
            | SocialError::IdentityUnavailable
            | SocialError::Unauthorized
            | SocialError::IdentityMismatch,
        ) => "DELETE FROM host_identity_receipts WHERE token=?1 AND complete=0",
        Err(_) if !dispatched => "DELETE FROM host_identity_receipts WHERE token=?1 AND complete=0",
        Err(_) => return Ok(()),
    };
    let rows = db.execute(statement, [token]).map_err(private_error)?;
    if rows != 1 {
        return Err(SocialError::PrivateStorage);
    }
    Ok(())
}

fn private_error(error: rusqlite::Error) -> SocialError {
    crate::storage::private_error(error)
}

impl IdentityChange {
    pub(crate) fn kind(&self) -> IdentityKind {
        match self {
            Self::SetProfileField { .. } => IdentityKind::Profile,
            Self::SetFollow { .. } => IdentityKind::Follows,
            Self::SetRelay { .. } => IdentityKind::RelayDeclaration,
            Self::SetMutedAccount { .. } | Self::SetMuteListEntry { .. } => IdentityKind::Mutes,
        }
    }

    pub(crate) fn validate(&self, allow_loopback: bool) -> Result<(), SocialError> {
        match self {
            Self::SetProfileField { value, .. } => {
                if value
                    .as_deref()
                    .is_some_and(|value| value.len() > 4_096 || value.contains('\0'))
                {
                    return Err(SocialError::InvalidEvent);
                }
            }
            Self::SetFollow { pubkey, .. } | Self::SetMutedAccount { pubkey, .. } => {
                parse_account(pubkey)?;
            }
            Self::SetMuteListEntry { entry, .. } => {
                entry.tag(crate::ListKind::Mutes)?;
            }
            Self::SetRelay { url, read, write } => {
                if url.len() > 512 || RelayUrl::parse(url).is_err() {
                    return Err(SocialError::UnsafeRelay);
                }
                if *read || *write {
                    RelayEndpoint::parse(url, allow_loopback)?;
                }
            }
        }
        Ok(())
    }
}

pub(crate) fn prepare(
    account: PublicKey,
    base: &IdentityBase,
    current: Option<&Event>,
    change: &IdentityChange,
) -> Result<Option<UnsignedEvent>, SocialError> {
    let kind = change.kind().event_kind();
    check_base(base, current)?;
    if current.is_some_and(|event| event.pubkey != account || event.kind != kind) {
        return Err(SocialError::IdentityConflict);
    }
    let mut tags: Vec<Tag> = current
        .map(|event| event.tags.iter().cloned().collect())
        .unwrap_or_default();
    // Expiration belongs to the inherited head. New durable identity events must not inherit it.
    tags.retain(|tag| tag.kind() != "expiration");
    let mut content = current
        .map(|event| event.content.clone())
        .unwrap_or_default();
    let changed = match change {
        IdentityChange::SetProfileField { field, value } => {
            let mut document = match current {
                Some(_) => serde_json::from_str(&content).map_err(|_| SocialError::InvalidEvent)?,
                None => serde_json::Map::new(),
            };
            let removed_alias =
                *field == ProfileField::DisplayName && document.remove("displayName").is_some();
            let previous = document.get(field.key());
            let next = value.as_ref().map(|text| Value::String(text.clone()));
            if previous == next.as_ref() && !removed_alias {
                false
            } else {
                if let Some(next) = next {
                    document.insert(field.key().to_owned(), next);
                } else {
                    document.remove(field.key());
                }
                content =
                    serde_json::to_string(&document).map_err(|_| SocialError::InvalidEvent)?;
                true
            }
        }
        IdentityChange::SetFollow { pubkey, following } => {
            modify_person_tag(&mut tags, pubkey, *following)
        }
        IdentityChange::SetMutedAccount { pubkey, muted } => {
            modify_person_tag(&mut tags, pubkey, *muted)
        }
        IdentityChange::SetMuteListEntry { .. } => return Err(SocialError::Unauthorized),
        IdentityChange::SetRelay { url, read, write } => {
            modify_relay_tags(&mut tags, url, *read, *write)?
        }
    };
    if !changed {
        return Ok(None);
    }
    let mut unsigned = UnsignedEvent::new(account, successor_time(current)?, kind, tags, content);
    unsigned.ensure_id();
    protocol::validate_unsigned(&unsigned)?;
    Ok(Some(unsigned))
}

pub(crate) fn check_base(base: &IdentityBase, current: Option<&Event>) -> Result<(), SocialError> {
    match (base, current) {
        (IdentityBase::Current { event_id }, Some(event))
            if EventId::from_hex(event_id).ok() == Some(event.id) =>
        {
            Ok(())
        }
        (IdentityBase::Initialize, None) => Ok(()),
        (IdentityBase::Current { .. }, None) => Err(SocialError::IdentityUnavailable),
        _ => Err(SocialError::IdentityConflict),
    }
}

pub(crate) fn successor_time(
    current: Option<&Event>,
) -> Result<nostr::prelude::Timestamp, SocialError> {
    let now = crate::time::now();
    let timestamp = match current {
        Some(event) => crate::time::from_seconds(event.created_at.as_secs())
            .and_then(|previous| previous.checked_add(crate::time::SECOND).ok())
            .ok_or(SocialError::IdentityConflict)?
            .max(now),
        None => now,
    };
    if timestamp - now > jiff::SignedDuration::from_mins(5) {
        return Err(SocialError::IdentityConflict);
    }
    Ok(crate::time::to_nostr(timestamp))
}

fn modify_person_tag(tags: &mut Vec<Tag>, pubkey: &str, present: bool) -> bool {
    let matches = |tag: &Tag| {
        tag.kind() == "p"
            && tag
                .content()
                .is_some_and(|key| key.eq_ignore_ascii_case(pubkey))
    };
    if present {
        if tags.iter().any(matches) {
            return false;
        }
        tags.push(Tag::parse(["p", pubkey]).expect("nonempty p tag"));
        return true;
    }

    let previous_len = tags.len();
    tags.retain(|tag| !matches(tag));
    tags.len() != previous_len
}

fn modify_relay_tags(
    tags: &mut Vec<Tag>,
    url: &str,
    read: bool,
    write: bool,
) -> Result<bool, SocialError> {
    let canonical = RelayUrl::parse(url).map_err(|_| SocialError::UnsafeRelay)?;
    let matches = |tag: &Tag| {
        tag.kind() == "r"
            && tag.as_slice().get(2).is_none_or(|marker| {
                marker.eq_ignore_ascii_case("read") || marker.eq_ignore_ascii_case("write")
            })
            && tag
                .content()
                .and_then(|url| RelayUrl::parse(url).ok())
                .as_ref()
                == Some(&canonical)
    };
    let mut current = (false, false);
    for tag in tags.iter().filter(|tag| matches(tag)) {
        match tag.as_slice().get(2).map(String::as_str) {
            None => current = (true, true),
            Some(role) if role.eq_ignore_ascii_case("read") => current.0 = true,
            Some(role) if role.eq_ignore_ascii_case("write") => current.1 = true,
            _ => unreachable!(),
        }
    }
    if current == (read, write) {
        return Ok(false);
    }
    let mut replacement = Vec::with_capacity(tags.len() + 1);
    let mut inserted = false;
    let mut seen_extensions = std::collections::BTreeSet::new();
    for tag in tags.drain(..) {
        if !matches(&tag) {
            replacement.push(tag);
            continue;
        }
        let extensions = tag.as_slice().get(3..).unwrap_or_default();
        if !inserted && (read || write) {
            append_relay_role(&mut replacement, url, read, write, extensions);
            seen_extensions.insert(extensions.to_vec());
            inserted = true;
        } else if !extensions.is_empty()
            && (read || write)
            && seen_extensions.insert(extensions.to_vec())
        {
            append_relay_role(&mut replacement, url, read, write && !read, extensions);
        }
    }
    if !inserted && (read || write) {
        append_relay_role(&mut replacement, url, read, write, &[]);
    }
    *tags = replacement;
    Ok(true)
}

fn append_relay_role(
    tags: &mut Vec<Tag>,
    url: &str,
    read: bool,
    write: bool,
    extensions: &[String],
) {
    let roles: &[Option<&str>] = match (read, write, extensions.is_empty()) {
        (true, true, true) => &[None],
        (true, true, false) => &[Some("read"), Some("write")],
        (true, false, _) => &[Some("read")],
        (false, true, _) => &[Some("write")],
        _ => &[],
    };
    for role in roles {
        let mut fields = vec!["r".to_owned(), url.to_owned()];
        fields.extend(role.map(str::to_owned));
        if *role != Some("write") || !read {
            fields.extend_from_slice(extensions);
        }
        tags.push(Tag::parse(fields).expect("nonempty r tag"));
    }
}

#[cfg(test)]
mod tests {
    use nostr::event::SignEvent;
    use nostr::prelude::{Keys, Timestamp};
    use serde_json::json;

    use super::*;

    fn state(
        keys: &Keys,
        kind: Kind,
        tags: &[&[&str]],
        content: &str,
        timestamp: Timestamp,
    ) -> Event {
        let event = UnsignedEvent::new(
            keys.public_key(),
            timestamp,
            kind,
            tags.iter()
                .map(|tag| Tag::parse(tag.iter().copied()).unwrap()),
            content,
        );
        keys.sign_event(event).unwrap()
    }

    fn base(event: &Event) -> IdentityBase {
        IdentityBase::Current {
            event_id: event.id.to_hex(),
        }
    }

    #[test]
    fn stale_and_unavailable_heads_cannot_replace_a_follow_list() {
        let keys = Keys::generate();
        let target = Keys::generate().public_key().to_hex();
        let account = keys.public_key();
        let first = state(&keys, Kind::ContactList, &[], "first", Timestamp::now());
        let latest = state(
            &keys,
            Kind::ContactList,
            &[&["extension", "keep"]],
            "legacy relay map",
            first.created_at + 1u64,
        );
        let change = IdentityChange::SetFollow {
            pubkey: target.clone(),
            following: true,
        };
        assert!(matches!(
            prepare(account, &base(&first), Some(&latest), &change),
            Err(SocialError::IdentityConflict)
        ));
        assert!(matches!(
            prepare(account, &base(&latest), None, &change),
            Err(SocialError::IdentityUnavailable)
        ));
        assert!(matches!(
            prepare(account, &IdentityBase::Initialize, Some(&latest), &change),
            Err(SocialError::IdentityConflict)
        ));
        let edited = prepare(account, &base(&latest), Some(&latest), &change)
            .unwrap()
            .unwrap();
        assert_eq!(edited.content, "legacy relay map");
        assert_eq!(edited.tags[0].as_slice(), ["extension", "keep"]);
        assert_eq!(edited.tags[1].as_slice(), ["p", &target]);
        assert!(edited.created_at > latest.created_at);
    }

    #[test]
    fn profile_removal_preserves_extension_metadata_and_tags() {
        let keys = Keys::generate();
        let document = json!({"displayName": "old", "name": "keep", "unknown": {"flag": true}});
        let event = state(
            &keys,
            Kind::Metadata,
            &[&["extension", "opaque", "metadata"]],
            &document.to_string(),
            Timestamp::now(),
        );
        let edited = prepare(
            keys.public_key(),
            &base(&event),
            Some(&event),
            &IdentityChange::SetProfileField {
                field: ProfileField::DisplayName,
                value: None,
            },
        )
        .unwrap()
        .unwrap();
        assert_eq!(edited.tags, event.tags);
        assert_eq!(
            serde_json::from_str::<Value>(&edited.content).unwrap(),
            json!({"name": "keep", "unknown": {"flag": true}})
        );
    }

    #[test]
    fn changing_a_relay_role_preserves_unrelated_and_extension_tags() {
        let keys = Keys::generate();
        let current = state(
            &keys,
            Kind::RelayList,
            &[
                &["r", "wss://relay.example", "read", "extension payload"],
                &["r", "wss://relay.example", "custom-role", "keep"],
                &["r", "wss://other.example"],
            ],
            "opaque",
            Timestamp::now(),
        );
        let edited = prepare(
            keys.public_key(),
            &base(&current),
            Some(&current),
            &IdentityChange::SetRelay {
                url: "wss://relay.example/".into(),
                read: false,
                write: true,
            },
        )
        .unwrap()
        .unwrap();
        assert_eq!(
            edited.tags[0].as_slice(),
            ["r", "wss://relay.example/", "write", "extension payload"]
        );
        assert!(edited.tags.iter().skip(1).eq(current.tags.iter().skip(1)));
        assert_eq!(edited.content, current.content);
    }

    #[test]
    fn editing_a_public_mute_preserves_encrypted_entries() {
        let keys = Keys::generate();
        let target = Keys::generate().public_key().to_hex();
        let current = state(
            &keys,
            Kind::MuteList,
            &[&["p", &target], &["word", "unchanged"]],
            "uninterpreted ciphertext",
            Timestamp::now(),
        );
        let edited = prepare(
            keys.public_key(),
            &base(&current),
            Some(&current),
            &IdentityChange::SetMutedAccount {
                pubkey: target,
                muted: false,
            },
        )
        .unwrap()
        .unwrap();
        assert_eq!(edited.tags.len(), 1);
        assert_eq!(edited.tags[0].as_slice(), ["word", "unchanged"]);
        assert_eq!(edited.content, current.content);
    }

    #[test]
    fn interrupted_host_write_keeps_its_claim_after_reopen() {
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("identity.sqlite");
        let connection = Connection::open(&path).unwrap();
        publication::migrate(&connection).unwrap();
        migrate(&connection).unwrap();
        migrate_receipt_ordering(&connection).unwrap();
        let token = "host-edit";
        let request = "follow-one-account";
        let keys = Keys::generate();
        let base_event = state(&keys, Kind::ContactList, &[], "", Timestamp::from_secs(100));
        let base = base(&base_event);
        assert_eq!(
            host_receipt(&connection, token, request).unwrap(),
            HostReceipt::Missing
        );
        claim_host_receipt(&connection, token, request, &base, Some(&base_event)).unwrap();
        drop(connection);

        let connection = Connection::open(&path).unwrap();
        assert!(matches!(
            claim_host_receipt(&connection, token, request, &base, Some(&base_event)),
            Err(SocialError::HostIdentityMutation)
        ));
        assert!(matches!(
            host_receipt(&connection, token, "different-intent"),
            Err(SocialError::PublicationConflict)
        ));
        let rejected = "host-preflight-rejected";
        claim_host_receipt(
            &connection,
            rejected,
            request,
            &IdentityBase::Initialize,
            None,
        )
        .unwrap();
        finish_host_receipt(
            &connection,
            rejected,
            &Err(SocialError::IdentityUnavailable),
            true,
        )
        .unwrap();
        assert_eq!(
            host_receipt(&connection, rejected, request).unwrap(),
            HostReceipt::Missing
        );

        let confirmed = "host-confirmed";
        claim_host_receipt(
            &connection,
            confirmed,
            request,
            &IdentityBase::Initialize,
            None,
        )
        .unwrap();
        finish_host_receipt(&connection, confirmed, &Ok(()), true).unwrap();
        assert_eq!(
            host_receipt(&connection, confirmed, request).unwrap(),
            HostReceipt::Confirmed
        );

        let cancelled = "cancelled-before-dispatch";
        claim_host_receipt(
            &connection,
            cancelled,
            request,
            &IdentityBase::Initialize,
            None,
        )
        .unwrap();
        finish_host_receipt(&connection, cancelled, &Err(SocialError::Cancelled), false).unwrap();
        assert_eq!(
            host_receipt(&connection, cancelled, request).unwrap(),
            HostReceipt::Missing
        );
    }

    #[test]
    fn uncertain_receipt_records_only_a_matching_verified_base_order() {
        let db = Connection::open_in_memory().unwrap();
        publication::migrate(&db).unwrap();
        migrate(&db).unwrap();
        migrate_receipt_ordering(&db).unwrap();
        let keys = Keys::generate();
        let base_event = state(&keys, Kind::Metadata, &[], "{}", Timestamp::from_secs(42));
        let base = base(&base_event);

        claim_host_receipt(&db, "ordered", "intent", &base, Some(&base_event)).unwrap();
        assert_eq!(
            host_receipt(&db, "ordered", "intent").unwrap(),
            HostReceipt::Uncertain {
                base_event_id: Some(base_event.id.to_hex()),
                base_created_at: Some(42),
            }
        );
        claim_host_receipt(&db, "unverified", "intent", &base, None).unwrap();
        assert_eq!(
            host_receipt(&db, "unverified", "intent").unwrap(),
            HostReceipt::Uncertain {
                base_event_id: None,
                base_created_at: None,
            }
        );
    }

    #[test]
    fn uncertain_receipt_observation_must_rank_after_the_persisted_base() {
        let keys = Keys::generate();
        let base_event = state(&keys, Kind::Metadata, &[], "{}", Timestamp::from_secs(42));
        let older = state(&keys, Kind::Metadata, &[], "{}", Timestamp::from_secs(41));
        let later = state(&keys, Kind::Metadata, &[], "{}", Timestamp::from_secs(43));
        assert!(!ranks_after_base(
            Some(&base_event.id.to_hex()),
            Some(base_event.created_at.as_secs()),
            &older,
        ));
        assert!(ranks_after_base(
            Some(&base_event.id.to_hex()),
            Some(base_event.created_at.as_secs()),
            &later,
        ));
        assert!(!ranks_after_base(None, None, &later));
    }
}
