use std::sync::Arc;

use futures::StreamExt;
use nostr::prelude::{Coordinate, Event, EventId, Kind, PublicKey, RelayUrl, Tag};
use rusqlite::{Connection, OptionalExtension};
use serde_json::Value;

use crate::host::{AccountSigner, parse_account};
use crate::relay::{Network, RelayEndpoint, RequestPriority};
use crate::runtime::Operation;
use crate::{
    ListAddress, ListChange, ListKind, SocialCancellation, SocialError, SocialSession, protocol,
    publication, sync,
};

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

#[derive(Clone, Debug, uniffi::Enum)]
pub enum IdentityBase {
    Current { event_id: String },
    Initialize,
}

impl IdentityBase {
    pub(crate) fn canonical(self) -> Result<Self, SocialError> {
        match self {
            Self::Initialize => Ok(Self::Initialize),
            Self::Current { event_id } => Ok(Self::Current {
                event_id: EventId::from_hex(&event_id)
                    .map_err(|_| SocialError::InvalidEvent)?
                    .to_hex(),
            }),
        }
    }
}

#[derive(Clone, Debug, uniffi::Enum)]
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
    /// Replacement document for a public edit, or the exact NIP-51 tags
    /// to add or remove on the selected privacy side. No signing authority.
    pub tags: Vec<Vec<String>>,
    pub content: String,
}

#[derive(Clone, Debug, PartialEq, Eq, uniffi::Enum)]
pub enum IdentityMutationOutcome {
    Unchanged,
    Applied,
    Queued(crate::Publication),
}

pub(crate) fn migrate(db: &Connection) -> Result<(), SocialError> {
    db.execute_batch(
        "CREATE TABLE identity_mutation_receipts (
            token TEXT PRIMARY KEY,
            request TEXT NOT NULL,
            status INTEGER NOT NULL CHECK(status IN (0,1,2)),
            base_known INTEGER NOT NULL CHECK(base_known IN (0,1)),
            base_event_id TEXT,
            base_created_at INTEGER
        ) WITHOUT ROWID;",
    )
    .map_err(private_error)
}

#[derive(Debug, PartialEq, Eq)]
pub(crate) enum IdentityReceipt {
    Missing,
    Applied,
    Unchanged,
    Pending {
        base_known: bool,
        base_event_id: Option<String>,
        base_created_at: Option<u64>,
    },
}

pub(crate) fn identity_receipt(
    db: &Connection,
    token: &str,
    request: &str,
) -> Result<IdentityReceipt, SocialError> {
    let existing = db
        .query_row(
            "SELECT request, status, base_known, base_event_id, base_created_at FROM identity_mutation_receipts WHERE token=?1",
            [token],
            |row| Ok((row.get::<_, String>(0)?, row.get::<_, i64>(1)?, row.get(2)?, row.get(3)?, row.get::<_, Option<i64>>(4)?)),
        )
        .optional()
        .map_err(private_error)?;
    match existing {
        Some((old, _, _, _, _)) if old != publication::fingerprint(request) => {
            Err(SocialError::PublicationConflict)
        }
        Some((_, 1, _, _, _)) => Ok(IdentityReceipt::Applied),
        Some((_, 2, _, _, _)) => Ok(IdentityReceipt::Unchanged),
        Some((_, 0, base_known, base_event_id, base_created_at)) => Ok(IdentityReceipt::Pending {
            base_known,
            base_event_id,
            base_created_at: base_created_at.and_then(|time| u64::try_from(time).ok()),
        }),
        Some(_) => Err(SocialError::PrivateStorage),
        None => Ok(IdentityReceipt::Missing),
    }
}

pub(crate) fn has_identity_receipt(db: &Connection, token: &str) -> Result<bool, SocialError> {
    db.query_row(
        "SELECT EXISTS(SELECT 1 FROM identity_mutation_receipts WHERE token=?1)",
        [token],
        |row| row.get(0),
    )
    .map_err(private_error)
}

pub(crate) fn claim_identity_receipt(
    db: &Connection,
    token: &str,
    request: &str,
    base: &IdentityBase,
    base_head: Option<(&str, u64)>,
) -> Result<(), SocialError> {
    match identity_receipt(db, token, request)? {
        IdentityReceipt::Missing => {
            if publication::status_for_request(db, token, request)?.is_some() {
                return Err(SocialError::PublicationConflict);
            }
        }
        IdentityReceipt::Applied | IdentityReceipt::Unchanged => {
            return Err(SocialError::PublicationConflict);
        }
        IdentityReceipt::Pending { .. } => return Err(SocialError::IdentityMutationUncertain),
    }
    let count: u32 = db
        .query_row(
            "SELECT count(*) FROM identity_mutation_receipts",
            [],
            |row| row.get(0),
        )
        .map_err(private_error)?;
    if count >= 4096 {
        return Err(SocialError::PrivateStorageFull);
    }
    let ordering = match (base, base_head) {
        (IdentityBase::Current { event_id }, Some(event))
            if EventId::from_hex(event_id)
                .ok()
                .is_some_and(|id| id.to_hex() == event.0) =>
        {
            Some(Some((event.0.to_owned(), event.1 as i64)))
        }
        (IdentityBase::Initialize, None) => Some(None),
        (IdentityBase::Current { .. }, None) => return Err(SocialError::IdentityUnavailable),
        _ => return Err(SocialError::IdentityConflict),
    };
    db.execute(
        "INSERT INTO identity_mutation_receipts(token, request, status, base_known, base_event_id, base_created_at) VALUES (?1, ?2, 0, 1, ?3, ?4)",
        rusqlite::params![
            token,
            publication::fingerprint(request),
            ordering.as_ref().and_then(Option::as_ref).map(|(id, _)| id),
            ordering.as_ref().and_then(Option::as_ref).map(|(_, created_at)| created_at),
        ],
    )
    .map_err(private_error)?;
    Ok(())
}

pub(crate) fn record_identity_unchanged(
    db: &Connection,
    token: &str,
    request: &str,
) -> Result<(), SocialError> {
    match identity_receipt(db, token, request)? {
        IdentityReceipt::Missing => {
            if publication::status_for_request(db, token, request)?.is_some() {
                return Err(SocialError::PublicationConflict);
            }
        }
        IdentityReceipt::Unchanged => return Ok(()),
        IdentityReceipt::Applied => return Err(SocialError::PublicationConflict),
        IdentityReceipt::Pending { .. } => return Err(SocialError::IdentityMutationUncertain),
    }
    let count: u32 = db
        .query_row(
            "SELECT count(*) FROM identity_mutation_receipts",
            [],
            |row| row.get(0),
        )
        .map_err(private_error)?;
    if count >= 4096 {
        return Err(SocialError::PrivateStorageFull);
    }
    db.execute(
        "INSERT INTO identity_mutation_receipts(token, request, status, base_known) VALUES (?1, ?2, 2, 1)",
        (token, publication::fingerprint(request)),
    )
    .map_err(private_error)?;
    Ok(())
}

fn mute_change_observed(
    head: &crate::HostMuteList,
    base_known: bool,
    base_event_id: Option<&str>,
    base_created_at: Option<u64>,
    change: &IdentityChange,
) -> Result<bool, SocialError> {
    let Some(id) = head
        .event_id
        .as_deref()
        .and_then(|id| EventId::from_hex(id).ok())
    else {
        return Ok(false);
    };
    let ranks_after_base = match (base_event_id, base_created_at, head.created_at) {
        (Some(base_id), Some(base_time), Some(head_time)) => {
            let base_id = EventId::from_hex(base_id).ok();
            base_id.is_some_and(|base_id| {
                head_time > base_time || (head_time == base_time && id < base_id)
            })
        }
        (None, None, Some(_)) => base_known,
        _ => false,
    };
    if !ranks_after_base {
        return Ok(false);
    }
    Ok(mute_edit_tags(head, change)?.is_empty())
}

/// Resolve equivalent foreign spellings once, against the exact signed
/// revision. The host refuses the edit if that revision has changed.
pub(crate) fn mute_edit_tags(
    head: &crate::HostMuteList,
    change: &IdentityChange,
) -> Result<Vec<Vec<String>>, SocialError> {
    let IdentityChange::SetMuteListEntry {
        entry,
        privacy,
        present,
    } = change
    else {
        return Err(SocialError::InvalidConfiguration);
    };
    if matches!(
        entry,
        crate::ListEntry::Author { .. } | crate::ListEntry::Address { .. }
    ) {
        return Err(SocialError::Unauthorized);
    }
    let requested = entry.tag(crate::ListKind::Mutes)?;
    let tags = match privacy {
        crate::ListPrivacy::Public => &head.public_tags,
        crate::ListPrivacy::Private => &head.private_tags,
    };
    let matches = tags.iter().filter(|fields| {
        Tag::parse(*fields)
            .ok()
            .and_then(|tag| crate::ListEntry::from_tag(&tag, crate::ListKind::Mutes))
            .and_then(|entry| entry.tag(crate::ListKind::Mutes).ok())
            .is_some_and(|tag| tag == requested)
    });
    if *present {
        if matches.count() != 0 {
            return Ok(Vec::new());
        }
        if tags.len() >= 512 || head.public_tags.len() > 512 || head.private_tags.len() > 512 {
            return Err(SocialError::InvalidEvent);
        }
        Ok(vec![requested.as_slice().to_vec()])
    } else {
        Ok(matches.cloned().collect())
    }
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

pub(crate) fn ranks_after_known_base(
    base_known: bool,
    base_event_id: Option<&str>,
    base_created_at: Option<u64>,
    event: &Event,
) -> bool {
    match (base_event_id, base_created_at) {
        (Some(_), Some(_)) => ranks_after_base(base_event_id, base_created_at, event),
        (None, None) => base_known,
        _ => false,
    }
}

pub(crate) fn change_observed(
    account: PublicKey,
    event: &Event,
    base: &IdentityBase,
    change: &IdentityChange,
) -> bool {
    is_successor(base, event.id)
        && matches!(
            edit_document(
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

pub(crate) fn finish_identity_receipt(
    db: &Connection,
    token: &str,
    outcome: &Result<(), SocialError>,
    dispatched: bool,
) -> Result<(), SocialError> {
    let statement = match outcome {
        Ok(()) => "UPDATE identity_mutation_receipts SET status=1 WHERE token=?1 AND status=0",
        Err(
            SocialError::IdentityConflict
            | SocialError::IdentityUnavailable
            | SocialError::IdentityMismatch,
        ) => "DELETE FROM identity_mutation_receipts WHERE token=?1 AND status=0",
        Err(_) if !dispatched => {
            "DELETE FROM identity_mutation_receipts WHERE token=?1 AND status=0"
        }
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
            Self::SetMuteListEntry { .. } => IdentityKind::Mutes,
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
            Self::SetFollow { pubkey, .. } => {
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

fn edit_document(
    account: PublicKey,
    base: &IdentityBase,
    current: Option<&Event>,
    change: &IdentityChange,
) -> Result<Option<(Vec<Tag>, String)>, SocialError> {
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
        IdentityChange::SetMuteListEntry { .. } => return Err(SocialError::Unauthorized),
        IdentityChange::SetRelay { url, read, write } => {
            modify_relay_tags(&mut tags, url, *read, *write)?
        }
    };
    if !changed {
        return Ok(None);
    }
    Ok(Some((tags, content)))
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

fn mute_head(list: &crate::HostMuteList) -> Result<Option<(EventId, u64)>, SocialError> {
    match (list.event_id.as_deref(), list.created_at) {
        (None, None) => Ok(None),
        (Some(id), Some(created_at)) => EventId::from_hex(id)
            .map(|id| Some((id, created_at)))
            .map_err(|_| SocialError::IdentityUnavailable),
        _ => Err(SocialError::IdentityUnavailable),
    }
}

enum IdentitySnapshot {
    Document(Option<Event>),
    Mutes(crate::HostMuteList),
}

impl IdentitySnapshot {
    fn head(&self) -> Result<Option<(EventId, u64)>, SocialError> {
        match self {
            Self::Mutes(list) => mute_head(list),
            Self::Document(event) => Ok(event
                .as_ref()
                .map(|event| (event.id, event.created_at.as_secs()))),
        }
    }
}

pub(crate) fn next_list_time(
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

#[derive(Clone, Debug, PartialEq, Eq, uniffi::Record)]
pub struct IdentityHead {
    pub event_id: String,
    pub created_at: u64,
}

#[uniffi::export]
impl SocialSession {
    pub async fn current_identity(
        self: Arc<Self>,
        kind: IdentityKind,
        cancellation: Arc<SocialCancellation>,
    ) -> Result<Option<IdentityHead>, SocialError> {
        self.run(cancellation, move |session, operation, _| async move {
            let signer = session.account_signer()?;
            let head = session
                .read_host_identity(&signer, kind, &operation)
                .await?
                .head()?;
            Ok(head.map(|(event_id, created_at)| IdentityHead {
                event_id: event_id.to_hex(),
                created_at,
            }))
        })
        .await
    }

    pub async fn mutate_identity(
        self: Arc<Self>,
        token: String,
        base: IdentityBase,
        change: IdentityChange,
        cancellation: Arc<SocialCancellation>,
    ) -> Result<crate::IdentityMutationOutcome, SocialError> {
        if let IdentityChange::SetMuteListEntry {
            entry,
            privacy,
            present,
        } = change
        {
            return self
                .edit_list(
                    token,
                    ListAddress {
                        kind: ListKind::Mutes,
                        identifier: None,
                    },
                    base,
                    ListChange::SetEntry {
                        entry,
                        privacy,
                        present,
                    },
                    cancellation,
                )
                .await;
        }
        self.mutate_identity_at(token, Some(base.canonical()?), change, cancellation)
            .await
    }
}

impl SocialSession {
    pub(crate) async fn set_follow(
        self: Arc<Self>,
        token: String,
        pubkey: String,
        following: bool,
        cancellation: Arc<SocialCancellation>,
    ) -> Result<IdentityMutationOutcome, SocialError> {
        let result = self
            .clone()
            .mutate_identity_at(
                token,
                None,
                IdentityChange::SetFollow { pubkey, following },
                cancellation.clone(),
            )
            .await?;
        // The mutation is authoritative even if refreshing the public
        // follow cache fails after the relay has acknowledged it.
        let _ = self
            .run(cancellation, |session, operation, _| async move {
                let signer = session.account_signer()?;
                if let IdentitySnapshot::Document(Some(event)) = session
                    .read_host_identity(&signer, IdentityKind::Follows, &operation)
                    .await?
                {
                    session.commit_event(event, &operation).await?;
                }
                Ok(())
            })
            .await;
        Ok(result)
    }

    async fn mutate_identity_at(
        self: Arc<Self>,
        token: String,
        expected: Option<IdentityBase>,
        change: IdentityChange,
        cancellation: Arc<SocialCancellation>,
    ) -> Result<IdentityMutationOutcome, SocialError> {
        self.run(cancellation, |session, operation, _| async move {
            let _mutation = operation
                .wait(async { Ok(session.identity_changes.lock().await) })
                .await?;
            change.validate(session.options.allow_loopback_relay)?;
            let request = match &expected {
                Some(base) => format!("identity:{base:?}:{change:?}"),
                None => format!("identity:latest:{change:?}"),
            };
            session
                .apply_identity(&operation, &token, &request, expected, change)
                .await
        })
        .await
    }

    /// One claim and one authoritative read, including recovery after an
    /// interrupted dispatch. Never sign or queue an identity event here.
    pub(crate) async fn apply_identity(
        &self,
        operation: &Operation,
        token: &str,
        request: &str,
        expected: Option<IdentityBase>,
        change: IdentityChange,
    ) -> Result<IdentityMutationOutcome, SocialError> {
        let signer = self.account_signer()?;
        let saved = self
            .with_store(operation, |store| {
                identity_receipt(&store.private, token, request)
            })
            .await?;
        match saved {
            IdentityReceipt::Applied => return Ok(IdentityMutationOutcome::Applied),
            IdentityReceipt::Unchanged => return Ok(IdentityMutationOutcome::Unchanged),
            _ => {}
        }
        let kind = change.kind();
        let state = self.read_host_identity(&signer, kind, operation).await?;
        let head = state.head()?.map(|(id, time)| (id.to_hex(), time));
        let base = expected.unwrap_or_else(|| {
            let id = match &saved {
                IdentityReceipt::Pending { base_event_id, .. } => base_event_id.clone(),
                _ => head.as_ref().map(|(id, _)| id.clone()),
            };
            id.map_or(IdentityBase::Initialize, |event_id| IdentityBase::Current {
                event_id,
            })
        });
        if let IdentityReceipt::Pending {
            base_known,
            base_event_id,
            base_created_at,
        } = saved
        {
            let observed = match &state {
                IdentitySnapshot::Mutes(list) => mute_change_observed(
                    list,
                    base_known,
                    base_event_id.as_deref(),
                    base_created_at,
                    &change,
                )?,
                IdentitySnapshot::Document(event) => event.as_ref().is_some_and(|event| {
                    !event.is_expired()
                        && ranks_after_known_base(
                            base_known,
                            base_event_id.as_deref(),
                            base_created_at,
                            event,
                        )
                        && change_observed(signer.account, event, &base, &change)
                }),
            };
            if !observed {
                return Err(SocialError::IdentityMutationUncertain);
            }
            self.with_store(operation, |store| {
                finish_identity_receipt(&store.private, token, &Ok(()), true)
            })
            .await?;
            return Ok(IdentityMutationOutcome::Applied);
        }
        let payload = match state {
            IdentitySnapshot::Mutes(list) => {
                match (&base, &head) {
                    (IdentityBase::Initialize, None) => {}
                    (IdentityBase::Current { event_id }, Some((id, _))) if event_id == id => {}
                    (IdentityBase::Current { .. }, None) => {
                        return Err(SocialError::IdentityUnavailable);
                    }
                    _ => return Err(SocialError::IdentityConflict),
                }
                let tags = mute_edit_tags(&list, &change)?;
                (!tags.is_empty()).then(|| (tags, String::new()))
            }
            IdentitySnapshot::Document(event) => {
                edit_document(signer.account, &base, event.as_ref(), &change)?
                    .map(|(tags, content)| {
                        protocol::validate_identity_document(
                            signer.account,
                            kind.event_kind(),
                            tags,
                            content,
                        )
                    })
                    .transpose()?
            }
        };
        let Some((tags, content)) = payload else {
            self.with_store(operation, |store| {
                record_identity_unchanged(&store.private, token, request)
            })
            .await?;
            return Ok(IdentityMutationOutcome::Unchanged);
        };
        self.delegate_identity(
            operation,
            token,
            request,
            &signer,
            signer.identity_request(change, base, tags, content),
            head.as_ref().map(|(id, at)| (id.as_str(), *at)),
        )
        .await?;
        Ok(IdentityMutationOutcome::Applied)
    }

    async fn read_host_identity(
        &self,
        signer: &AccountSigner,
        kind: IdentityKind,
        operation: &Operation,
    ) -> Result<IdentitySnapshot, SocialError> {
        let state = match operation.wait(signer.identity_state(kind)).await? {
            crate::HostIdentityState::Mutes { list } if kind == IdentityKind::Mutes => {
                IdentitySnapshot::Mutes(list)
            }
            crate::HostIdentityState::Document { event_json } if kind != IdentityKind::Mutes => {
                let event = event_json.as_deref().map(protocol::admit).transpose()?;
                if event.as_ref().is_some_and(|event| {
                    event.kind != kind.event_kind() || event.pubkey != signer.account
                }) {
                    return Err(SocialError::IdentityUnavailable);
                }
                IdentitySnapshot::Document(event)
            }
            _ => return Err(SocialError::IdentityUnavailable),
        };
        let remote = state.head()?;
        self.with_store(operation, |store| {
            let coordinate = Coordinate::new(kind.event_kind(), signer.account);
            let mut cached = store.read_view()?.latest(&coordinate)?;
            if kind == IdentityKind::Mutes {
                cached = crate::lists::authoritative_head(&store.private, &coordinate, cached)?;
            }
            if cached.is_some_and(|known| {
                remote.as_ref().is_none_or(|(id, timestamp)| {
                    let known_at = known.created_at.as_secs();
                    known_at > *timestamp || (known_at == *timestamp && known.id < *id)
                })
            }) {
                return Err(SocialError::IdentityUnavailable);
            }
            Ok(())
        })
        .await?;
        Ok(state)
    }

    pub(crate) async fn read_list_event(
        &self,
        network: &Network,
        coordinate: &Coordinate,
        operation: &Operation,
    ) -> Result<Option<Event>, SocialError> {
        let filter = protocol::replacement_filter(coordinate);
        let targets = self
            .discover_routes(
                network,
                &[coordinate.public_key],
                operation,
                |routing| async move {
                    routing
                        .identity_routes(coordinate.public_key, self.options.allow_loopback_relay)
                        .await
                },
            )
            .await?
            .ok_or(SocialError::IdentityUnavailable)?;
        let mut latest = None;
        {
            let responses = futures::stream::iter(targets)
                .map(|url| {
                    let filter = filter.clone();
                    let session = self;
                    async move {
                        let _slot = network
                            .slot(RequestPriority::Interactive, operation)
                            .await?;
                        let peer = network.peer(&url, operation).await?;
                        peer.connect(operation)
                            .await
                            .map_err(|_| SocialError::IdentityUnavailable)?;
                        sync::identity_snapshot(session, &peer, &url, filter, operation).await
                    }
                })
                .buffer_unordered(4)
                .collect::<Vec<_>>()
                .await;
            for response in responses {
                if let Some(event) = response?
                    && latest
                        .as_ref()
                        .is_none_or(|previous| protocol::wins(&event, previous))
                {
                    latest = Some(event);
                }
            }
        }
        let cached = self
            .with_store(operation, |store| {
                let cached = store.read_view()?.latest(coordinate)?;
                if crate::lists::is_list(coordinate.kind) {
                    crate::lists::authoritative_head(&store.private, coordinate, cached)
                } else {
                    Ok(cached)
                }
            })
            .await?;
        if cached.as_ref().map(|event| event.id) != latest.as_ref().map(|event| event.id) {
            return Err(SocialError::IdentityUnavailable);
        }
        Ok(latest)
    }

    async fn delegate_identity(
        &self,
        operation: &Operation,
        token: &str,
        request: &str,
        signer: &AccountSigner,
        mutation: HostIdentityRequest,
        base_head: Option<(&str, u64)>,
    ) -> Result<(), SocialError> {
        self.with_store(operation, |store| {
            claim_identity_receipt(&store.private, token, request, &mutation.base, base_head)
        })
        .await?;
        let mut dispatched = false;
        let mut host_result = None;
        let result = operation
            .wait(async {
                operation.check()?;
                dispatched = true;
                host_result = Some(
                    signer
                        .host
                        .mutate_identity(mutation)
                        .await
                        .map_err(SocialError::from),
                );
                Ok(())
            })
            .await;
        let result = host_result.unwrap_or(result);
        self.with_store_unchecked(|store| {
            finish_identity_receipt(&store.private, token, &result, dispatched)
        })
        .await
        .map_err(|error| {
            if dispatched {
                SocialError::IdentityMutationUncertain
            } else {
                error
            }
        })?;
        match result {
            Err(
                SocialError::IdentityUnavailable
                | SocialError::IdentityConflict
                | SocialError::IdentityMismatch,
            )
            | Ok(()) => result,
            Err(_) if !dispatched => result,
            Err(_) => Err(SocialError::IdentityMutationUncertain),
        }
    }
}

#[cfg(test)]
mod tests {
    use nostr::event::SignEvent;
    use nostr::prelude::{Keys, Timestamp, UnsignedEvent};
    use serde_json::json;

    use super::*;

    #[test]
    fn mute_list_head_ids_are_case_insensitive_and_return_canonical_hex() {
        let id = EventId::from_hex(&"af".repeat(32)).unwrap();
        let list = crate::HostMuteList {
            event_id: Some(id.to_hex().to_ascii_uppercase()),
            created_at: Some(42),
            public_tags: Vec::new(),
            private_tags: Vec::new(),
        };

        assert_eq!(mute_head(&list).unwrap(), Some((id, 42)));
        assert_eq!(
            IdentitySnapshot::Mutes(list).head().unwrap(),
            Some((id, 42))
        );
    }

    #[test]
    fn mute_edits_only_remove_exact_equivalents_from_the_chosen_side() {
        use crate::{ListEntry, ListPrivacy};
        let tag = vec!["word".to_owned(), "NEWS".to_owned(), "extension".to_owned()];
        let list = crate::HostMuteList {
            event_id: None,
            created_at: None,
            public_tags: vec![
                tag.clone(),
                vec!["word".into(), "news".into()],
                vec!["p".into(), "private".into()],
            ],
            private_tags: vec![],
        };
        let edit = |privacy, present| IdentityChange::SetMuteListEntry {
            entry: ListEntry::Word {
                word: "News".into(),
            },
            privacy,
            present,
        };
        assert_eq!(
            mute_edit_tags(&list, &edit(ListPrivacy::Public, false)).unwrap(),
            &list.public_tags[..2]
        );
        assert!(
            mute_edit_tags(&list, &edit(ListPrivacy::Public, true))
                .unwrap()
                .is_empty()
        );
        assert!(
            mute_edit_tags(&list, &edit(ListPrivacy::Private, false))
                .unwrap()
                .is_empty()
        );
        assert_eq!(
            mute_edit_tags(&list, &edit(ListPrivacy::Private, true))
                .unwrap()
                .len(),
            1
        );
    }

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
            edit_document(account, &base(&first), Some(&latest), &change),
            Err(SocialError::IdentityConflict)
        ));
        assert!(matches!(
            edit_document(account, &base(&latest), None, &change),
            Err(SocialError::IdentityUnavailable)
        ));
        assert!(matches!(
            edit_document(account, &IdentityBase::Initialize, Some(&latest), &change),
            Err(SocialError::IdentityConflict)
        ));
        let (tags, content) = edit_document(account, &base(&latest), Some(&latest), &change)
            .unwrap()
            .unwrap();
        assert_eq!(content, "legacy relay map");
        assert_eq!(tags[0].as_slice(), ["extension", "keep"]);
        assert_eq!(tags[1].as_slice(), ["p", &target]);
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
        let (tags, content) = edit_document(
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
        assert!(tags.iter().eq(event.tags.iter()));
        assert_eq!(
            serde_json::from_str::<Value>(&content).unwrap(),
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
        let (tags, content) = edit_document(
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
            tags[0].as_slice(),
            ["r", "wss://relay.example/", "write", "extension payload"]
        );
        assert!(tags.iter().skip(1).eq(current.tags.iter().skip(1)));
        assert_eq!(content, current.content);
    }

    #[test]
    fn interrupted_host_write_keeps_its_claim_after_reopen() {
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("identity.sqlite");
        let connection = Connection::open(&path).unwrap();
        publication::migrate(&connection).unwrap();
        migrate(&connection).unwrap();
        let token = "host-edit";
        let request = "follow-one-account";
        let keys = Keys::generate();
        let base_event = state(&keys, Kind::ContactList, &[], "", Timestamp::from_secs(100));
        let base = base(&base_event);
        assert_eq!(
            identity_receipt(&connection, token, request).unwrap(),
            IdentityReceipt::Missing
        );
        let base_id = base_event.id.to_hex();
        claim_identity_receipt(
            &connection,
            token,
            request,
            &base,
            Some((&base_id, base_event.created_at.as_secs())),
        )
        .unwrap();
        drop(connection);

        let connection = Connection::open(&path).unwrap();
        assert!(matches!(
            claim_identity_receipt(
                &connection,
                token,
                request,
                &base,
                Some((&base_id, base_event.created_at.as_secs())),
            ),
            Err(SocialError::IdentityMutationUncertain)
        ));
        assert!(matches!(
            identity_receipt(&connection, token, "different-intent"),
            Err(SocialError::PublicationConflict)
        ));
        let rejected = "host-preflight-rejected";
        claim_identity_receipt(
            &connection,
            rejected,
            request,
            &IdentityBase::Initialize,
            None,
        )
        .unwrap();
        finish_identity_receipt(
            &connection,
            rejected,
            &Err(SocialError::IdentityUnavailable),
            true,
        )
        .unwrap();
        assert_eq!(
            identity_receipt(&connection, rejected, request).unwrap(),
            IdentityReceipt::Missing
        );

        let confirmed = "host-confirmed";
        claim_identity_receipt(
            &connection,
            confirmed,
            request,
            &IdentityBase::Initialize,
            None,
        )
        .unwrap();
        finish_identity_receipt(&connection, confirmed, &Ok(()), true).unwrap();
        assert_eq!(
            identity_receipt(&connection, confirmed, request).unwrap(),
            IdentityReceipt::Applied
        );

        let cancelled = "cancelled-before-dispatch";
        claim_identity_receipt(
            &connection,
            cancelled,
            request,
            &IdentityBase::Initialize,
            None,
        )
        .unwrap();
        finish_identity_receipt(&connection, cancelled, &Err(SocialError::Cancelled), false)
            .unwrap();
        assert_eq!(
            identity_receipt(&connection, cancelled, request).unwrap(),
            IdentityReceipt::Missing
        );

        let unchanged = "already-following";
        record_identity_unchanged(&connection, unchanged, request).unwrap();
        record_identity_unchanged(&connection, unchanged, request).unwrap();
        assert_eq!(
            identity_receipt(&connection, unchanged, request).unwrap(),
            IdentityReceipt::Unchanged
        );
        assert!(matches!(
            record_identity_unchanged(&connection, unchanged, "different-intent"),
            Err(SocialError::PublicationConflict)
        ));
    }

    #[test]
    fn uncertain_receipt_records_only_a_matching_verified_base_order() {
        let db = Connection::open_in_memory().unwrap();
        publication::migrate(&db).unwrap();
        migrate(&db).unwrap();
        let keys = Keys::generate();
        let base_event = state(&keys, Kind::Metadata, &[], "{}", Timestamp::from_secs(42));
        let base = base(&base_event);

        let base_id = base_event.id.to_hex();
        claim_identity_receipt(
            &db,
            "ordered",
            "intent",
            &base,
            Some((&base_id, base_event.created_at.as_secs())),
        )
        .unwrap();
        assert_eq!(
            identity_receipt(&db, "ordered", "intent").unwrap(),
            IdentityReceipt::Pending {
                base_known: true,
                base_event_id: Some(base_event.id.to_hex()),
                base_created_at: Some(42),
            }
        );
        assert!(matches!(
            claim_identity_receipt(&db, "unverified", "intent", &base, None),
            Err(SocialError::IdentityUnavailable)
        ));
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
