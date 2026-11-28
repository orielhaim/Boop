use std::ops::ControlFlow;
use std::sync::Arc;
use std::sync::atomic::Ordering;
use std::time::Duration;

use bitcoin_hashes::sha256;
use nostr::prelude::{Coordinate, Event, EventId, Filter, Kind, Nip19, PublicKey, SingleLetterTag};
use rusqlite::Connection;
use tokio_util::sync::CancellationToken;

use crate::moderation::operation;
use crate::presentation::{
    ReadView, Target, post_kind, quote_reference, reply_references, repost_reference,
};
use crate::relay::Network;
use crate::storage::{AccountStore, private_error};
use crate::sync::{self, History, Scope};
use crate::{CoverageState, RequestPriority, SocialCancellation, SocialError, SocialSession};

const LIVE_KINDS: &[u16] = &[
    1, 3, 6, 7, 16, 20, 21, 22, 1018, 1068, 1111, 30023, 34235, 34236,
];
const RETAIN: jiff::SignedDuration = jiff::SignedDuration::from_hours(24 * 30);
const DELIVERY_AGE: jiff::SignedDuration = jiff::SignedDuration::from_mins(15);
const DELIVERY_RETRY: jiff::SignedDuration = jiff::SignedDuration::from_secs(15);
const MAX_ROWS: u32 = 2048;
const INBOX_SCOPES: [&str; 3] = [
    "notifications:p",
    "notifications:P",
    "notifications:own-posts",
];

#[derive(Clone, Copy, Debug, PartialEq, Eq, uniffi::Enum)]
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

#[derive(uniffi::Record)]
pub struct HostNotification {
    pub account: String,
    pub generation: u64,
    pub id: String,
    pub kind: NotificationKind,
}

#[derive(Clone, uniffi::Record)]
pub struct SocialNotification {
    pub id: String,
    pub kind: NotificationKind,
    pub event_id: String,
    pub author: String,
    pub created_at: u64,
    pub read: bool,
    pub delivery: NotificationDelivery,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, uniffi::Enum)]
pub enum NotificationDelivery {
    Pending,
    Delivered,
    PermissionUnavailable,
    Suppressed,
    TemporaryFailure,
}

#[derive(uniffi::Record)]
pub struct NotificationCoverage {
    pub relay_url: String,
    pub complete_through: Option<u64>,
    pub state: CoverageState,
}

#[derive(uniffi::Record)]
pub struct NotificationPage {
    pub revision: u64,
    pub notifications: Vec<SocialNotification>,
    pub next_cursor: Option<String>,
    pub coverage: Vec<NotificationCoverage>,
    pub retention_limited: bool,
}

pub(crate) fn migrate(db: &Connection) -> Result<(), SocialError> {
    db.execute_batch("CREATE TABLE social_notifications (
        id TEXT PRIMARY KEY, event_id TEXT NOT NULL, author TEXT NOT NULL,
        created_at INTEGER NOT NULL, kind INTEGER NOT NULL CHECK(kind BETWEEN 0 AND 6),
        read INTEGER NOT NULL DEFAULT 0, delivered INTEGER NOT NULL DEFAULT 0
    ) WITHOUT ROWID;
    CREATE INDEX social_notifications_order ON social_notifications(created_at DESC, id DESC);
    CREATE INDEX social_notifications_delivery ON social_notifications(created_at, id) WHERE read=0 AND delivered=0;
    CREATE TABLE social_notification_relays (url TEXT PRIMARY KEY) WITHOUT ROWID;")
        .map_err(private_error)
}

pub(crate) fn migrate_delivery(db: &Connection) -> Result<(), SocialError> {
    db.execute_batch(
        "ALTER TABLE social_notifications ADD COLUMN delivery_due INTEGER NOT NULL DEFAULT 0;
         DROP INDEX social_notifications_delivery;
         CREATE INDEX social_notifications_delivery ON social_notifications(delivery_due,created_at,id)
            WHERE read=0 AND delivered IN (0,4);",
    ).map_err(private_error)
}

fn kind(
    event: &Event,
    viewer: PublicKey,
    read: &ReadView<'_>,
) -> Result<Option<NotificationKind>, SocialError> {
    if event.pubkey == viewer || !LIVE_KINDS.contains(&event.kind.as_u16()) || event.is_expired() {
        return Ok(None);
    }
    let verifies_target = |target: &Target| -> Result<bool, SocialError> {
        let target = read.resolve(target)?;
        match target {
            Some(target) => Ok(target.pubkey == viewer
                && post_kind(target.kind)
                && (event.kind != Kind::PollResponse
                    || (target.kind == Kind::Poll
                        && event
                            .tags
                            .iter()
                            .any(|tag| tag.kind() == "response" && tag.content().is_some())))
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
        return Ok(verifies_target(&reference.target)?.then_some(NotificationKind::Repost));
    }
    if matches!(event.kind.as_u16(), 7 | 1018) {
        let tag = event.tags.event_ids().last();
        return Ok(match tag {
            Some(id) if verifies_target(&Target::Event(id))? => {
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
        if verifies_target(&reference.target)? {
            return Ok(Some(NotificationKind::Reply));
        }
    }
    for reference in event.tags.iter().filter_map(quote_reference).take(8) {
        if verifies_target(&reference.target)? {
            return Ok(Some(NotificationKind::Quote));
        }
    }
    let explicit_mention = crate::content::content_links(&event.content)
        .filter_map(crate::content::reference)
        .any(|reference| match reference {
            Nip19::Pubkey(key) => key == viewer,
            Nip19::Profile(profile) => profile.public_key == viewer,
            _ => false,
        });
    Ok((explicit_mention
        || (addressed
            && reply.root.is_none()
            && reply.parent.is_none()
            && !event.tags.iter().any(|tag| tag.kind() == "q")))
    .then_some(NotificationKind::Mention))
}

fn record(
    store: &AccountStore,
    viewer: PublicKey,
    event: &Event,
    read: &ReadView<'_>,
) -> Result<bool, SocialError> {
    if event.created_at.as_secs()
        < crate::time::shift(crate::time::now(), -RETAIN).as_second() as u64
    {
        return Ok(false);
    }
    let Some(kind) = kind(event, viewer, read)? else {
        return Ok(false);
    };
    let id = if kind == NotificationKind::Follow {
        event.pubkey.to_hex()
    } else {
        event.id.to_hex()
    };
    let index = NOTIFICATION_KINDS
        .iter()
        .position(|item| *item == kind)
        .expect("known notification kind") as u16;
    let changed = store.private.execute(
        "INSERT INTO social_notifications(id,event_id,author,created_at,kind) VALUES(?1,?2,?3,?4,?5)
         ON CONFLICT(id) DO UPDATE SET event_id=excluded.event_id
             WHERE excluded.kind=5 AND excluded.event_id != social_notifications.event_id",
        (id, event.id.to_hex(), event.pubkey.to_hex(), event.created_at.as_secs() as i64, index),
    ).map_err(|_| SocialError::PrivateStorage)?;
    Ok(changed != 0)
}

fn prune(store: &AccountStore) -> Result<(), SocialError> {
    let cutoff = crate::time::shift(crate::time::now(), -RETAIN).as_second();
    store
        .private
        .execute(
            "DELETE FROM social_notifications WHERE created_at < ?1 OR id IN
        (SELECT id FROM social_notifications ORDER BY created_at DESC,id DESC LIMIT -1 OFFSET ?2)",
            (cutoff, MAX_ROWS),
        )
        .map_err(|_| SocialError::PrivateStorage)?;
    Ok(())
}

pub(crate) fn committed(
    store: &AccountStore,
    viewer: PublicKey,
    event: &Event,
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
        changed |= record_matching(store, viewer, &filters)?;
    } else if event.pubkey != viewer && LIVE_KINDS.contains(&event.kind.as_u16()) {
        let read = ReadView::new(&store.public()?.db, &store.private, viewer, false)?;
        changed = record(store, viewer, event, &read)?;
        if changed {
            prune(store)?;
        }
    }
    if changed || event.kind == Kind::EventDeletion {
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
) -> Result<bool, SocialError> {
    let read = ReadView::new(&store.public()?.db, &store.private, viewer, false)?;
    let filters = filters
        .iter()
        .map(crate::presentation::native_filter)
        .collect::<Result<Vec<_>, _>>()?;
    let writes = store
        .private
        .unchecked_transaction()
        .map_err(private_error)?;
    let changed = read
        .db
        .try_fold(&read.transaction, &filters, Ok(false), |state, note| {
            match crate::presentation::event_from_note(&note)
                .and_then(|event| record(store, viewer, &event, &read))
            {
                Ok(updated) => ControlFlow::Continue(Ok(updated || state.unwrap_or(false))),
                Err(error) => ControlFlow::Break(Err(error)),
            }
        })
        .map_err(crate::storage::public_error)??;
    prune(store)?;
    writes.commit().map_err(private_error)?;
    Ok(changed)
}

fn scan(store: &AccountStore, viewer: PublicKey) -> Result<(), SocialError> {
    let changed = record_matching(store, viewer, &incoming(viewer))?;
    if changed {
        store.notify_notifications();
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
) -> Result<bool, SocialError> {
    let read = ReadView::new(&store.public()?.db, &store.private, viewer, false)?;
    let id = EventId::from_hex(&item.event_id).map_err(|_| SocialError::PrivateStorage)?;
    let Some(event) = read.event(id)? else {
        return Ok(false);
    };
    Ok(store
        .moderation
        .decision(&event, store.graph.distances())
        .visible()
        && read.withdrawals(&[&event])?.is_empty()
        && kind(&event, viewer, &read)? == Some(item.kind))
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
    let setup = operation(&stop, Some(session.options.deadline()));
    let worker_session = session.clone();
    let Ok(Ok((mut changes, mut notifications))) = tokio::task::spawn_blocking(move || {
        worker_session.with_store(&setup, |store| {
            scan(store, viewer)?;
            Ok((
                store.changes.subscribe(),
                store.notification_revision.subscribe(),
            ))
        })
    })
    .await
    else {
        return;
    };
    let mut scope = None;
    let mut live = None;
    let mut mute_revision = None;
    loop {
        let op = operation(&stop, Some(session.options.deadline()));
        let revision = session.with_store(&op, |store| {
            Ok((store.cache_epoch, store.public()?.graph_revision()))
        });
        if let Ok(revision) = revision
            && mute_revision != Some(revision)
            && crate::moderation::refresh_mutes(&session, &op)
                .await
                .is_ok()
        {
            mute_revision = Some(revision);
        }
        let next =
            session.with_store(&op, |store| {
                let mut query = store.private.prepare_cached(
                "SELECT n.url FROM social_notification_relays n JOIN relay_config r USING(url)
                 WHERE r.read=1 ORDER BY n.url",
            ).map_err(|_| SocialError::PrivateStorage)?;
                let routes = query
                    .query_map([], |row| row.get(0))
                    .map_err(|_| SocialError::PrivateStorage)?
                    .collect::<Result<Vec<String>, _>>()
                    .map_err(|_| SocialError::PrivateStorage)?;
                Ok((store.cache_epoch, routes))
            });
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
                    ),
                    &session.runtime,
                );
            }
            scope = Some(next);
        }
        let retry = match deliver_one(&session, &signer, &op).await {
            Ok(true) => {
                tokio::task::yield_now().await;
                continue;
            }
            Ok(false) => session
                .with_store(&op, |store| delivery_retry(&store.private))
                .ok()
                .flatten(),
            Err(SocialError::Retired | SocialError::Cancelled) => break,
            Err(_) => Some(Duration::from_secs(15)),
        };
        tokio::select! {
            () = stop.cancelled() => break,
            updated = changes.changed() => {
                if updated.is_err() { break; }
            }
            updated = notifications.changed() => {
                if updated.is_err() { break; }
            }
            () = async {
                if let Some(delay) = retry { tokio::time::sleep(delay).await; }
                else { std::future::pending().await }
            } => {}
        }
    }
    drop(live);
}

fn delivery_retry(db: &Connection) -> Result<Option<Duration>, SocialError> {
    let now = crate::time::now();
    let cutoff = crate::time::shift(now, -DELIVERY_AGE).as_second();
    let next: Option<i64> = db
        .query_row(
            "SELECT min(delivery_due) FROM social_notifications
         WHERE read=0 AND delivered=4 AND created_at>=?1 AND delivery_due>?2",
            (cutoff, now.as_second()),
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
    let (pending, progress) =
        session.with_store(op, |store| {
            if !store.moderation.ready() {
                return Ok((None, false));
            }
            crate::moderation::refresh_distance(store, signer.account, op)?;
            let now = crate::time::now();
            let cutoff = crate::time::shift(now, -DELIVERY_AGE).as_second();
            let mut query = store.private.prepare_cached(
            "SELECT id,kind,event_id,author,created_at,read,delivered FROM social_notifications
             WHERE read=0 AND delivered IN (0,4) AND created_at>=?1 AND delivery_due<=?2
             ORDER BY created_at ASC,id ASC LIMIT 64",
        ).map_err(|_| SocialError::PrivateStorage)?;
            let candidates = query
                .query_map((cutoff, now.as_second()), row)
                .map_err(private_error)?
                .collect::<Result<Vec<_>, _>>()
                .map_err(|_| SocialError::PrivateStorage)?;
            let mut progress = false;
            for item in candidates {
                if available(store, &item, signer.account)? {
                    return Ok((
                        Some((
                            item,
                            store.moderation_revision.clone(),
                            store.moderation_revision.load(Ordering::Acquire),
                            store.changes.subscribe(),
                        )),
                        progress,
                    ));
                }
                store
                    .private
                    .execute(
                        "UPDATE social_notifications SET delivered=3 WHERE id=?1",
                        [&item.id],
                    )
                    .map_err(private_error)?;
                progress = true;
            }
            if progress {
                store.notify_notifications();
            }
            Ok((None, progress))
        })?;
    let Some((item, moderation, revision, mut changes)) = pending else {
        return Ok(progress);
    };
    op.wait(signer.authorize()).await?;
    if !session.with_store(op, |store| available(store, &item, signer.account))? {
        return Ok(false);
    }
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
        _ = changes.wait_for(|_| moderation.load(Ordering::Acquire) != revision) => return Ok(false),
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
    session.with_store(op, |store| {
        store
            .private
            .execute(
                "UPDATE social_notifications SET delivered=?2,delivery_due=?3 WHERE id=?1 AND delivered IN (0,4)",
                (item.id, status, due),
            )
            .map_err(private_error)?;
        store.notify_notifications();
        Ok(())
    })?;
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
            let op = operation(&stop, Some(session.options.deadline()));
            let result = async {
                let _slot = network.slot(RequestPriority::Normal, &op).await?;
                let peer = network.peer(&url, &op).await?;
                peer.connect(&op).await?;
                let mut scope = Scope::new(filter, History { since, until }).named(name);
                scope.relay_specific = true;
                sync::history(&session, &peer, &url, &scope, &op).await
            }
            .await;
            let through = result.ok().and_then(|coverage| {
                coverage
                    .last()
                    .filter(|report| report.state == CoverageState::Complete)
                    .and_then(|report| report.complete_through)
            });
            complete &= through.is_some_and(|time| time >= until.as_second() as u64);
            let _ = session.with_store(&op, |store| {
                store.notify_notifications();
                Ok(())
            });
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
                session.with_store(&op, |store| {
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
                    Ok(())
                })
            },
        )
        .await
    }

    pub async fn notifications(
        self: Arc<Self>,
        limit: u32,
        cursor: Option<String>,
    ) -> Result<NotificationPage, SocialError> {
        if !(1..=100).contains(&limit) {
            return Err(SocialError::InvalidConfiguration);
        }
        self.run(SocialCancellation::new(), move |session, op, _| async move {
            session.ensure_blocks(&op).await?;
            let viewer = session.account_signer()?.account;
            session.with_store(&op, |store| {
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
                for item in query.query_map((time, id, cutoff), row).map_err(|_| SocialError::PrivateStorage)? {
                    let item = item.map_err(|_| SocialError::PrivateStorage)?;
                    next_cursor = Some(format!("{}:{}", item.created_at, item.id));
                    scanned += 1;
                    if available(store, &item, viewer)? {
                        result.push(item);
                        if result.len() == limit as usize { break; }
                    }
                }
                let retained: u32 = store.private.query_row("SELECT count(*) FROM social_notifications", [], |row| row.get(0)).map_err(private_error)?;
                Ok(NotificationPage { revision: *store.notification_revision.borrow(), notifications: result,
                    next_cursor: next_cursor.filter(|_| scanned == 256 || scanned != 0 && scanned >= limit as usize),
                    coverage: coverage(&store.private)?,
                    retention_limited: retained >= MAX_ROWS,
                })
            })
        }).await
    }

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
            })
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
                session.with_store(&op, |store| {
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
            let mut changes =
                session.with_store(&op, |store| Ok(store.notification_revision.subscribe()))?;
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
