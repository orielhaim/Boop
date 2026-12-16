use std::ops::ControlFlow;
use std::sync::Arc;
use std::sync::atomic::Ordering;
use std::time::Duration;

use bitcoin_hashes::sha256;
use nostr::prelude::{Coordinate, Event, EventId, Filter, Kind, Nip19, PublicKey, SingleLetterTag};
use rusqlite::Connection;
use tokio::time::Instant;
use tokio_util::sync::CancellationToken;

use crate::presentation::{
    ReadView, Reference, Target, post_kind, quote_reference, reply_references, repost_reference,
    resolution_filters,
};
use crate::relay::Network;
use crate::runtime::Operation;
use crate::storage::{AccountStore, private_error};
use crate::sync::{self, History, Scope};
use crate::{CoverageState, RequestPriority, SocialCancellation, SocialError, SocialSession};

const LIVE_KINDS: &[u16] = &[
    1, 3, 6, 7, 16, 20, 21, 22, 1018, 1068, 1111, 30023, 34235, 34236,
];
pub(crate) const RETAIN: jiff::SignedDuration = jiff::SignedDuration::from_hours(24 * 30);
const DELIVERY_AGE: jiff::SignedDuration = jiff::SignedDuration::from_mins(15);
const DELIVERY_RETRY: jiff::SignedDuration = jiff::SignedDuration::from_secs(15);
const MAX_ROWS: u32 = 2048;
const MAX_PENDING_TARGETS: usize = 192;
const MAX_PENDING_TARGETS_BATCH: usize = 48;
const MAX_PENDING_SOURCES_BATCH: usize = 48;
const MAX_INBOX_RECOVERY_SCAN: usize = 16_384;
const INBOX_SCOPES: [&str; 3] = [
    "notifications:p",
    "notifications:P",
    "notifications:own-posts",
];

#[derive(Clone, Copy, Debug, PartialEq, Eq, uniffi::Enum, serde::Serialize)]
#[serde(rename_all = "snake_case")]
pub enum NotificationKind {
    Mention,
    Reply,
    Reaction,
    Repost,
    Quote,
    Follow,
    PollResponse,
}

const NOTIFICATION_KINDS: &[NotificationKind] = &[
    NotificationKind::Mention,
    NotificationKind::Reply,
    NotificationKind::Reaction,
    NotificationKind::Repost,
    NotificationKind::Quote,
    NotificationKind::Follow,
    NotificationKind::PollResponse,
];

impl NotificationKind {
    fn storage_index(self) -> u16 {
        NOTIFICATION_KINDS
            .iter()
            .position(|kind| *kind == self)
            .expect("known notification kind") as u16
    }
}

#[derive(uniffi::Record)]
pub struct HostNotification {
    pub account: String,
    pub generation: u64,
    pub id: String,
    pub kind: NotificationKind,
}

#[derive(Clone, uniffi::Record, serde::Serialize)]
pub struct SocialNotification {
    pub id: String,
    pub kind: NotificationKind,
    pub event_id: String,
    pub target: Option<crate::ContentTarget>,
    pub author: String,
    pub created_at: u64,
    pub read: bool,
    pub delivery: NotificationDelivery,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, uniffi::Enum, serde::Serialize)]
#[serde(rename_all = "snake_case")]
pub enum NotificationDelivery {
    Pending,
    Delivered,
    PermissionUnavailable,
    Suppressed,
    TemporaryFailure,
}

#[derive(uniffi::Record, serde::Serialize)]
pub struct NotificationCoverage {
    pub relay_url: String,
    pub complete_through: Option<u64>,
    pub state: CoverageState,
}

#[derive(uniffi::Record, serde::Serialize)]
pub struct NotificationPage {
    #[serde(serialize_with = "crate::browsing::decimal")]
    pub revision: u64,
    pub notifications: Vec<SocialNotification>,
    pub next_cursor: Option<String>,
    pub coverage: Vec<NotificationCoverage>,
    pub resolution_pending: u32,
    pub resolution_incomplete: bool,
    pub retention_limited: bool,
}

#[derive(Clone, Debug, PartialEq, Eq)]
enum Availability {
    Eligible(Option<crate::ContentTarget>),
    Suppressed,
    Unavailable,
}

pub(crate) fn migrate(db: &Connection) -> Result<(), SocialError> {
    db.execute_batch(
        "CREATE TABLE social_notifications (
        id TEXT PRIMARY KEY, event_id TEXT NOT NULL, author TEXT NOT NULL,
        created_at INTEGER NOT NULL, kind INTEGER NOT NULL CHECK(kind BETWEEN 0 AND 6),
        read INTEGER NOT NULL DEFAULT 0, delivered INTEGER NOT NULL DEFAULT 0,
        delivery_due INTEGER NOT NULL DEFAULT 0
    ) WITHOUT ROWID;
    CREATE INDEX social_notifications_order ON social_notifications(created_at DESC, id DESC);
    CREATE INDEX social_notifications_delivery ON social_notifications(delivery_due,created_at,id)
            WHERE read=0 AND delivered IN (0,4);",
    )
    .map_err(private_error)?;
    db.execute_batch(
        "CREATE TABLE social_notification_relays (url TEXT PRIMARY KEY) WITHOUT ROWID;
         CREATE TABLE social_notification_pending (
            event_id TEXT NOT NULL, created_at INTEGER NOT NULL,
            target_kind INTEGER NOT NULL CHECK(target_kind IN (0,1)), target TEXT NOT NULL,
            PRIMARY KEY(event_id,target_kind,target)
         ) WITHOUT ROWID;
         CREATE INDEX social_notification_pending_order
            ON social_notification_pending(created_at,event_id);
         CREATE INDEX social_notification_pending_target
            ON social_notification_pending(target_kind,target,event_id);
         CREATE TABLE social_notification_resolution_state (
            id INTEGER PRIMARY KEY CHECK(id=1), incomplete_until INTEGER NOT NULL DEFAULT 0
         );
         INSERT INTO social_notification_resolution_state(id,incomplete_until) VALUES(1,0);",
    )
    .map_err(private_error)
}

pub(crate) fn migrate_delivery(db: &Connection) -> Result<(), SocialError> {
    db.execute_batch(
        "CREATE TABLE social_notification_preferences (
            id INTEGER PRIMARY KEY CHECK(id=1), device_alerts INTEGER NOT NULL CHECK(device_alerts IN (0,1))
         );
         INSERT INTO social_notification_preferences VALUES(1,0);",
    )
    .map_err(private_error)
}

pub(crate) fn delivery_enabled(db: &Connection) -> Result<bool, SocialError> {
    db.query_row(
        "SELECT device_alerts FROM social_notification_preferences WHERE id=1",
        [],
        |row| row.get(0),
    )
    .map_err(private_error)
}

fn kind(
    event: &Event,
    viewer: PublicKey,
    read: &ReadView<'_>,
) -> Result<Option<NotificationKind>, SocialError> {
    if event.pubkey == viewer || !LIVE_KINDS.contains(&event.kind.as_u16()) || event.is_expired() {
        return Ok(None);
    }
    let verifies_target =
        |target: &Target, reference: Option<&Reference>| -> Result<bool, SocialError> {
            let target = read.resolve(target)?;
            match target {
                Some(target) => Ok(reference.is_none_or(|reference| reference.matches(&target))
                    && target.pubkey == viewer
                    && post_kind(target.kind)
                    && !target.is_expired()
                    && (event.kind != Kind::PollResponse
                        || crate::polls::parse(&target).is_some_and(|poll| {
                            crate::polls::selections(&target, &poll, event)
                                .next()
                                .is_some()
                        }))
                    && read.withdrawals(&[&target])?.is_empty()),
                None => Ok(false),
            }
        };
    let addressed = event.tags.public_keys().any(|key| key == viewer);
    if event.kind == Kind::ContactList {
        if !addressed {
            return Ok(None);
        }
        let head = read.latest(&Coordinate::new(event.kind, event.pubkey))?;
        return Ok((head.is_some_and(|head| head.id == event.id)
            && read.withdrawals(&[event])?.is_empty())
        .then_some(NotificationKind::Follow));
    }
    if let Some(reference) = repost_reference(event) {
        return Ok(verifies_target(&reference.target, Some(&reference))?
            .then_some(NotificationKind::Repost));
    }
    if matches!(event.kind, Kind::Reaction | Kind::PollResponse) {
        let tag = notification_target_id(event);
        return Ok(match tag {
            Some(id) if verifies_target(&Target::Event(id), None)? => {
                Some(if event.kind == Kind::Reaction {
                    NotificationKind::Reaction
                } else {
                    NotificationKind::PollResponse
                })
            }
            _ => None,
        });
    }
    let reply = reply_references(event);
    for reference in reply.parent.iter().chain(reply.root.iter()) {
        if verifies_target(&reference.target, Some(reference))? {
            return Ok(Some(NotificationKind::Reply));
        }
    }
    for reference in event.tags.iter().filter_map(quote_reference).take(8) {
        if verifies_target(&reference.target, Some(&reference))? {
            return Ok(Some(NotificationKind::Quote));
        }
    }
    let explicit_mention = mentions_viewer(&event.content, viewer);
    Ok((explicit_mention
        || (addressed
            && reply.root.is_none()
            && reply.parent.is_none()
            && !event.tags.iter().any(|tag| tag.kind() == "q")))
    .then_some(NotificationKind::Mention))
}

fn mentions_viewer(content: &str, viewer: PublicKey) -> bool {
    crate::content::inline_references(content).any(|reference| match reference {
        Nip19::Pubkey(key) => key == viewer,
        Nip19::Profile(profile) => profile.public_key == viewer,
        _ => false,
    })
}

fn unresolved_references(
    event: &Event,
    viewer: PublicKey,
    read: &ReadView<'_>,
) -> Result<Vec<Target>, SocialError> {
    if event.is_expired()
        || event.created_at.as_secs()
            < crate::time::shift(crate::time::now(), -RETAIN).as_second() as u64
    {
        return Ok(Vec::new());
    }
    let mut targets = std::collections::BTreeSet::new();
    if let Some(reference) = repost_reference(event) {
        targets.insert(reference.target);
    }
    if let Some(id) = notification_target_id(event) {
        targets.insert(Target::Event(id));
    }
    let reply = reply_references(event);
    targets.extend(
        reply
            .parent
            .iter()
            .chain(reply.root.iter())
            .map(|reference| reference.target.clone()),
    );
    targets.extend(
        event
            .tags
            .iter()
            .filter_map(quote_reference)
            .take(8)
            .map(|reference| reference.target),
    );
    let addressed = event.tags.iter().any(|tag| {
        matches!(tag.as_slice(), [name, key, ..]
            if matches!(name.as_str(), "p" | "P") && PublicKey::from_hex(key).ok() == Some(viewer))
    });
    let quoted_author = event.tags.iter().any(|tag| {
        matches!(tag.as_slice(), [name, _, _, author, ..]
            if name == "q" && PublicKey::from_hex(author).ok() == Some(viewer))
    });
    let viewer_address = targets
        .iter()
        .any(|target| matches!(target, Target::Address(address) if address.public_key == viewer));
    if !addressed && !quoted_author && !viewer_address {
        return Ok(Vec::new());
    }
    let mut unresolved = Vec::new();
    for target in targets {
        if matches!(target, Target::External(_)) || read.resolve(&target)?.is_some() {
            continue;
        }
        unresolved.push(target);
        if unresolved.len() == MAX_PENDING_TARGETS {
            break;
        }
    }
    Ok(unresolved)
}

fn notification_target_id(event: &Event) -> Option<EventId> {
    match event.kind {
        Kind::Reaction => event.tags.event_ids().last(),
        Kind::PollResponse => crate::polls::response_target(event),
        _ => None,
    }
}

fn target_storage(target: &Target) -> Option<(u8, String)> {
    match target {
        Target::Event(id) => Some((0, id.to_hex())),
        Target::Address(address) => Some((1, address.to_string())),
        Target::External(_) => None,
    }
}

fn set_pending(
    store: &AccountStore,
    id: EventId,
    created_at: u64,
    targets: &[Target],
) -> Result<bool, SocialError> {
    let event_id = id.to_hex();
    let mut expected: Vec<_> = targets
        .iter()
        .take(MAX_PENDING_TARGETS)
        .filter_map(target_storage)
        .collect();
    expected.sort_unstable();
    expected.dedup();
    let mut query = store
        .private
        .prepare_cached(
            "SELECT target_kind,target FROM social_notification_pending WHERE event_id=?1
             ORDER BY target_kind,target",
        )
        .map_err(private_error)?;
    let current = query
        .query_map([&event_id], |row| {
            Ok((row.get::<_, u8>(0)?, row.get::<_, String>(1)?))
        })
        .map_err(private_error)?
        .collect::<Result<Vec<_>, _>>()
        .map_err(private_error)?;
    drop(query);
    let mut updated = current != expected;
    if updated {
        store
            .private
            .execute_batch("SAVEPOINT notification_pending_update")
            .map_err(private_error)?;
        let update = (|| -> Result<(), SocialError> {
            store
                .private
                .execute(
                    "DELETE FROM social_notification_pending WHERE event_id=?1",
                    [&event_id],
                )
                .map_err(private_error)?;
            for (kind, value) in expected {
                store.private.execute(
                "INSERT INTO social_notification_pending(event_id,created_at,target_kind,target)
                 VALUES(?1,?2,?3,?4)",
                (&event_id, created_at as i64, kind, value),
            )
            .map_err(private_error)?;
            }
            let count: u32 = store
                .private
                .query_row(
                    "SELECT count(DISTINCT event_id) FROM social_notification_pending",
                    [],
                    |row| row.get(0),
                )
                .map_err(private_error)?;
            if count > MAX_ROWS {
                updated |= store.private.execute(
                    "UPDATE social_notification_resolution_state SET incomplete_until=max(incomplete_until,?1) WHERE id=1",
                    [crate::time::shift(crate::time::now(), RETAIN).as_second()],
                ).map_err(private_error)? != 0;
            }
            store
                .private
                .execute(
                    "DELETE FROM social_notification_pending WHERE created_at<?1 OR event_id IN
             (SELECT event_id FROM social_notification_pending GROUP BY event_id
              ORDER BY max(created_at) DESC,event_id DESC LIMIT -1 OFFSET ?2)",
                    (
                        crate::time::shift(crate::time::now(), -RETAIN).as_second(),
                        MAX_ROWS,
                    ),
                )
                .map_err(private_error)?;
            Ok(())
        })();
        match update {
            Ok(()) => store
                .private
                .execute_batch("RELEASE notification_pending_update")
                .map_err(private_error)?,
            Err(error) => {
                let _ = store.private.execute_batch(
                    "ROLLBACK TO notification_pending_update; RELEASE notification_pending_update",
                );
                return Err(error);
            }
        }
    }
    Ok(updated)
}

fn clear_pending(store: &AccountStore, event: EventId) -> Result<bool, SocialError> {
    store
        .private
        .execute(
            "DELETE FROM social_notification_pending WHERE event_id=?1",
            [event.to_hex()],
        )
        .map(|changed| changed != 0)
        .map_err(private_error)
}

fn pending_targets(
    store: &AccountStore,
    viewer: PublicKey,
    cursor: usize,
) -> Result<(Vec<Target>, usize, bool), SocialError> {
    let read = ReadView::new(&store.public()?.db, &store.private, viewer, false)?;
    let cutoff = crate::time::shift(crate::time::now(), -RETAIN).as_second();
    let total: i64 = store
        .private
        .query_row(
            "SELECT count(*) FROM (SELECT 1 FROM social_notification_pending
             WHERE created_at>=?1 AND NOT(target_kind=0 AND target=event_id) GROUP BY target_kind,target)",
            [cutoff],
            |row| row.get(0),
        )
        .map_err(private_error)?;
    let total = usize::try_from(total).map_err(|_| SocialError::PrivateStorage)?;
    let offset = if total == 0 { 0 } else { cursor % total };
    let mut query = store
        .private
        .prepare_cached(
            "SELECT target_kind,target FROM social_notification_pending
             WHERE created_at>=?3 AND NOT(target_kind=0 AND target=event_id) GROUP BY target_kind,target
             ORDER BY min(created_at),target_kind,target LIMIT ?1 OFFSET ?2",
        )
        .map_err(private_error)?;
    let rows = query
        .query_map(
            (MAX_PENDING_TARGETS_BATCH as i64, offset as i64, cutoff),
            |row| Ok((row.get::<_, u8>(0)?, row.get::<_, String>(1)?)),
        )
        .map_err(private_error)?;
    let mut targets = Vec::new();
    for row in rows {
        let (kind, value) = row.map_err(private_error)?;
        let target = match kind {
            0 => EventId::from_hex(&value).ok().map(Target::Event),
            1 => Coordinate::parse(&value).ok().map(Target::Address),
            _ => None,
        };
        if let Some(target) = target
            && read.resolve(&target)?.is_none()
        {
            targets.push(target);
        }
    }
    let next = if total == 0 {
        0
    } else {
        (offset + MAX_PENDING_TARGETS_BATCH.min(total - offset)) % total
    };
    Ok((targets, next, total != 0))
}

fn pending_sources(
    store: &AccountStore,
    viewer: PublicKey,
    cursor: usize,
) -> Result<(Vec<Target>, usize, bool), SocialError> {
    let read = ReadView::new(&store.public()?.db, &store.private, viewer, false)?;
    let cutoff = crate::time::shift(crate::time::now(), -RETAIN).as_second();
    let total: i64 = store
        .private
        .query_row(
            "SELECT count(*) FROM (SELECT 1 FROM social_notification_pending
             WHERE created_at>=?1 GROUP BY event_id)",
            [cutoff],
            |row| row.get(0),
        )
        .map_err(private_error)?;
    let total = usize::try_from(total).map_err(|_| SocialError::PrivateStorage)?;
    let offset = if total == 0 { 0 } else { cursor % total };
    let mut query = store
        .private
        .prepare_cached(
            "SELECT event_id FROM social_notification_pending
             WHERE created_at>=?3 GROUP BY event_id
             ORDER BY max(created_at),event_id LIMIT ?1 OFFSET ?2",
        )
        .map_err(private_error)?;
    let rows = query
        .query_map(
            (MAX_PENDING_SOURCES_BATCH as i64, offset as i64, cutoff),
            |row| row.get::<_, String>(0),
        )
        .map_err(private_error)?;
    let mut sources = Vec::new();
    for row in rows {
        let id = EventId::from_hex(&row.map_err(private_error)?)
            .map_err(|_| SocialError::PrivateStorage)?;
        if read.event(id)?.is_none() {
            sources.push(Target::Event(id));
        }
    }
    let next = if total == 0 {
        0
    } else {
        (offset + MAX_PENDING_SOURCES_BATCH.min(total - offset)) % total
    };
    Ok((sources, next, total != 0))
}

fn reprocess_cached_pending(
    store: &AccountStore,
    viewer: PublicKey,
    cursor: usize,
) -> Result<(bool, usize, bool), SocialError> {
    let cutoff = crate::time::shift(crate::time::now(), -RETAIN).as_second();
    let total: i64 = store
        .private
        .query_row(
            "SELECT count(*) FROM (SELECT 1 FROM social_notification_pending
             WHERE created_at>=?1 GROUP BY event_id)",
            [cutoff],
            |row| row.get(0),
        )
        .map_err(private_error)?;
    let total = usize::try_from(total).map_err(|_| SocialError::PrivateStorage)?;
    let offset = if total == 0 { 0 } else { cursor % total };
    let mut query = store
        .private
        .prepare_cached(
            "SELECT event_id FROM social_notification_pending
             WHERE created_at>=?3 GROUP BY event_id
             ORDER BY max(created_at),event_id LIMIT ?1 OFFSET ?2",
        )
        .map_err(private_error)?;
    let ids = query
        .query_map(
            (MAX_PENDING_SOURCES_BATCH as i64, offset as i64, cutoff),
            |row| row.get::<_, String>(0),
        )
        .map_err(private_error)?
        .collect::<Result<Vec<_>, _>>()
        .map_err(private_error)?;
    drop(query);
    let read = ReadView::new(&store.public()?.db, &store.private, viewer, false)?;
    let mut changed = false;
    for raw in ids {
        let id = EventId::from_hex(&raw).map_err(|_| SocialError::PrivateStorage)?;
        if let Some(event) = read.event(id)? {
            changed |= record(store, viewer, &event, &read)?;
        }
    }
    if changed {
        prune(store, viewer)?;
        store.notify_notifications();
    }
    let next = if total == 0 {
        0
    } else {
        (offset + MAX_PENDING_SOURCES_BATCH.min(total - offset)) % total
    };
    Ok((changed, next, total != 0))
}

fn pending_count(db: &Connection) -> Result<u32, SocialError> {
    db.query_row(
        "SELECT count(DISTINCT event_id) FROM social_notification_pending WHERE created_at>=?1",
        [crate::time::shift(crate::time::now(), -RETAIN).as_second()],
        |row| row.get(0),
    )
    .map_err(private_error)
}

fn resolution_incomplete(db: &Connection) -> Result<bool, SocialError> {
    let until: i64 = db
        .query_row(
            "SELECT incomplete_until FROM social_notification_resolution_state WHERE id=1",
            [],
            |row| row.get(0),
        )
        .map_err(private_error)?;
    Ok(until > crate::time::now().as_second() || pending_count(db)? != 0)
}

fn pending_events_for_target(
    store: &AccountStore,
    event: &Event,
) -> Result<Vec<EventId>, SocialError> {
    let mut ids = std::collections::BTreeSet::new();
    let mut query = store
        .private
        .prepare_cached(
            "SELECT event_id FROM social_notification_pending
             WHERE target_kind=?1 AND target=?2 AND created_at>=?3",
        )
        .map_err(private_error)?;
    for target in Target::aliases(event) {
        let Some((kind, value)) = target_storage(&target) else {
            continue;
        };
        let rows = query
            .query_map(
                (
                    kind,
                    value,
                    crate::time::shift(crate::time::now(), -RETAIN).as_second(),
                ),
                |row| row.get::<_, String>(0),
            )
            .map_err(private_error)?;
        for row in rows {
            if let Ok(id) = row
                .map_err(private_error)
                .and_then(|id| EventId::from_hex(&id).map_err(|_| SocialError::PrivateStorage))
            {
                ids.insert(id);
            }
        }
    }
    Ok(ids.into_iter().take(MAX_ROWS as usize).collect())
}

fn resolve_pending_for(
    store: &AccountStore,
    viewer: PublicKey,
    target_event: &Event,
) -> Result<bool, SocialError> {
    let waiting = pending_events_for_target(store, target_event)?;
    if waiting.is_empty() {
        return Ok(false);
    }
    let read = ReadView::new(&store.public()?.db, &store.private, viewer, false)?;
    let mut changed = false;
    for event_id in waiting {
        let Some(event) = read.event(event_id)? else {
            continue;
        };
        changed |= record(store, viewer, &event, &read)?;
    }
    if changed {
        prune(store, viewer)?;
    }
    Ok(changed)
}

fn record(
    store: &AccountStore,
    viewer: PublicKey,
    event: &Event,
    read: &ReadView<'_>,
) -> Result<bool, SocialError> {
    if event.is_expired()
        || event.created_at.as_secs()
            < crate::time::shift(crate::time::now(), -RETAIN).as_second() as u64
    {
        return clear_pending(store, event.id);
    }
    let Some(kind) = kind(event, viewer, read)? else {
        let unresolved = unresolved_references(event, viewer, read)?;
        let pending_changed =
            set_pending(store, event.id, event.created_at.as_secs(), &unresolved)?;
        return Ok(pending_changed);
    };
    let id = if kind == NotificationKind::Follow {
        event.pubkey.to_hex()
    } else {
        event.id.to_hex()
    };
    let index = kind.storage_index();
    let changed = store.private.execute(
        "INSERT INTO social_notifications(id,event_id,author,created_at,kind) VALUES(?1,?2,?3,?4,?5)
         ON CONFLICT(id) DO UPDATE SET event_id=excluded.event_id,created_at=excluded.created_at,
             kind=excluded.kind
             WHERE excluded.event_id != social_notifications.event_id OR excluded.kind != social_notifications.kind",
        (id, event.id.to_hex(), event.pubkey.to_hex(), event.created_at.as_secs() as i64, index),
    ).map_err(|_| SocialError::PrivateStorage)?;
    Ok((changed != 0) | clear_pending(store, event.id)?)
}

fn prune(store: &AccountStore, viewer: PublicKey) -> Result<(), SocialError> {
    let cutoff = crate::time::shift(crate::time::now(), -RETAIN).as_second();
    store
        .private
        .execute(
            "DELETE FROM social_notifications WHERE created_at < ?1 OR id IN
        (SELECT id FROM social_notifications ORDER BY created_at DESC,id DESC LIMIT -1 OFFSET ?2)",
            (cutoff, MAX_ROWS),
        )
        .map_err(|_| SocialError::PrivateStorage)?;
    prune_pending(store, viewer, false)?;
    Ok(())
}

fn prune_pending(
    store: &AccountStore,
    viewer: PublicKey,
    check_expiration: bool,
) -> Result<bool, SocialError> {
    let mut changed = store
        .private
        .execute(
            "DELETE FROM social_notification_pending WHERE created_at < ?1",
            [crate::time::shift(crate::time::now(), -RETAIN).as_second()],
        )
        .map(|deleted| deleted != 0)
        .map_err(private_error)?;
    if !check_expiration {
        return Ok(changed);
    }
    let ids = {
        let mut query = store
            .private
            .prepare_cached("SELECT DISTINCT event_id FROM social_notification_pending")
            .map_err(private_error)?;
        query
            .query_map([], |row| row.get::<_, String>(0))
            .map_err(private_error)?
            .collect::<Result<Vec<_>, _>>()
            .map_err(private_error)?
    };
    let read = ReadView::new(&store.public()?.db, &store.private, viewer, false)?;
    for raw in ids {
        let id = EventId::from_hex(&raw).map_err(|_| SocialError::PrivateStorage)?;
        if read.event(id)?.is_some_and(|event| event.is_expired()) {
            changed |= store
                .private
                .execute(
                    "DELETE FROM social_notification_pending WHERE event_id=?1",
                    [raw],
                )
                .map_err(private_error)?
                != 0;
        }
    }
    Ok(changed)
}

fn committed(
    store: &AccountStore,
    viewer: PublicKey,
    event: &Event,
    operation: &crate::runtime::Operation,
) -> Result<(), SocialError> {
    let mut changed = false;
    // Resolve activity which arrived before its locally authored target.
    if event.pubkey == viewer && post_kind(event.kind) {
        let aliases = Target::aliases(event)
            .filter(|target| !matches!(target, Target::Address(address) if !address.kind.is_addressable()))
            .collect::<Vec<_>>();
        let since = crate::time::to_nostr(crate::time::shift(crate::time::now(), -RETAIN));
        let filters = if aliases.iter().any(|target| {
            matches!(target, Target::Address(address)
                if address.to_string().len() > crate::presentation::MAX_TAG_INDEX_BYTES)
        }) {
            incoming(viewer).to_vec()
        } else {
            crate::presentation::reference_filters(
                &aliases,
                &[
                    ('e', LIVE_KINDS),
                    ('E', LIVE_KINDS),
                    ('a', LIVE_KINDS),
                    ('A', LIVE_KINDS),
                    ('q', LIVE_KINDS),
                ],
            )
            .into_iter()
            .map(|filter| filter.since(since))
            .collect()
        };
        changed |= record_matching(store, viewer, &filters, operation)?;
    } else if event.pubkey != viewer && LIVE_KINDS.contains(&event.kind.as_u16()) {
        let read = ReadView::new(&store.public()?.db, &store.private, viewer, false)?;
        changed = record(store, viewer, event, &read)?;
        if changed {
            prune(store, viewer)?;
        }
    }
    if changed || event.kind == Kind::EventDeletion {
        store.notify_notifications();
    }
    if post_kind(event.kind) && resolve_pending_for(store, viewer, event)? {
        store.notify_notifications();
    }
    Ok(())
}

fn incoming(viewer: PublicKey) -> [Filter; 2] {
    let since = crate::time::to_nostr(crate::time::shift(crate::time::now(), -RETAIN));
    [
        Filter::new()
            .pubkey(viewer)
            .kinds(LIVE_KINDS.iter().copied().map(Kind::from))
            .since(since),
        Filter::new()
            .kind(Kind::Comment)
            .custom_tag(
                SingleLetterTag::try_from('P').expect("valid NIP-22 root tag"),
                viewer.to_hex(),
            )
            .since(since),
    ]
}

fn record_matching(
    store: &AccountStore,
    viewer: PublicKey,
    filters: &[Filter],
    operation: &crate::runtime::Operation,
) -> Result<bool, SocialError> {
    let read = ReadView::new(&store.public()?.db, &store.private, viewer, false)?;
    let filters = filters
        .iter()
        .map(|filter| {
            crate::storage::native_filter(&filter.clone().limit(MAX_INBOX_RECOVERY_SCAN + 1))
        })
        .collect::<Result<Vec<_>, _>>()?;
    let writes = store
        .private
        .unchecked_transaction()
        .map_err(private_error)?;
    let mut scanned = 0usize;
    let mut changed = read
        .db
        .try_fold(&read.transaction, &filters, Ok(false), |state, note| {
            scanned += 1;
            if scanned > MAX_INBOX_RECOVERY_SCAN {
                return ControlFlow::Break(Ok(state.unwrap_or(false)));
            }
            if scanned.is_multiple_of(64)
                && let Err(error) = operation.check()
            {
                return ControlFlow::Break(Err(error));
            }
            if note.pubkey() == viewer.as_bytes()
                || (note.tags().count() == 0 && !mentions_viewer(note.content(), viewer))
            {
                return ControlFlow::Continue(state);
            }
            match crate::storage::event_from_note(&note)
                .and_then(|event| record(store, viewer, &event, &read))
            {
                Ok(updated) => ControlFlow::Continue(Ok(updated || state.unwrap_or(false))),
                Err(error) => ControlFlow::Break(Err(error)),
            }
        })
        .map_err(crate::storage::public_error)??;
    if scanned > MAX_INBOX_RECOVERY_SCAN {
        changed |= store
            .private
            .execute(
                "UPDATE social_notification_resolution_state
                 SET incomplete_until=?1 WHERE id=1 AND incomplete_until<?1",
                [crate::time::shift(crate::time::now(), RETAIN).as_second()],
            )
            .map_err(private_error)?
            != 0;
    }
    prune(store, viewer)?;
    writes.commit().map_err(private_error)?;
    Ok(changed)
}

fn reconcile_cached_notifications(
    store: &AccountStore,
    viewer: PublicKey,
    operation: &crate::runtime::Operation,
) -> Result<(), SocialError> {
    operation.check()?;
    let since = crate::time::to_nostr(crate::time::shift(crate::time::now(), -RETAIN));
    let recent = Filter::new()
        .kinds(LIVE_KINDS.iter().copied().map(Kind::from))
        .since(since);
    for filters in [&incoming(viewer)[..], &[recent]] {
        if record_matching(store, viewer, filters, operation)? {
            store.notify_notifications();
        }
    }
    Ok(())
}

fn row(row: &rusqlite::Row<'_>) -> rusqlite::Result<SocialNotification> {
    let kind: u16 = row.get(1)?;
    Ok(SocialNotification {
        id: row.get(0)?,
        kind: *NOTIFICATION_KINDS
            .get(usize::from(kind))
            .ok_or(rusqlite::Error::InvalidQuery)?,
        event_id: row.get(2)?,
        target: None,
        author: row.get(3)?,
        created_at: u64::try_from(row.get::<_, i64>(4)?)
            .map_err(|_| rusqlite::Error::InvalidQuery)?,
        read: row.get(5)?,
        delivery: match row.get::<_, u16>(6)? {
            0 => NotificationDelivery::Pending,
            1 => NotificationDelivery::Delivered,
            2 => NotificationDelivery::PermissionUnavailable,
            3 => NotificationDelivery::Suppressed,
            4 => NotificationDelivery::TemporaryFailure,
            _ => return Err(rusqlite::Error::InvalidQuery),
        },
    })
}

fn available(
    store: &AccountStore,
    item: &SocialNotification,
    viewer: PublicKey,
) -> Result<Availability, SocialError> {
    let read = ReadView::new(&store.public()?.db, &store.private, viewer, false)?;
    let id = EventId::from_hex(&item.event_id).map_err(|_| SocialError::PrivateStorage)?;
    let missing = if let Some(event) = read.event(id)? {
        let visibility = store
            .moderation
            .decision(&event, store.graph.neighborhood());
        if !read.withdrawals(&[&event])?.is_empty() {
            return Ok(Availability::Suppressed);
        }
        match visibility {
            crate::PostVisibility::DistanceUnavailable
            | crate::PostVisibility::ModerationUnavailable => {
                return Ok(Availability::Unavailable);
            }
            state if !state.visible() => return Ok(Availability::Suppressed),
            _ => {}
        }
        if kind(&event, viewer, &read)? == Some(item.kind) {
            let target = match item.kind {
                NotificationKind::Follow => None,
                NotificationKind::Repost => {
                    repost_reference(&event).map(|reference| reference.target)
                }
                NotificationKind::Reaction | NotificationKind::PollResponse => {
                    notification_target_id(&event).map(Target::Event)
                }
                NotificationKind::Mention | NotificationKind::Reply | NotificationKind::Quote => {
                    Some(Target::Event(id))
                }
            };
            return Ok(Availability::Eligible(target.map(|target| target.view())));
        }
        unresolved_references(&event, viewer, &read)?
    } else {
        vec![Target::Event(id)]
    };
    if missing.is_empty() {
        return Ok(Availability::Suppressed);
    }
    if set_pending(store, id, item.created_at, &missing)? {
        store.notify_notifications();
    }
    Ok(Availability::Unavailable)
}

pub(crate) async fn observe_inbox(
    session: Arc<SocialSession>,
    network: Arc<Network>,
    stop: CancellationToken,
) {
    let Ok(signer) = session.account_signer() else {
        return;
    };
    let viewer = signer.account;
    let (mut changes, mut notifications, has_pending, mut commits) = loop {
        let setup = Operation::background(&stop, None);
        match session
            .with_store(&setup, |store| {
                let changes = store.changes.subscribe();
                let commits = store.collect_view_commits();
                reconcile_cached_notifications(store, viewer, &setup)?;
                Ok((
                    changes,
                    store.notification_revision.subscribe(),
                    pending_count(&store.private)? != 0,
                    commits,
                ))
            })
            .await
        {
            Ok(state) => break state,
            Err(SocialError::Cancelled | SocialError::Retired) => return,
            Err(_) => {
                tokio::select! {
                    () = stop.cancelled() => return,
                    () = tokio::time::sleep(Duration::from_secs(2)) => {}
                }
            }
        }
    };
    let mut scope = None;
    let mut live = None;
    let mut mute_revision = None;
    let mut last_resolution_attempt = None;
    let mut resolution_due = has_pending.then(Instant::now);
    let mut resolution_cursor = (0, 0, 0);
    let mut recover_commits = false;
    let mut projection_expiration = None;
    loop {
        let op = Operation::background(&stop, Some(session.options.deadline()));
        if recover_commits {
            let result = session
                .with_store(&op, |store| {
                    let (next, events) = store.committed_since(commits, |note| {
                        let Ok(kind) = u16::try_from(note.kind()) else {
                            return false;
                        };
                        LIVE_KINDS.contains(&kind)
                            || kind == 5
                            || note.pubkey() == viewer.as_bytes() && post_kind(Kind::from(kind))
                    })?;
                    if let Some(events) = events {
                        for event in events {
                            op.check()?;
                            committed(store, viewer, &event, &op)?;
                        }
                    } else {
                        reconcile_cached_notifications(store, viewer, &op)?;
                    }
                    Ok(next)
                })
                .await;
            if let Ok(next) = result {
                commits = next;
                recover_commits = false;
            }
        }
        let expired_projection =
            projection_expiration.is_some_and(|expiration| expiration <= crate::time::now());
        let graph_state = session
            .with_store(&op, |store| {
                store.refresh_graph(&op)?;
                Ok((
                    (store.cache_epoch(), store.public()?.graph_revision()),
                    store
                        .moderation
                        .next_expiration()
                        .into_iter()
                        .chain(store.graph.next_expiration())
                        .min(),
                ))
            })
            .await;
        match graph_state {
            Ok((revision, expiration)) => {
                projection_expiration = expiration;
                if mute_revision != Some(revision) || expired_projection {
                    if crate::moderation::refresh_mutes(&session, &op)
                        .await
                        .is_ok()
                    {
                        mute_revision = Some(revision);
                        if expired_projection {
                            let _ = session
                                .with_store(&op, |store| {
                                    store.notify_notifications();
                                    Ok(())
                                })
                                .await;
                        }
                    } else if expired_projection {
                        projection_expiration = Some(crate::time::shift(
                            crate::time::now(),
                            jiff::SignedDuration::from_secs(2),
                        ));
                    }
                }
            }
            Err(_) if expired_projection => {
                projection_expiration = Some(crate::time::shift(
                    crate::time::now(),
                    jiff::SignedDuration::from_secs(2),
                ));
            }
            Err(_) => {}
        }
        let next = session
            .with_store(&op, |store| {
                let mut query = store.private.prepare_cached(
                "SELECT n.url FROM social_notification_relays n JOIN relay_config r USING(url)
                 WHERE r.read=1 ORDER BY n.url",
            ).map_err(|_| SocialError::PrivateStorage)?;
                let routes = query
                    .query_map([], |row| row.get(0))
                    .map_err(|_| SocialError::PrivateStorage)?
                    .collect::<Result<Vec<String>, _>>()
                    .map_err(|_| SocialError::PrivateStorage)?;
                Ok((store.cache_epoch(), routes))
            })
            .await;
        if let Ok(next) = next
            && scope.as_ref() != Some(&next)
        {
            let token = stop.child_token();
            live = Some(token.clone().drop_guard());
            let filters: Vec<_> = incoming(viewer).map(|filter| filter.limit(128)).into();
            for url in &next.1 {
                session.tasks.spawn_on(
                    catch_up(
                        session.clone(),
                        network.clone(),
                        token.clone(),
                        url.clone(),
                        viewer,
                    ),
                    &session.runtime,
                );
                session.tasks.spawn_on(
                    crate::window_sync::follow(
                        session.clone(),
                        network.clone(),
                        token.clone(),
                        url.clone(),
                        filters.clone(),
                        crate::window_sync::LivePurpose::Notifications,
                    ),
                    &session.runtime,
                );
            }
            scope = Some(next);
            let pending_op = Operation::background(&stop, None);
            let pending = session
                .with_store(&pending_op, |store| pending_count(&store.private))
                .await
                .ok();
            resolution_due = match pending {
                Some(0) => None,
                Some(_) => {
                    let earliest = last_resolution_attempt
                        .map(|attempt| attempt + Duration::from_secs(30))
                        .unwrap_or_else(Instant::now);
                    Some(resolution_due.map_or(earliest, |due| due.min(earliest)))
                }
                None if scope.as_ref().is_some_and(|(_, urls)| !urls.is_empty()) => {
                    Some(Instant::now() + Duration::from_secs(30))
                }
                None => None,
            };
        }
        let retry = match deliver_one(&session, &signer, &op).await {
            Ok(true) => {
                tokio::task::yield_now().await;
                continue;
            }
            Ok(false) => match session
                .with_store(&op, |store| {
                    if store.moderation.ready() && *store.notification_delivery.borrow() {
                        delivery_retry(&store.private, crate::time::now())
                    } else {
                        Ok(None)
                    }
                })
                .await
            {
                Ok(retry) => retry,
                Err(_) => Some(Duration::from_secs(15)),
            },
            Err(SocialError::Retired | SocialError::Cancelled) => break,
            Err(_) => Some(Duration::from_secs(15)),
        };
        let retry = if recover_commits {
            Some(
                retry
                    .unwrap_or(Duration::from_secs(2))
                    .min(Duration::from_secs(2)),
            )
        } else {
            retry
        };
        let resolution_due_at = resolution_due;
        tokio::select! {
            () = stop.cancelled() => break,
            updated = changes.changed() => {
                if updated.is_err() { break; }
                recover_commits = true;
            }
            updated = notifications.changed() => {
                if updated.is_err() { break; }
                let pending_op = Operation::background(&stop, None);
                let pending = session
                    .with_store(&pending_op, |store| pending_count(&store.private))
                    .await
                    .ok();
                match pending {
                    Some(0) => resolution_due = None,
                    Some(_) => {
                        let earliest = last_resolution_attempt
                            .map(|attempt| attempt + Duration::from_secs(30))
                            .unwrap_or_else(Instant::now);
                        resolution_due =
                            Some(resolution_due.map_or(earliest, |due| due.min(earliest)));
                    }
                    None if scope.as_ref().is_some_and(|(_, urls)| !urls.is_empty()) => {
                        resolution_due.get_or_insert_with(|| {
                            Instant::now() + Duration::from_secs(30)
                        });
                    }
                    None => {}
                }
            }
            () = async {
                if let Some(due) = resolution_due_at {
                    tokio::time::sleep_until(due).await;
                } else {
                    std::future::pending().await
                }
            } => {
                let mut attempted = false;
                let mut local_changed = false;
                let mut next_cursor = resolution_cursor;
                let routes = scope.as_ref().map_or(&[][..], |(_, urls)| urls.as_slice());
                if routes.is_empty() {
                    let pending_op =
                        Operation::background(&stop, Some(session.options.deadline()));
                    if let Ok((changed, next)) = session.with_store(&pending_op, |store| {
                        let pruned = prune_pending(store, viewer, true)?;
                        let (changed, next, _) = reprocess_cached_pending(store, viewer, resolution_cursor.2)?;
                        if pruned || changed {
                            store.notify_notifications();
                        }
                        Ok((pruned || changed, next))
                    }).await {
                        attempted = true;
                        local_changed = changed;
                        // Removing rows changes offsets. Restart a pass before
                        // deciding that all remaining references need a wakeup.
                        next_cursor.2 = if changed { 0 } else { next };
                    }
                }
                for url in routes {
                    let (did_attempt, candidate_cursor) = resolve_pending_targets(
                        session.clone(),
                        network.clone(),
                        stop.clone(),
                        url.clone(),
                        viewer,
                        resolution_cursor,
                    )
                    .await;
                    if did_attempt {
                        attempted = true;
                        next_cursor = candidate_cursor;
                    }
                }
                if attempted {
                    last_resolution_attempt = Some(Instant::now());
                    resolution_cursor = next_cursor;
                }
                let pending_op = Operation::background(&stop, Some(session.options.deadline()));
                let pending = session
                    .with_store(&pending_op, |store| pending_count(&store.private))
                    .await;
                resolution_due = match pending {
                    Ok(0) => None,
                    Err(_) => Some(Instant::now() + Duration::from_secs(2)),
                    Ok(_) if !routes.is_empty() => Some(Instant::now() + Duration::from_secs(30)),
                    Ok(_) if !attempted => Some(Instant::now() + Duration::from_secs(2)),
                    Ok(_) if local_changed || next_cursor.2 != 0 => Some(Instant::now()),
                    Ok(_) => None,
                };
            }
            () = async {
                if let Some(expiration) = projection_expiration {
                    let delay = Duration::try_from(expiration - crate::time::now())
                        .unwrap_or_default();
                    tokio::time::sleep(delay).await;
                } else {
                    std::future::pending().await
                }
            } => {}
            () = async {
                if let Some(delay) = retry { tokio::time::sleep(delay).await; }
                else { std::future::pending().await }
            } => {}
        }
    }
    drop(live);
}

fn delivery_retry(db: &Connection, now: jiff::Timestamp) -> Result<Option<Duration>, SocialError> {
    let cutoff = crate::time::shift(now, -DELIVERY_AGE).as_second();
    let next: Option<i64> = db
        .query_row(
            "SELECT min(delivery_due) FROM social_notifications n
             WHERE read=0 AND delivered IN (0,4) AND created_at>=?1
             AND NOT EXISTS(SELECT 1 FROM social_notification_pending p WHERE p.event_id=n.event_id)",
            [cutoff],
            |row| row.get(0),
        )
        .map_err(private_error)?;
    Ok(next
        .and_then(|next| crate::time::from_seconds(next as u64))
        .map(|next| Duration::try_from(next - now).unwrap_or_default()))
}

async fn deliver_one(
    session: &SocialSession,
    signer: &crate::host::AccountSigner,
    op: &crate::runtime::Operation,
) -> Result<bool, SocialError> {
    let now = crate::time::now();
    let (pending, progress) = session
        .with_store(op, |store| {
            if !store.moderation.ready() || !*store.notification_delivery.borrow() {
                return Ok((None, false));
            }
            crate::moderation::refresh_distance(store, signer.account, op)?;
            let cutoff = crate::time::shift(now, -DELIVERY_AGE).as_second();
            let mut query = store.private.prepare_cached(
            "SELECT id,kind,event_id,author,created_at,read,delivered FROM social_notifications n
             WHERE read=0 AND delivered IN (0,4) AND created_at>=?1 AND delivery_due<=?2
             AND NOT EXISTS(SELECT 1 FROM social_notification_pending p WHERE p.event_id=n.event_id)
             ORDER BY created_at ASC,id ASC LIMIT 64",
        ).map_err(|_| SocialError::PrivateStorage)?;
            let candidates = query
                .query_map((cutoff, now.as_second()), row)
                .map_err(private_error)?
                .collect::<Result<Vec<_>, _>>()
                .map_err(|_| SocialError::PrivateStorage)?;
            let mut progress = false;
            for item in candidates {
                match available(store, &item, signer.account)? {
                    Availability::Eligible(_) => {
                        return Ok((Some(item), progress));
                    }
                    Availability::Unavailable => {
                        store.private.execute(
                            "UPDATE social_notifications SET delivery_due=?3 WHERE id=?1 AND event_id=?2",
                            (&item.id, &item.event_id, crate::time::shift(now, DELIVERY_RETRY).as_second()),
                        ).map_err(private_error)?;
                        progress = true;
                    }
                    Availability::Suppressed => {
                        store
                            .private
                            .execute(
                                "UPDATE social_notifications SET delivered=3 WHERE id=?1 AND event_id=?2",
                                (&item.id, &item.event_id),
                            )
                            .map_err(private_error)?;
                        progress = true;
                    }
                }
            }
            if progress {
                store.notify_notifications();
            }
            Ok((None, progress))
        })
        .await?;
    let Some(item) = pending else {
        return Ok(progress);
    };
    op.wait(signer.authorize()).await?;
    let eligible = session
        .with_store(op, |store| {
            if !store.moderation.ready() || !*store.notification_delivery.borrow() {
                return Ok(None);
            }
            let moderation = store.moderation_revision.clone();
            let graph = store.public()?.graph_revision_signal();
            let moderation_revision = moderation.load(Ordering::Acquire);
            let graph_revision = graph.load(Ordering::Acquire);
            let rechecked_at = crate::time::now();
            let recheck_cutoff = crate::time::shift(rechecked_at, -DELIVERY_AGE).as_second();
            crate::moderation::refresh_distance(store, signer.account, op)?;
            let queued: bool = store
                .private
                .query_row(
                    "SELECT EXISTS(SELECT 1 FROM social_notifications
                 WHERE id=?1 AND event_id=?2 AND kind=?3 AND read=0 AND delivered IN (0,4)
                   AND created_at>=?4 AND delivery_due<=?5)",
                    (
                        &item.id,
                        &item.event_id,
                        item.kind.storage_index(),
                        recheck_cutoff,
                        rechecked_at.as_second(),
                    ),
                    |row| row.get(0),
                )
                .map_err(private_error)?;
            if !queued {
                return Ok(None);
            }
            let availability = available(store, &item, signer.account)?;
            if availability == Availability::Suppressed
                && store
                    .private
                    .execute(
                        "UPDATE social_notifications SET delivered=3
                         WHERE id=?1 AND event_id=?2 AND delivered IN (0,4)",
                        (&item.id, &item.event_id),
                    )
                    .map_err(private_error)?
                    != 0
            {
                store.notify_notifications();
            }
            Ok(matches!(availability, Availability::Eligible(_)).then(|| {
                (
                    moderation,
                    moderation_revision,
                    graph,
                    graph_revision,
                    store.changes.subscribe(),
                    store.notification_delivery.subscribe(),
                )
            }))
        })
        .await?;
    let Some((moderation, moderation_revision, graph, graph_revision, mut changes, mut preference)) =
        eligible
    else {
        return Ok(false);
    };
    let dispatch = op.wait(async {
        let platform_id = sha256::Hash::hash(format!("{}:{}", session.account, item.id).as_bytes());
        signer
            .host
            .deliver_notification(HostNotification {
                account: session.account.clone(),
                generation: session.generation,
                id: platform_id.to_string(),
                kind: item.kind,
            })
            .await?;
        signer.authorize().await
    });
    let delivered = tokio::select! {
        biased;
        _ = preference.changed() => return Ok(false),
        _ = changes.wait_for(|_| {
            moderation.load(Ordering::Acquire) != moderation_revision
                || graph.load(Ordering::Acquire) != graph_revision
        }) => return Ok(false),
        result = dispatch => result,
    };
    let (status, due) = match delivered {
        Ok(()) => (1, 0),
        Err(SocialError::NotificationPermissionUnavailable) => (2, 0),
        Err(SocialError::NotificationDeliveryFailed) => (
            4,
            crate::time::shift(crate::time::now(), DELIVERY_RETRY).as_second(),
        ),
        Err(error) => return Err(error),
    };
    session
        .with_store(op, |store| {
            if store
                .private
                .execute(
                    "UPDATE social_notifications SET delivered=?4,delivery_due=?5
                 WHERE id=?1 AND event_id=?2 AND kind=?3 AND read=0 AND delivered IN (0,4)",
                    (
                        item.id,
                        item.event_id,
                        item.kind.storage_index(),
                        status,
                        due,
                    ),
                )
                .map_err(private_error)?
                != 0
            {
                store.notify_notifications();
            }
            Ok(())
        })
        .await?;
    Ok(true)
}

async fn catch_up(
    session: Arc<SocialSession>,
    network: Arc<Network>,
    stop: CancellationToken,
    url: String,
    viewer: PublicKey,
) {
    loop {
        let until = crate::time::now();
        let since = crate::time::shift(until, -RETAIN);
        let [mut addressed, mut root] = incoming(viewer);
        addressed.since = None;
        root.since = None;
        let authored = Filter::new().author(viewer).kinds(
            LIVE_KINDS
                .iter()
                .copied()
                .map(Kind::from)
                .filter(|kind| post_kind(*kind)),
        );
        let mut complete = true;
        for (filter, name) in [addressed, root, authored].into_iter().zip(INBOX_SCOPES) {
            let op = Operation::background(&stop, Some(session.options.deadline()));
            let result = async {
                let _slot = network.slot(RequestPriority::Normal, &op).await?;
                let peer = network.peer(&url, &op).await?;
                peer.connect(&op).await?;
                let mut scope = Scope::new(filter, History { since, until }).named(name);
                scope.relay_specific = true;
                sync::history(&session, &peer, &url, &scope, &op).await
            }
            .await;
            let through = result.ok().and_then(|(epoch, coverage)| {
                if !session.cache_epoch_matches(epoch) {
                    return None;
                }
                coverage
                    .last()
                    .filter(|report| report.state == CoverageState::Complete)
                    .and_then(|report| report.complete_through)
            });
            complete &= through.is_some_and(|time| time >= until.as_second() as u64);
            let _ = session
                .with_store(&op, |store| {
                    store.notify_notifications();
                    Ok(())
                })
                .await;
            if stop.is_cancelled() {
                return;
            }
        }
        let interval = Duration::from_secs(if complete { 120 } else { 5 });
        tokio::select! {
            () = stop.cancelled() => return,
            () = tokio::time::sleep(interval) => {}
        }
    }
}

async fn resolve_pending_targets(
    session: Arc<SocialSession>,
    network: Arc<Network>,
    stop: CancellationToken,
    url: String,
    viewer: PublicKey,
    cursor: (usize, usize, usize),
) -> (bool, (usize, usize, usize)) {
    let op = Operation::background(&stop, Some(session.options.deadline()));
    let (targets, next_cursor, has_candidates) = match session
        .with_store(&op, |store| {
            let configured: bool = store
                .private
                .query_row(
                    "SELECT EXISTS(SELECT 1 FROM social_notification_relays n
                 JOIN relay_config r USING(url) WHERE n.url=?1 AND r.read=1)",
                    [&url],
                    |row| row.get(0),
                )
                .map_err(private_error)?;
            if prune_pending(store, viewer, true)? {
                store.notify_notifications();
            }
            let (reprocessed, cached_cursor, has_cached) =
                reprocess_cached_pending(store, viewer, cursor.2)?;
            if !configured {
                return Ok((
                    Vec::new(),
                    (cursor.0, cursor.1, cached_cursor),
                    reprocessed || has_cached,
                ));
            }
            let (targets, next_target, has_targets) = pending_targets(store, viewer, cursor.0)?;
            let (sources, next_source, has_sources) = pending_sources(store, viewer, cursor.1)?;
            let mut requests =
                Vec::with_capacity(MAX_PENDING_TARGETS_BATCH + MAX_PENDING_SOURCES_BATCH);
            let mut targets = targets.into_iter();
            let mut sources = sources.into_iter();
            loop {
                let target = targets.next();
                let source = sources.next();
                if target.is_none() && source.is_none() {
                    break;
                }
                requests.extend(source);
                requests.extend(target);
            }
            Ok((
                requests,
                (
                    next_target,
                    if has_sources { next_source } else { cursor.1 },
                    cached_cursor,
                ),
                has_targets || has_sources || reprocessed || has_cached,
            ))
        })
        .await
    {
        Ok(batch) => batch,
        _ => return (false, cursor),
    };
    if !has_candidates {
        return (false, next_cursor);
    }
    let filters = resolution_filters(&targets)
        .into_iter()
        .map(|filter| {
            let limit = filter.ids.as_ref().map_or(1, |ids| ids.len());
            filter.limit(limit)
        })
        .collect::<Vec<_>>();
    if filters.is_empty() {
        return (true, next_cursor);
    }
    let result = async {
        let _slot = network.slot(RequestPriority::Normal, &op).await?;
        let peer = network.peer(&url, &op).await?;
        peer.connect(&op).await?;
        Ok::<_, SocialError>((_slot, peer))
    }
    .await;
    let Ok((_slot, peer)) = result else {
        return (true, next_cursor);
    };
    for batch in filters.chunks(8) {
        let response = sync::req_matching(
            &peer,
            batch,
            MAX_PENDING_TARGETS_BATCH + MAX_PENDING_SOURCES_BATCH,
            &op,
            nostr::filter::MatchEventOptions::default(),
        )
        .await;
        for event in response.events {
            if session.commit_from(event, Some(&url), &op).await.is_err() && op.check().is_err() {
                return (true, next_cursor);
            }
        }
        if op.check().is_err() {
            break;
        }
    }
    (true, next_cursor)
}

fn coverage(db: &Connection) -> Result<Vec<NotificationCoverage>, SocialError> {
    let mut rows = db
        .prepare_cached(
            "SELECT n.url FROM social_notification_relays n JOIN relay_config r USING(url)
         WHERE r.read=1 ORDER BY n.url",
        )
        .map_err(private_error)?;
    let urls = rows
        .query_map([], |row| row.get::<_, String>(0))
        .map_err(private_error)?
        .collect::<Result<Vec<_>, _>>()
        .map_err(private_error)?;
    urls.into_iter()
        .map(|url| {
            let mut complete_through = Some(u64::MAX);
            for scope in INBOX_SCOPES {
                complete_through = complete_through
                    .zip(sync::checkpoint(db, &url, scope)?)
                    .map(|(previous, next)| previous.min(next));
            }
            let threshold =
                crate::time::shift(crate::time::now(), -jiff::SignedDuration::from_mins(2))
                    .as_second() as u64;
            let state = if complete_through.is_some_and(|time| time >= threshold) {
                CoverageState::Complete
            } else {
                CoverageState::Partial
            };
            Ok(NotificationCoverage {
                relay_url: url,
                complete_through,
                state,
            })
        })
        .collect()
}

#[uniffi::export]
impl SocialSession {
    pub(crate) async fn notification_device_alerts(
        self: Arc<Self>,
        enabled: Option<bool>,
        cancellation: Arc<SocialCancellation>,
    ) -> Result<bool, SocialError> {
        self.run(cancellation, move |session, op, _| async move {
            session
                .with_store(&op, |store| {
                    let previous = *store.notification_delivery.borrow();
                    let Some(enabled) = enabled.filter(|enabled| *enabled != previous) else {
                        return Ok(previous);
                    };
                    let tx = store.private.transaction().map_err(private_error)?;
                    tx.execute(
                        "UPDATE social_notification_preferences SET device_alerts=?1 WHERE id=1",
                        [enabled],
                    )
                    .map_err(private_error)?;
                    if enabled {
                        tx.execute(
                        "UPDATE social_notifications SET delivered=3 WHERE delivered IN (0,2,4)",
                        [],
                    ).map_err(private_error)?;
                    }
                    tx.commit().map_err(private_error)?;
                    store.notification_delivery.send_replace(enabled);
                    store.notify_notifications();
                    Ok(enabled)
                })
                .await
        })
        .await
    }

    pub async fn configure_notification_relays(
        self: Arc<Self>,
        relays: Vec<String>,
    ) -> Result<(), SocialError> {
        if relays.len() > 2 {
            return Err(SocialError::InvalidConfiguration);
        }
        let urls = relays
            .iter()
            .map(|url| crate::relay::canonical_url(url, self.options.allow_loopback_relay))
            .collect::<Result<std::collections::BTreeSet<_>, _>>()?;
        self.run(
            SocialCancellation::new(),
            move |session, op, _| async move {
                session
                    .with_store(&op, |store| {
                        let configured = crate::routing::relays(&store.private)?;
                        if urls.iter().any(|url| {
                            !configured
                                .iter()
                                .any(|relay| relay.read && relay.url == *url)
                        }) {
                            return Err(SocialError::InvalidConfiguration);
                        }
                        let tx = store
                            .private
                            .transaction()
                            .map_err(|_| SocialError::PrivateStorage)?;
                        tx.execute("DELETE FROM social_notification_relays", [])
                            .map_err(|_| SocialError::PrivateStorage)?;
                        for url in urls {
                            tx.execute("INSERT INTO social_notification_relays VALUES(?1)", [url])
                                .map_err(|_| SocialError::PrivateStorage)?;
                        }
                        tx.commit().map_err(|_| SocialError::PrivateStorage)?;
                        store.notify_views();
                        store.notify_notifications();
                        Ok(())
                    })
                    .await
            },
        )
        .await
    }

    pub async fn notifications(
        self: Arc<Self>,
        limit: u32,
        cursor: Option<String>,
    ) -> Result<NotificationPage, SocialError> {
        self.notification_page(limit, cursor, SocialCancellation::new())
            .await
    }
}

impl SocialSession {
    pub(crate) async fn notification_page(
        self: Arc<Self>,
        limit: u32,
        cursor: Option<String>,
        cancellation: Arc<SocialCancellation>,
    ) -> Result<NotificationPage, SocialError> {
        if !(1..=256).contains(&limit) {
            return Err(SocialError::InvalidConfiguration);
        }
        self.run(cancellation, move |session, op, _| async move {
            session.ensure_blocks(&op).await?;
            let viewer = session.account_signer()?.account;
            session.with_store(&op, |store| {
                if !store.moderation.ready() {
                    return Err(SocialError::ModerationUnavailable);
                }
                crate::moderation::refresh_distance(store, viewer, &op)?;
                let cursor = cursor.as_deref().map(|value| {
                    let (time, id) = value.split_once(':').ok_or(SocialError::InvalidConfiguration)?;
                    let time = time.parse::<i64>().map_err(|_| SocialError::InvalidConfiguration)?;
                    let _ = EventId::from_hex(id).map_err(|_| SocialError::InvalidConfiguration)?;
                    Ok::<_, SocialError>((time, id))
                }).transpose()?;
                let mut query = store.private.prepare_cached(
                    "SELECT id,kind,event_id,author,created_at,read,delivered FROM social_notifications
                     WHERE (created_at,id) < (?1,?2) AND created_at>=?3 ORDER BY created_at DESC,id DESC LIMIT 256",
                ).map_err(|_| SocialError::PrivateStorage)?;
                let (time, id) = cursor.unwrap_or((i64::MAX, ""));
                let cutoff = crate::time::shift(crate::time::now(), -RETAIN).as_second();
                let mut result = Vec::new();
                let mut next_cursor = None;
                let mut scanned = 0;
                let candidates = query
                    .query_map((time, id, cutoff), row)
                    .map_err(private_error)?
                    .collect::<Result<Vec<_>, _>>()
                    .map_err(private_error)?;
                drop(query);
                for mut item in candidates {
                    next_cursor = Some(format!("{}:{}", item.created_at, item.id));
                    scanned += 1;
                    match available(store, &item, viewer)? {
                        Availability::Eligible(target) => {
                            item.target = target;
                            result.push(item);
                            if result.len() == limit as usize {
                                break;
                            }
                        }
                        Availability::Unavailable | Availability::Suppressed => {}
                    }
                }
                let retained: u32 = store.private.query_row("SELECT count(*) FROM social_notifications", [], |row| row.get(0)).map_err(private_error)?;
                Ok(NotificationPage { revision: *store.notification_revision.borrow(), notifications: result,
                    next_cursor: next_cursor.filter(|_| scanned == 256 || scanned != 0 && scanned >= limit as usize),
                    coverage: coverage(&store.private)?,
                    resolution_pending: pending_count(&store.private)?,
                    resolution_incomplete: resolution_incomplete(&store.private)?,
                    retention_limited: retained >= MAX_ROWS,
                })
            }).await
        }).await
    }
}

#[uniffi::export]
impl SocialSession {
    pub async fn retry_notification_delivery(self: Arc<Self>) -> Result<(), SocialError> {
        self.run(SocialCancellation::new(), move |session, op, _| async move {
            session.with_store(&op, |store| {
                let cutoff = crate::time::shift(crate::time::now(), -DELIVERY_AGE).as_second();
                store.private.execute(
                    "UPDATE social_notifications SET delivered=0 WHERE delivered=2 AND read=0 AND created_at>=?1",
                    [cutoff],
                ).map_err(private_error)?;
                store.notify_notifications();
                Ok(())
            }).await
        }).await
    }

    pub async fn mark_notifications_read(
        self: Arc<Self>,
        ids: Vec<String>,
    ) -> Result<(), SocialError> {
        if ids.len() > 100 || ids.iter().any(|id| EventId::from_hex(id).is_err()) {
            return Err(SocialError::InvalidConfiguration);
        }
        self.run(
            SocialCancellation::new(),
            move |session, op, _| async move {
                session
                    .with_store(&op, |store| {
                        let ids =
                            serde_json::to_string(&ids).map_err(|_| SocialError::PrivateStorage)?;
                        if store
                            .private
                            .execute(
                                "UPDATE social_notifications SET read=1 WHERE read=0
                    AND id IN (SELECT value FROM json_each(?1))",
                                [ids],
                            )
                            .map_err(|_| SocialError::PrivateStorage)?
                            != 0
                        {
                            store.notify_notifications();
                        }
                        Ok(())
                    })
                    .await
            },
        )
        .await
    }

    pub async fn observe_notifications(
        self: Arc<Self>,
        revision: u64,
        cancellation: Arc<SocialCancellation>,
    ) -> Result<u64, SocialError> {
        self.run_with_budget(cancellation, None, move |session, op, _| async move {
            let mut changes = session
                .with_store(&op, |store| Ok(store.notification_revision.subscribe()))
                .await?;
            op.wait(async {
                let current = changes
                    .wait_for(|current| *current != revision)
                    .await
                    .map_err(|_| SocialError::Retired)?;
                Ok(*current)
            })
            .await
        })
        .await
    }
}

#[cfg(test)]
mod tests {
    use nostr::event::IntoEventBuilder;
    use std::time::Duration;

    use futures::StreamExt;
    use nostr::nips::nip10::TextNoteReplyBuilder;
    use nostr::nips::nip18::Nip18Tag;
    use nostr::prelude::{EventBuilder, FinalizeEvent, Keys, Tag, Timestamp, ToBech32};
    use rusqlite::Connection;
    use tokio_util::sync::CancellationToken;
    use zeroize::Zeroizing;

    use super::*;
    use crate::storage::PublicStore;

    async fn store(public: &PublicStore, event: &Event) {
        let mut stream = public.subscribe_event(event.id).unwrap();
        public.enqueue_from(event, None).unwrap();
        let events = tokio::time::timeout(Duration::from_secs(5), stream.next())
            .await
            .expect("native writer commits")
            .expect("subscription remains open");
        assert!(!events.is_empty());
    }

    #[tokio::test]
    async fn missing_reply_target_is_queued_for_bounded_resolution_then_clears() {
        let directory = tempfile::tempdir().unwrap();
        let public = PublicStore::open(directory.path(), 16, None).unwrap();
        let private = Connection::open_in_memory().unwrap();
        let target_author = Keys::generate();
        let activity_author = Keys::generate();
        let target = EventBuilder::new(Kind::TextNote, "old post")
            .custom_created_at(Timestamp::from_secs(1))
            .finalize(&target_author)
            .unwrap();
        let activity = TextNoteReplyBuilder::new("recent reply", &target)
            .finalize(&activity_author)
            .unwrap();

        let viewer = target_author.public_key();
        let read = ReadView::new(&public.db, &private, viewer, false).unwrap();
        let missing = unresolved_references(&activity, viewer, &read).unwrap();
        assert_eq!(missing, [Target::Event(target.id)]);
        assert!(resolution_filters(&missing).iter().any(|filter| {
            filter
                .ids
                .as_ref()
                .is_some_and(|ids| ids.contains(&target.id))
        }));
        drop(read);
        let unrelated = Keys::generate().public_key();
        let read = ReadView::new(&public.db, &private, unrelated, false).unwrap();
        assert!(
            unresolved_references(&activity, unrelated, &read)
                .unwrap()
                .is_empty()
        );
        let expired = EventBuilder::new(Kind::TextNote, "expired reply")
            .tag(Tag::event(target.id))
            .tag(Tag::public_key(viewer))
            .tag(
                Tag::parse(vec![
                    "expiration".into(),
                    crate::time::shift(crate::time::now(), -jiff::SignedDuration::from_secs(1))
                        .as_second()
                        .to_string(),
                ])
                .unwrap(),
            )
            .custom_created_at(crate::time::to_nostr(crate::time::now()))
            .finalize(&activity_author)
            .unwrap();
        assert!(
            unresolved_references(&expired, viewer, &read)
                .unwrap()
                .is_empty()
        );
        drop(read);

        store(&public, &target).await;
        let read = ReadView::new(&public.db, &private, viewer, false).unwrap();
        assert!(
            unresolved_references(&activity, viewer, &read)
                .unwrap()
                .is_empty()
        );
    }

    #[tokio::test]
    async fn missing_notification_target_remains_unavailable_for_later_resolution() {
        let directory = tempfile::tempdir().unwrap();
        let viewer = Keys::generate();
        let mut account = AccountStore::open(
            directory.path(),
            &viewer.public_key().to_hex(),
            Zeroizing::new(vec![51; 32]),
            16,
        )
        .unwrap();
        account
            .moderation
            .update_host(crate::HostModerationSnapshot {
                revision: 1,
                blocked: Vec::new(),
                mute_list: None,
            })
            .unwrap();
        account.moderation.set_mutes(None, &[], true);
        let target_author = Keys::generate();
        let target = EventBuilder::new(Kind::TextNote, "older target")
            .custom_created_at(Timestamp::from_secs(1))
            .finalize(&viewer)
            .unwrap();
        let activity = TextNoteReplyBuilder::new("recent reply", &target)
            .finalize(&target_author)
            .unwrap();
        store(account.public().unwrap(), &activity).await;
        let item = SocialNotification {
            id: activity.id.to_hex(),
            kind: NotificationKind::Reply,
            event_id: activity.id.to_hex(),
            target: None,
            author: activity.pubkey.to_hex(),
            created_at: activity.created_at.as_secs(),
            read: false,
            delivery: NotificationDelivery::Pending,
        };

        assert_eq!(
            available(&account, &item, viewer.public_key()).unwrap(),
            Availability::Unavailable
        );
    }

    #[tokio::test]
    async fn pending_local_replies_continue_after_a_batch_without_progress() {
        let directory = tempfile::tempdir().unwrap();
        let viewer = Keys::generate();
        let author = Keys::generate();
        let account = AccountStore::open(
            directory.path(),
            &viewer.public_key().to_hex(),
            Zeroizing::new(vec![61; 32]),
            16,
        )
        .unwrap();
        let now = Timestamp::now().as_secs();
        let mut last = None;
        for index in 0..=MAX_PENDING_SOURCES_BATCH {
            let target = EventBuilder::new(Kind::TextNote, format!("target {index}"))
                .finalize(&viewer)
                .unwrap();
            let reply = TextNoteReplyBuilder::new(format!("reply {index}"), &target)
                .into_event_builder()
                .custom_created_at(Timestamp::from_secs(
                    now - MAX_PENDING_SOURCES_BATCH as u64 + index as u64,
                ))
                .finalize(&author)
                .unwrap();
            let read = ReadView::new(
                &account.public().unwrap().db,
                &account.private,
                viewer.public_key(),
                false,
            )
            .unwrap();
            assert!(record(&account, viewer.public_key(), &reply, &read).unwrap());
            if index == MAX_PENDING_SOURCES_BATCH {
                last = Some((target, reply));
            }
        }
        let (target, reply) = last.unwrap();
        store(account.public().unwrap(), &reply).await;
        store(account.public().unwrap(), &target).await;
        let (changed, cursor, _) =
            reprocess_cached_pending(&account, viewer.public_key(), 0).unwrap();
        assert!(!changed);
        assert_eq!(cursor, 48);
        let (changed, cursor, _) =
            reprocess_cached_pending(&account, viewer.public_key(), cursor).unwrap();
        assert!(changed);
        assert_eq!(cursor, 0);
        assert_eq!(pending_count(&account.private).unwrap(), 48);
        let kind: u16 = account
            .private
            .query_row(
                "SELECT kind FROM social_notifications WHERE id=?1",
                [reply.id.to_hex()],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(kind, NotificationKind::Reply.storage_index());
    }

    #[tokio::test]
    async fn cached_reply_is_recorded_as_reply() {
        let directory = tempfile::tempdir().unwrap();
        let viewer = Keys::generate();
        let author = Keys::generate();
        let account = AccountStore::open(
            directory.path(),
            &viewer.public_key().to_hex(),
            Zeroizing::new(vec![61; 32]),
            16,
        )
        .unwrap();
        let target = EventBuilder::new(Kind::TextNote, "parent")
            .finalize(&viewer)
            .unwrap();
        let reply = TextNoteReplyBuilder::new("reply", &target)
            .finalize(&author)
            .unwrap();
        store(account.public().unwrap(), &target).await;
        store(account.public().unwrap(), &reply).await;
        let read = ReadView::new(
            &account.public().unwrap().db,
            &account.private,
            viewer.public_key(),
            false,
        )
        .unwrap();
        record(&account, viewer.public_key(), &reply, &read).unwrap();
        let first_kind: u16 = account
            .private
            .query_row(
                "SELECT kind FROM social_notifications WHERE id=?1",
                [reply.id.to_hex()],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(first_kind, 1);
        account
            .private
            .execute(
                "UPDATE social_notifications SET kind=0,read=1,delivered=1 WHERE id=?1",
                [reply.id.to_hex()],
            )
            .unwrap();
        record(&account, viewer.public_key(), &reply, &read).unwrap();
        let recorded: (u16, i64, i64) = account
            .private
            .query_row(
                "SELECT kind,read,delivered FROM social_notifications WHERE id=?1",
                [reply.id.to_hex()],
                |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
            )
            .unwrap();
        assert_eq!(recorded, (1, 1, 1));
    }

    #[tokio::test]
    async fn repeated_follow_updates_activity_time_without_resetting_read_or_delivery() {
        let directory = tempfile::tempdir().unwrap();
        let viewer = Keys::generate();
        let author = Keys::generate();
        let account = AccountStore::open(
            directory.path(),
            &viewer.public_key().to_hex(),
            Zeroizing::new(vec![59; 32]),
            16,
        )
        .unwrap();
        let now = Timestamp::now();
        let first = EventBuilder::new(Kind::ContactList, "")
            .tag(Tag::public_key(viewer.public_key()))
            .custom_created_at(Timestamp::from_secs(now.as_secs() - 1))
            .finalize(&author)
            .unwrap();
        store(account.public().unwrap(), &first).await;
        let read = ReadView::new(
            &account.public().unwrap().db,
            &account.private,
            viewer.public_key(),
            false,
        )
        .unwrap();
        record(&account, viewer.public_key(), &first, &read).unwrap();
        drop(read);
        account
            .private
            .execute(
                "UPDATE social_notifications SET read=1,delivered=1 WHERE id=?1",
                [author.public_key().to_hex()],
            )
            .unwrap();

        let latest = EventBuilder::new(Kind::ContactList, "")
            .tag(Tag::public_key(viewer.public_key()))
            .custom_created_at(now)
            .finalize(&author)
            .unwrap();
        store(account.public().unwrap(), &latest).await;
        let read = ReadView::new(
            &account.public().unwrap().db,
            &account.private,
            viewer.public_key(),
            false,
        )
        .unwrap();
        record(&account, viewer.public_key(), &latest, &read).unwrap();

        let row: (String, i64, i64, i64) = account
            .private
            .query_row(
                "SELECT event_id,created_at,read,delivered FROM social_notifications WHERE id=?1",
                [author.public_key().to_hex()],
                |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?)),
            )
            .unwrap();
        assert_eq!(row, (latest.id.to_hex(), now.as_secs() as i64, 1, 1));
    }

    #[test]
    fn delivery_wakes_for_overdue_rows_and_waits_for_missing_references() {
        let db = Connection::open_in_memory().unwrap();
        migrate(&db).unwrap();
        db.execute(
            "INSERT INTO social_notifications
                (id,event_id,author,kind,created_at,delivery_due,delivered)
                VALUES('first','source','author',0,100,102,4)",
            [],
        )
        .unwrap();
        let before = crate::time::from_seconds(101).unwrap();
        let after = crate::time::from_seconds(103).unwrap();
        assert_eq!(
            delivery_retry(&db, before).unwrap(),
            Some(Duration::from_secs(1))
        );
        assert_eq!(delivery_retry(&db, after).unwrap(), Some(Duration::ZERO));
        db.execute(
            "INSERT INTO social_notification_pending VALUES('source',100,0,'target')",
            [],
        )
        .unwrap();
        assert_eq!(delivery_retry(&db, after).unwrap(), None);
    }

    #[tokio::test]
    async fn repost_notification_rejects_a_target_with_the_wrong_kind() {
        let directory = tempfile::tempdir().unwrap();
        let public = PublicStore::open(directory.path(), 16, None).unwrap();
        let private = Connection::open_in_memory().unwrap();
        let viewer = Keys::generate();
        let other = Keys::generate();
        let article = EventBuilder::new(Kind::LongFormTextNote, "article")
            .tag(Tag::identifier("article"))
            .finalize(&viewer)
            .unwrap();
        let repost = EventBuilder::new(Kind::Repost, "")
            .tag(Tag::from(Nip18Tag::Event {
                id: article.id,
                relay_hint: None,
            }))
            .finalize(&other)
            .unwrap();
        store(&public, &article).await;
        store(&public, &repost).await;

        let read = ReadView::new(&public.db, &private, viewer.public_key(), false).unwrap();
        assert_eq!(kind(&repost, viewer.public_key(), &read).unwrap(), None);
    }

    #[test]
    fn quote_target_survives_an_invalid_optional_relay_hint() {
        let id = EventId::from_hex(&"24".repeat(32)).unwrap();
        let tag = Tag::parse(vec!["q".into(), id.to_hex(), "not a relay URL".into()]).unwrap();

        assert_eq!(quote_reference(&tag).unwrap().target, Target::Event(id));
    }

    #[tokio::test]
    async fn content_mentions_and_unaddressed_reactions_recover_from_the_same_cache_scan() {
        let directory = tempfile::tempdir().unwrap();
        let viewer = Keys::generate();
        let author = Keys::generate();
        let account = AccountStore::open(
            directory.path(),
            &viewer.public_key().to_hex(),
            Zeroizing::new(vec![42; 32]),
            16,
        )
        .unwrap();
        let event = EventBuilder::new(
            Kind::TextNote,
            format!(
                "A content-only mention: nostr:{}",
                viewer.public_key().to_bech32().unwrap()
            ),
        )
        .finalize(&author)
        .unwrap();
        let target = EventBuilder::new(Kind::TextNote, "Local target")
            .finalize(&viewer)
            .unwrap();
        let reaction = EventBuilder::new(Kind::Reaction, "+")
            .tag(Tag::event(target.id))
            .finalize(&author)
            .unwrap();
        for event in [&event, &target, &reaction] {
            store(account.public().unwrap(), event).await;
        }
        let operation = Operation::background(&CancellationToken::new(), None);

        reconcile_cached_notifications(&account, viewer.public_key(), &operation).unwrap();

        let mut query = account
            .private
            .prepare("SELECT event_id,author FROM social_notifications ORDER BY kind")
            .unwrap();
        let rows = query
            .query_map([], |row| {
                Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))
            })
            .unwrap()
            .collect::<Result<Vec<_>, _>>()
            .unwrap();
        assert_eq!(
            rows,
            [
                (event.id.to_hex(), author.public_key().to_hex()),
                (reaction.id.to_hex(), author.public_key().to_hex()),
            ]
        );
    }
}
