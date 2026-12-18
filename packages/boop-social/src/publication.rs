use std::collections::{BTreeMap, HashMap};
use std::sync::Arc;
use std::time::Duration;

use nostr::event::AsyncSignEvent;
use nostr::prelude::{Kind, Tag, Timestamp};
use tokio_util::sync::CancellationToken;

use crate::config::MAX_NOTE_BYTES;
use crate::host::AccountSigner;
use crate::relay::{self, Network, RequestPriority, SendOutcome};
use crate::runtime::Operation;
use crate::{SocialCancellation, SocialSession, identity, protocol, routing};

use bitcoin_hashes::sha256;
use jiff::SignedDuration;
use nostr::prelude::{Coordinate, Event, EventId, PublicKey, UnsignedEvent};
use rusqlite::{Connection, OptionalExtension, TransactionBehavior};

use crate::SocialError;
use crate::config::MAX_EVENT_BYTES;
use crate::storage::private_error;
use crate::time;

pub(crate) const MAX_RELAYS: usize = 16;
const MAX_TOKEN_BYTES: usize = 128;
const MAX_PENDING_PUBLICATIONS: u32 = 256;
const MAX_RECEIPTS: u32 = 4096;
const SIGNED_RETENTION: SignedDuration = SignedDuration::from_hours(24 * 30);
const INITIAL_RETRY: SignedDuration = SignedDuration::from_secs(5);

#[derive(Debug, Clone, Copy, PartialEq, Eq, uniffi::Enum, serde::Serialize)]
#[serde(rename_all = "snake_case")]
pub enum PublicationState {
    Queued,
    Signing,
    Signed,
    Publishing,
    Acknowledged,
    PartiallyReplicated,
    Replicated,
    RetryPending,
    Rejected,
    PossiblyPublished,
    Cancelled,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, uniffi::Enum, serde::Serialize)]
#[serde(rename_all = "snake_case")]
pub enum RelayPublicationState {
    Pending,
    Publishing,
    Acknowledged,
    RetryPending,
    Rejected,
    PossiblyPublished,
    Cancelled,
    Skipped,
}

#[derive(Debug, Clone, PartialEq, Eq, uniffi::Record, serde::Serialize)]
pub struct RelayPublication {
    pub url: String,
    pub sender_copy: bool,
    pub state: RelayPublicationState,
    pub attempts: u32,
    pub next_attempt_at: Option<u64>,
    pub uncertain: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, uniffi::Record, serde::Serialize)]
pub struct Publication {
    pub token: String,
    pub created_at: i64,
    pub event_id: Option<String>,
    pub private_post_id: Option<String>,
    pub state: PublicationState,
    pub cancelled: bool,
    pub local_cache_pending: bool,
    pub relays: Vec<RelayPublication>,
}

pub(crate) struct Attempt {
    pub(crate) token: String,
    pub(crate) relay_url: String,
    pub(crate) event: Event,
    number: u32,
    copy: u8,
    private_peer: Option<PublicKey>,
}

pub(crate) struct LocalIngestion {
    token: String,
    pub(crate) event: Event,
    pub(crate) relay_url: String,
    attempts: u32,
}

pub(crate) enum AttemptOutcome {
    Accepted,
    Rejected,
    Retry,
    Unknown,
}

pub(crate) fn migrate(db: &Connection) -> Result<(), SocialError> {
    db.execute_batch(
        "CREATE TABLE publications (
            token TEXT PRIMARY KEY,
            request TEXT NOT NULL,
            unsigned_event TEXT NOT NULL,
            coordinate TEXT,
            created_at INTEGER NOT NULL,
            event_id TEXT,
            private_post_id TEXT,
            reply_parent TEXT,
            signing INTEGER NOT NULL DEFAULT 0,
            signing_attempts INTEGER NOT NULL DEFAULT 0,
            signing_due_at INTEGER NOT NULL DEFAULT 0,
            signing_rejected INTEGER NOT NULL DEFAULT 0,
            cancelled INTEGER NOT NULL DEFAULT 0
        ) WITHOUT ROWID;
        CREATE INDEX publication_reply ON publications(reply_parent,created_at DESC) WHERE reply_parent IS NOT NULL;
        CREATE INDEX publication_event ON publications(event_id) WHERE event_id IS NOT NULL;
        CREATE INDEX publication_coordinates ON publications(coordinate, created_at)
            WHERE coordinate IS NOT NULL;
        CREATE TABLE publication_relay_backoff (
            url TEXT PRIMARY KEY,
            retry_at INTEGER NOT NULL
        ) WITHOUT ROWID;
",
    )
    .map_err(private_error)?;
    migrate_destinations(db)
}

fn migrate_destinations(db: &Connection) -> Result<(), SocialError> {
    db.execute_batch("
        CREATE TABLE publication_relays (
            token TEXT NOT NULL REFERENCES publications(token),
            url TEXT NOT NULL,
            copy INTEGER NOT NULL DEFAULT 0 CHECK(copy IN (0,1,2)),
            state TEXT NOT NULL DEFAULT 'pending',
            attempts INTEGER NOT NULL DEFAULT 0,
            due_at INTEGER,
            uncertain INTEGER NOT NULL DEFAULT 0,
            local_pending INTEGER NOT NULL DEFAULT 0 CHECK (local_pending IN (0, 1)),
            local_due_at INTEGER,
            local_attempts INTEGER NOT NULL DEFAULT 0,
            PRIMARY KEY(token, url, copy)
        ) WITHOUT ROWID;
        CREATE INDEX publication_due ON publication_relays(due_at, token, url)
            WHERE due_at IS NOT NULL;
        CREATE INDEX publication_local_due ON publication_relays(local_due_at) WHERE local_pending=1;
        CREATE INDEX publication_inflight ON publication_relays(url)
            WHERE state='publishing';
        CREATE TABLE publication_envelopes (
            token TEXT NOT NULL REFERENCES publications(token) ON DELETE CASCADE,
            copy INTEGER NOT NULL CHECK(copy IN (1,2)),
            recipient TEXT NOT NULL,
            event TEXT NOT NULL,
            PRIMARY KEY(token,copy)
        ) WITHOUT ROWID;"
    ).map_err(private_error)
}

pub(crate) fn migrate_copies(db: &Connection) -> Result<(), SocialError> {
    db.execute_batch(
        "ALTER TABLE publications ADD COLUMN private_post_id TEXT;
        ALTER TABLE publications ADD COLUMN reply_parent TEXT;
        CREATE INDEX publication_reply ON publications(reply_parent,created_at DESC) WHERE reply_parent IS NOT NULL;
        DROP INDEX publication_due;
        DROP INDEX publication_local_due;
        DROP INDEX publication_inflight;
        ALTER TABLE publication_relays RENAME TO previous_destinations;",
    )
    .map_err(private_error)?;
    migrate_destinations(db)?;
    db.execute_batch("INSERT INTO publication_relays(token,url,state,attempts,due_at,uncertain,local_pending,local_due_at,local_attempts)
        SELECT token,url,state,attempts,due_at,uncertain,local_pending,local_due_at,local_attempts FROM previous_destinations;
        DROP TABLE previous_destinations;").map_err(private_error)
}

pub(crate) fn fingerprint(request: &str) -> String {
    sha256::Hash::hash(request.as_bytes()).to_string()
}

pub(crate) fn maintain(db: &Connection) -> Result<(), SocialError> {
    let cutoff = time::shift(time::now(), -SIGNED_RETENTION).as_second();
    db.execute(
        "DELETE FROM signed_events AS s WHERE NOT EXISTS (
            SELECT 1 FROM publications p WHERE p.event_id=s.id AND (
                EXISTS (SELECT 1 FROM publication_relays r WHERE r.token=p.token AND
                    (r.due_at IS NOT NULL OR r.state='publishing' OR r.local_pending=1))
                OR (p.created_at>=?1 AND (p.cancelled=0 OR EXISTS (
                    SELECT 1 FROM publication_relays r WHERE r.token=p.token
                    AND (r.uncertain=1 OR r.state='acknowledged')
                )))
            )
         )",
        [cutoff],
    )
    .map_err(private_error)?;
    db.execute(
        "DELETE FROM publication_relay_backoff WHERE retry_at<=?1",
        [time::now().as_second()],
    )
    .map_err(private_error)?;
    Ok(())
}

pub(crate) fn retry_wait(db: &Connection) -> Result<Option<Duration>, SocialError> {
    let next: Option<jiff::Timestamp> = db
        .query_row(
            "SELECT min(due) FROM (
            SELECT min(signing_due_at) AS due FROM publications
            WHERE signing=0 AND event_id IS NULL AND cancelled=0 AND signing_rejected=0
            UNION ALL
            SELECT min(max(r.due_at,coalesce(b.retry_at,0))) FROM publication_relays r
            JOIN publications p USING(token)
            LEFT JOIN publication_relay_backoff b ON b.url=r.url
            WHERE p.event_id IS NOT NULL AND p.cancelled=0 AND r.due_at IS NOT NULL
            AND NOT EXISTS (SELECT 1 FROM publication_relays held
                WHERE held.url=r.url AND held.state='publishing')
            UNION ALL
            SELECT min(r.local_due_at) FROM publication_relays r
            WHERE r.local_pending=1 AND r.local_due_at>=0
         )",
            [],
            |row| row.get(0),
        )
        .map_err(private_error)?;
    Ok(next.map(|due| Duration::try_from(due - time::now()).unwrap_or_default()))
}

pub(crate) fn release_receipts(db: &mut Connection, tokens: &[String]) -> Result<(), SocialError> {
    let tx = db.transaction().map_err(private_error)?;
    for token in tokens {
        validate_token(token)?;
        let publication = status(&tx, token)?;
        if publication.as_ref().is_some_and(|entry| {
            !matches!(
                entry.state,
                PublicationState::Acknowledged
                    | PublicationState::Replicated
                    | PublicationState::Rejected
                    | PublicationState::Cancelled
                    | PublicationState::PartiallyReplicated
            ) || entry.relays.iter().any(|relay| {
                relay.uncertain
                    || relay.next_attempt_at.is_some()
                    || relay.state == RelayPublicationState::Publishing
            })
        }) {
            return Err(SocialError::Busy);
        }
        let unresolved: bool = tx
            .query_row(
                "SELECT EXISTS(SELECT 1 FROM identity_mutation_receipts WHERE token=?1 AND status=0)",
                [token],
                |row| row.get(0),
            )
            .map_err(private_error)?;
        if unresolved {
            return Err(SocialError::IdentityMutationUncertain);
        }
        let local_pending: bool = tx
            .query_row(
                "SELECT EXISTS(SELECT 1 FROM publication_relays WHERE token=?1 AND local_pending=1)",
                [token],
                |row| row.get(0),
            )
            .map_err(private_error)?;
        if local_pending {
            return Err(SocialError::Busy);
        }
        tx.execute(
            "DELETE FROM identity_mutation_receipts WHERE token=?1 AND status IN (1,2)",
            [token],
        )
        .map_err(private_error)?;
        tx.execute("DELETE FROM publication_relays WHERE token=?1", [token])
            .map_err(private_error)?;
        tx.execute("DELETE FROM publication_envelopes WHERE token=?1", [token])
            .map_err(private_error)?;
        tx.execute("DELETE FROM publications WHERE token=?1", [token])
            .map_err(private_error)?;
    }
    maintain(&tx)?;
    tx.commit().map_err(private_error)
}

pub(crate) fn recover(db: &mut Connection) -> Result<(), SocialError> {
    let tx = db.transaction().map_err(private_error)?;
    tx.execute("UPDATE publications SET signing=0 WHERE signing=1", [])
        .map_err(private_error)?;
    tx.execute(
        "UPDATE publication_relays SET local_due_at=?1
         WHERE local_pending=1 AND local_due_at=-1",
        [time::now().as_second()],
    )
    .map_err(private_error)?;
    let rows = {
        let mut query = tx
            .prepare_cached(
                "SELECT r.token, r.url, r.attempts, p.event_id, p.cancelled, r.copy
                 FROM publication_relays r JOIN publications p USING(token)
                 WHERE r.state='publishing'",
            )
            .map_err(private_error)?;
        query
            .query_map([], |row| {
                Ok((
                    row.get::<_, String>(0)?,
                    row.get::<_, String>(1)?,
                    row.get::<_, u32>(2)?,
                    row.get::<_, String>(3)?,
                    row.get::<_, bool>(4)?,
                    row.get::<_, u8>(5)?,
                ))
            })
            .map_err(private_error)?
            .collect::<Result<Vec<_>, _>>()
            .map_err(private_error)?
    };
    let now = time::now();
    for (token, url, number, id, cancelled, copy) in rows {
        let id = EventId::from_hex(&id).map_err(|_| SocialError::PrivateStorage)?;
        let due_at = (!cancelled).then(|| time::shift(now, retry_delay(id, number)).as_second());
        tx.execute(
            "UPDATE publication_relays SET state='unknown', uncertain=1, due_at=?3
             WHERE token=?1 AND url=?2 AND copy=?4",
            (token, &url, due_at, copy),
        )
        .map_err(private_error)?;
        if let Some(retry_at) = due_at {
            set_relay_backoff(&tx, &url, retry_at)?;
        }
    }
    tx.commit().map_err(private_error)
}

pub(crate) fn states_for_events(
    db: &Connection,
    ids: &[EventId],
) -> Result<HashMap<EventId, PublicationState>, SocialError> {
    delivery_states(db, ids, false)
}

pub(crate) fn private_reply_states(
    db: &Connection,
    ids: &[EventId],
) -> Result<HashMap<EventId, PublicationState>, SocialError> {
    delivery_states(db, ids, true)
}

fn delivery_states(
    db: &Connection,
    ids: &[EventId],
    private: bool,
) -> Result<HashMap<EventId, PublicationState>, SocialError> {
    if ids.is_empty() {
        return Ok(HashMap::new());
    }
    let ids = serde_json::json!(ids.iter().map(EventId::to_hex).collect::<Vec<_>>()).to_string();
    let mut statement = db
        .prepare_cached(
            "SELECT p.event_id, p.cancelled, r.url, r.state, r.uncertain
         FROM json_each(?1) wanted
         JOIN publications p ON p.event_id=wanted.value AND (p.private_post_id IS NOT NULL)=?2
         LEFT JOIN publication_relays r ON r.token=p.token AND r.copy=?2
         ORDER BY p.event_id, p.created_at DESC, p.token, r.url",
        )
        .map_err(private_error)?;
    let rows = statement
        .query_map((ids, private), |row| {
            Ok((
                row.get::<_, String>(0)?,
                row.get::<_, bool>(1)?,
                row.get::<_, Option<String>>(2)?,
                row.get::<_, Option<String>>(3)?,
                row.get::<_, Option<bool>>(4)?,
            ))
        })
        .map_err(private_error)?;
    let mut events =
        HashMap::<EventId, (bool, BTreeMap<String, (RelayPublicationState, bool)>)>::new();
    for row in rows {
        let (id, cancelled, url, state, uncertain) = row.map_err(private_error)?;
        let id = EventId::from_hex(&id).map_err(|_| SocialError::PrivateStorage)?;
        let (all_cancelled, receipts) = events.entry(id).or_insert_with(|| (true, BTreeMap::new()));
        *all_cancelled &= cancelled;
        if let (Some(url), Some(state)) = (url, state) {
            let state = decode_relay_state(&state)?;
            let receipt = (
                state,
                uncertain.unwrap_or(false)
                    || (cancelled && state == RelayPublicationState::Publishing),
            );
            receipts
                .entry(url)
                .and_modify(|current| {
                    if receipt_rank(receipt) > receipt_rank(*current) {
                        *current = receipt;
                    }
                })
                .or_insert(receipt);
        }
    }
    let mut result = HashMap::new();
    for (id, (cancelled, receipts)) in events {
        let receipts = receipts.into_values().collect::<Vec<_>>();
        result.insert(id, publication_state(&receipts, true, false, cancelled, 0));
    }
    Ok(result)
}

fn receipt_rank((state, uncertain): (RelayPublicationState, bool)) -> u8 {
    use RelayPublicationState as R;
    match (state, uncertain) {
        (R::Acknowledged, _) => 6,
        (_, true) => 5,
        (R::PossiblyPublished, false) => 5,
        (R::Publishing, _) => 4,
        (R::RetryPending, _) => 3,
        (R::Pending, _) => 2,
        (R::Rejected, _) => 1,
        (R::Cancelled | R::Skipped, _) => 0,
    }
}

pub(crate) fn status_for_request(
    db: &Connection,
    token: &str,
    request: &str,
) -> Result<Option<Publication>, SocialError> {
    validate_token(token)?;
    let old_request: Option<String> = db
        .query_row(
            "SELECT request FROM publications WHERE token=?1",
            [token],
            |row| row.get(0),
        )
        .optional()
        .map_err(private_error)?;
    match old_request {
        Some(old) if old == fingerprint(request) => status(db, token),
        Some(_) => Err(SocialError::PublicationConflict),
        None => Ok(None),
    }
}

pub(crate) fn signed_for_token(db: &Connection, token: &str) -> Result<Option<Event>, SocialError> {
    validate_token(token)?;
    let raw: Option<String> = db
        .query_row(
            "SELECT s.event FROM publications p JOIN signed_events s ON s.id=p.event_id
             WHERE p.token=?1",
            [token],
            |row| row.get(0),
        )
        .optional()
        .map_err(private_error)?;
    raw.map(|raw| protocol::admit(&raw)).transpose()
}

pub(crate) fn check_identity_publication(
    db: &Connection,
    coordinate: &str,
    created_at: Option<i64>,
) -> Result<(), SocialError> {
    let conflict = db
        .query_row(
            "SELECT EXISTS (SELECT 1 FROM publications p WHERE coordinate=?1 AND
        (created_at>=?2 OR (cancelled=0 AND signing_rejected=0 AND (p.event_id IS NULL OR EXISTS (
            SELECT 1 FROM publication_relays r WHERE r.token=p.token AND
            (r.due_at IS NOT NULL OR r.state='publishing'))))))",
            (coordinate, created_at),
            |row| row.get::<_, bool>(0),
        )
        .map_err(private_error)?;
    if conflict {
        Err(SocialError::IdentityConflict)
    } else {
        Ok(())
    }
}

fn check_capacity(
    tx: &Connection,
    request: &str,
    relay_urls: &[String],
) -> Result<(), SocialError> {
    if request.len() > MAX_EVENT_BYTES * 2 || !(1..=MAX_RELAYS).contains(&relay_urls.len()) {
        return Err(SocialError::InvalidConfiguration);
    }
    let receipts: u32 = tx
        .query_row("SELECT count(*) FROM publications", [], |row| row.get(0))
        .map_err(private_error)?;
    if receipts >= MAX_RECEIPTS {
        return Err(SocialError::PrivateStorageFull);
    }
    maintain(tx)?;
    let pending: u32 = tx
        .query_row(
            "SELECT count(*) FROM publications p WHERE p.cancelled=0 AND p.signing_rejected=0 AND
            (p.event_id IS NULL OR EXISTS (SELECT 1 FROM publication_relays r
                WHERE r.token=p.token AND (r.due_at IS NOT NULL OR r.state='publishing')))",
            [],
            |row| row.get(0),
        )
        .map_err(private_error)?;
    if pending >= MAX_PENDING_PUBLICATIONS {
        return Err(SocialError::Busy);
    }
    Ok(())
}

pub(crate) fn enqueue_private(
    db: &mut Connection,
    token: &str,
    request: &str,
    reply: &crate::private_replies::Prepared,
    copies: &crate::private_events::Copies,
    relays: &[String],
) -> Result<Publication, SocialError> {
    let tx = db
        .transaction_with_behavior(TransactionBehavior::Immediate)
        .map_err(private_error)?;
    if let Some(existing) = status_for_request(&tx, token, request)? {
        return Ok(existing);
    }
    check_capacity(&tx, request, relays)?;
    // One logical receipt and one atomic commit, but independent retry state
    // for each (destination, copy). No plaintext is placed on the signing queue.
    tx.execute(
        "INSERT INTO publications(token,request,unsigned_event,created_at,event_id,private_post_id) VALUES(?1,?2,'',?3,?4,?5)",
        (token,fingerprint(request),reply.created_at(),reply.rumor_id()?,reply.post_id())
    ).map_err(private_error)?;
    reply.persist(&tx)?;
    let due = time::now().as_second();
    for (copy, owner, event) in [
        (1, reply.peer(), &copies.recipient),
        (2, reply.sender(), &copies.sender),
    ] {
        crate::private_events::verify_wrap(event, owner)?;
        tx.execute(
            "INSERT INTO publication_envelopes(token,copy,recipient,event) VALUES(?1,?2,?3,?4)",
            (token, copy, owner.to_hex(), event.as_json()),
        )
        .map_err(private_error)?;
        for url in relays {
            tx.execute(
                "INSERT INTO publication_relays(token,url,copy,due_at) VALUES(?1,?2,?3,?4)",
                (token, url, copy, due),
            )
            .map_err(private_error)?;
        }
    }
    let publication = required_status(&tx, token)?;
    tx.commit().map_err(private_error)?;
    Ok(publication)
}

fn public_parent(event: &UnsignedEvent) -> Option<String> {
    match event.kind {
        Kind::TextNote => match crate::presentation::nip10_references(&event.tags)
            .parent?
            .target
        {
            crate::presentation::Target::Event(id) => Some(id.to_hex()),
            _ => None,
        },
        Kind::Comment => event
            .tags
            .iter()
            .find(|tag| matches!(tag.kind(), "e" | "a"))
            .and_then(|tag| tag.as_slice().get(1))
            .cloned(),
        _ => None,
    }
}

/// A projected, unconfirmed local post. It is never imported as an event,
/// included in public engagement, or exposed as an interaction target.
#[derive(Clone, Debug, PartialEq, Eq, uniffi::Record, serde::Serialize)]
pub struct OutgoingReply {
    pub id: String,
    pub post_id: String,
    pub created_at: u64,
    pub text: String,
    pub failed: bool,
}

pub(crate) fn outgoing_replies(
    db: &Connection,
    posts: &[crate::PostView],
    ancestors: &[String],
) -> Result<Vec<OutgoingReply>, SocialError> {
    let mut parents = HashMap::new();
    for post in posts {
        if post.visibility.visible() && !ancestors.contains(&post.id) {
            parents.insert(post.id.as_str(), post.id.as_str());
            if let Some(coordinate) = &post.coordinate {
                parents.insert(coordinate, post.id.as_str());
            }
        }
    }
    if parents.is_empty() {
        return Ok(vec![]);
    }
    // Read the existing outbox bytes. Its key and content stay the same from
    // enqueue through signing, retries and local ingestion, even after restart.
    let mut statement=db.prepare_cached(
        "SELECT p.reply_parent,coalesce(s.event,p.unsigned_event),p.event_id IS NOT NULL,
                NOT EXISTS(SELECT 1 FROM publication_relays r WHERE r.token=p.token AND r.state!='rejected' AND r.state!='skipped')
         FROM publications p LEFT JOIN signed_events s ON s.id=p.event_id
         WHERE p.reply_parent IN (SELECT value FROM json_each(?1))
           AND p.cancelled=0 AND p.signing_rejected=0 AND (s.event IS NOT NULL OR p.unsigned_event!='')
           AND NOT EXISTS(SELECT 1 FROM publication_relays r WHERE r.token=p.token AND r.state='acknowledged' AND r.local_pending=0)
         ORDER BY p.created_at DESC, p.token LIMIT 120"
    ).map_err(private_error)?;
    let mut rows = statement
        .query([serde_json::json!(parents.keys().collect::<Vec<_>>()).to_string()])
        .map_err(private_error)?;
    let mut replies = Vec::new();
    let mut shown: std::collections::HashSet<_> =
        posts.iter().map(|post| post.id.clone()).collect();
    while let Some(row) = rows.next().map_err(private_error)? {
        let parent = row.get::<_, String>(0).map_err(private_error)?;
        let Some(post_id) = parents.get(parent.as_str()) else {
            continue;
        };
        let raw = row.get::<_, String>(1).map_err(private_error)?;
        let (id, created_at, text) = if row.get::<_, bool>(2).map_err(private_error)? {
            let event = Event::from_json(raw).map_err(|_| SocialError::PrivateStorage)?;
            (event.id, event.created_at, event.content)
        } else {
            let event = UnsignedEvent::from_json(raw).map_err(|_| SocialError::PrivateStorage)?;
            (event.compute_id(), event.created_at, event.content)
        };
        let id = id.to_hex();
        if shown.insert(id.clone()) {
            replies.push(OutgoingReply {
                id,
                post_id: (*post_id).to_owned(),
                created_at: created_at.as_secs(),
                text: crate::content::sanitize_text(&text).into_owned(),
                failed: row.get(3).map_err(private_error)?,
            });
        }
    }
    Ok(replies)
}

pub(crate) fn enqueue(
    db: &mut Connection,
    token: &str,
    request: &str,
    unsigned: &UnsignedEvent,
    relay_urls: &[String],
) -> Result<Publication, SocialError> {
    let tx = db
        .transaction_with_behavior(TransactionBehavior::Immediate)
        .map_err(private_error)?;
    if let Some(existing) = status_for_request(&tx, token, request)? {
        return Ok(existing);
    }
    check_capacity(&tx, request, relay_urls)?;
    unsigned
        .verify_id()
        .map_err(|_| SocialError::InvalidEvent)?;
    let unsigned_json = unsigned.as_json();
    if unsigned_json.len() > crate::protocol::event_byte_limit(unsigned.kind) - 256 {
        return Err(SocialError::InvalidEvent);
    }
    let created_at =
        i64::try_from(unsigned.created_at.as_secs()).map_err(|_| SocialError::InvalidEvent)?;
    let coordinate = coordinate(unsigned);
    if let Some(coordinate) = &coordinate {
        check_identity_publication(&tx, coordinate, Some(created_at))?;
    }
    tx.execute(
        "INSERT INTO publications(token,request,unsigned_event,coordinate,created_at,reply_parent)
         VALUES (?1,?2,?3,?4,?5,?6)",
        (
            token,
            fingerprint(request),
            unsigned_json,
            coordinate,
            created_at,
            public_parent(unsigned),
        ),
    )
    .map_err(private_error)?;
    let queued_at = time::now().as_second();
    for url in relay_urls {
        tx.execute(
            "INSERT INTO publication_relays(token,url,due_at) VALUES (?1,?2,?3)
             ON CONFLICT(token,url,copy) DO NOTHING",
            (token, url, queued_at),
        )
        .map_err(private_error)?;
    }
    let publication = required_status(&tx, token)?;
    tx.commit().map_err(private_error)?;
    Ok(publication)
}

pub(crate) fn pending_signatures(db: &Connection) -> Result<Vec<String>, SocialError> {
    let mut query = db
        .prepare_cached(
        "SELECT token FROM publications WHERE signing=0 AND event_id IS NULL AND cancelled=0 AND signing_rejected=0
         AND signing_due_at<=?2 ORDER BY created_at, token LIMIT ?1",
        )
        .map_err(private_error)?;
    query
        .query_map((MAX_PENDING_PUBLICATIONS, time::now().as_second()), |row| {
            row.get(0)
        })
        .map_err(private_error)?
        .collect::<Result<_, _>>()
        .map_err(private_error)
}

pub(crate) fn claim_signing(
    db: &Connection,
    token: &str,
) -> Result<Option<UnsignedEvent>, SocialError> {
    let raw: Option<String> = db
        .query_row(
            "UPDATE publications SET signing=1, signing_attempts=signing_attempts+1
         WHERE token=?1 AND signing=0 AND event_id IS NULL AND cancelled=0 AND signing_rejected=0 AND signing_due_at<=?2
         RETURNING unsigned_event",
            (token, time::now().as_second()),
            |row| row.get(0),
        )
        .optional()
        .map_err(private_error)?;
    raw.map(|raw| UnsignedEvent::from_json(raw).map_err(|_| SocialError::PrivateStorage))
        .transpose()
}

pub(crate) fn release_signing(db: &Connection, token: &str) -> Result<(), SocialError> {
    db.execute(
        "UPDATE publications SET signing=0, signing_due_at=?2+(?3 << min(signing_attempts-1, 6))
         WHERE token=?1 AND signing=1",
        (token, time::now().as_second(), INITIAL_RETRY.as_secs()),
    )
    .map_err(private_error)?;
    Ok(())
}

pub(crate) fn reject_signing(db: &mut Connection, token: &str) -> Result<Publication, SocialError> {
    let tx = db.transaction().map_err(private_error)?;
    let found = tx
        .execute(
            "UPDATE publications SET signing=0, signing_rejected=1, unsigned_event=''
             WHERE token=?1 AND signing=1",
            [token],
        )
        .map_err(private_error)?;
    if found != 0 {
        tx.execute(
            "UPDATE publication_relays SET state='skipped', due_at=NULL WHERE token=?1",
            [token],
        )
        .map_err(private_error)?;
    }
    let publication = required_status(&tx, token)?;
    maintain(&tx)?;
    tx.commit().map_err(private_error)?;
    Ok(publication)
}

pub(crate) fn finish_signing(
    db: &mut Connection,
    token: &str,
    event: &Event,
) -> Result<Publication, SocialError> {
    let tx = db
        .transaction_with_behavior(TransactionBehavior::Immediate)
        .map_err(private_error)?;
    let (raw, signing, cancelled): (String, bool, bool) = tx
        .query_row(
            "SELECT unsigned_event, signing, cancelled FROM publications WHERE token=?1",
            [token],
            |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
        )
        .optional()
        .map_err(private_error)?
        .ok_or(SocialError::PublicationNotFound)?;
    if cancelled {
        return Err(SocialError::Cancelled);
    }
    if !signing {
        return Err(SocialError::PublicationConflict);
    }
    let unsigned = UnsignedEvent::from_json(raw).map_err(|_| SocialError::PrivateStorage)?;
    let raw = event.as_json();
    protocol::admit(&raw)?;
    if unsigned.compute_id() != event.id {
        return Err(SocialError::InvalidEvent);
    }
    let id = event.id.to_hex();
    tx.execute(
        "INSERT INTO signed_events(id,event) VALUES (?1,?2) ON CONFLICT(id) DO NOTHING",
        (&id, raw),
    )
    .map_err(private_error)?;
    tx.execute(
        "UPDATE publications SET event_id=?2, signing=0, unsigned_event='' WHERE token=?1",
        (token, id),
    )
    .map_err(private_error)?;
    let publication = required_status(&tx, token)?;
    tx.commit().map_err(private_error)?;
    Ok(publication)
}

// Materialize the bounded operation page before joining its relays. Limiting
// the joined rows would cut a receipt in half at the page boundary.
const RECEIPT_COLUMNS: &str =
    "p.token, p.event_id, p.signing, p.cancelled, p.signing_attempts, p.signing_rejected,
     p.created_at, r.url, r.state, r.attempts, max(r.due_at,coalesce(b.retry_at,0)),
     r.uncertain, r.local_pending,p.private_post_id,r.copy";
const RECEIPT_RELAYS: &str = "LEFT JOIN publication_relays r ON r.token=p.token
     LEFT JOIN publication_relay_backoff b ON b.url=r.url";
static SINGLE_RECEIPT: std::sync::LazyLock<String> = std::sync::LazyLock::new(|| {
    format!(
        "SELECT {RECEIPT_COLUMNS} FROM publications p {RECEIPT_RELAYS}
     WHERE p.token=?1 ORDER BY r.copy,r.url"
    )
});
static OUTBOX_RECEIPTS: std::sync::LazyLock<String> = std::sync::LazyLock::new(|| {
    format!(
    "WITH page AS (
        SELECT p.token, p.created_at, CASE WHEN EXISTS (
            SELECT 1 FROM publication_relays r WHERE r.token=p.token AND
                (r.due_at IS NOT NULL OR r.local_pending=1 OR r.uncertain=1 OR r.state='publishing'))
            OR (p.event_id IS NULL AND p.cancelled=0 AND p.signing_rejected=0)
            THEN 0 ELSE 1 END AS priority
        FROM publications p
        ORDER BY priority, p.created_at DESC, p.token LIMIT 320
    )
    SELECT {RECEIPT_COLUMNS} FROM page JOIN publications p ON p.token=page.token
        {RECEIPT_RELAYS}
    ORDER BY page.priority, page.created_at DESC, page.token, r.copy,r.url"
)
});

struct Receipt {
    value: Publication,
    signing: bool,
    signing_attempts: i64,
    signing_rejected: bool,
}

impl Receipt {
    fn read(row: &rusqlite::Row<'_>) -> Result<Self, SocialError> {
        let token = row.get::<_, String>(0).map_err(private_error)?;
        validate_token(&token)?;
        Ok(Self {
            value: Publication {
                token,
                event_id: row.get(1).map_err(private_error)?,
                private_post_id: row.get(13).map_err(private_error)?,
                cancelled: row.get(3).map_err(private_error)?,
                created_at: row.get(6).map_err(private_error)?,
                state: PublicationState::Queued,
                local_cache_pending: false,
                relays: Vec::new(),
            },
            signing: row.get(2).map_err(private_error)?,
            signing_attempts: row.get(4).map_err(private_error)?,
            signing_rejected: row.get(5).map_err(private_error)?,
        })
    }

    fn add_relay(&mut self, row: &rusqlite::Row<'_>, now: i64) -> Result<(), SocialError> {
        let Some(url) = row.get::<_, Option<String>>(7).map_err(private_error)? else {
            return Ok(());
        };
        self.value.local_cache_pending |= row.get::<_, bool>(12).map_err(private_error)?;
        let state = decode_relay_state(&row.get::<_, String>(8).map_err(private_error)?)?;
        let due_at: Option<i64> = row.get(10).map_err(private_error)?;
        let next_attempt_at = due_at
            .filter(|&seconds| state != RelayPublicationState::Pending || seconds > now)
            .map(u64::try_from)
            .transpose()
            .map_err(|_| SocialError::PrivateStorage)?;
        self.value.relays.push(RelayPublication {
            url,
            sender_copy: row.get::<_, u8>(14).map_err(private_error)? == 2,
            state,
            attempts: row.get(9).map_err(private_error)?,
            next_attempt_at,
            uncertain: row.get(11).map_err(private_error)?,
        });
        Ok(())
    }

    fn finish(mut self) -> Publication {
        // A sync copy alone never establishes delivery to the other person.
        let delivered =
            self.value.relays.iter().any(|relay| {
                !relay.sender_copy && relay.state == RelayPublicationState::Acknowledged
            });
        self.value.state = if self.signing_rejected {
            PublicationState::Rejected
        } else {
            publication_state(
                &self
                    .value
                    .relays
                    .iter()
                    .filter(|relay| delivered || !relay.sender_copy)
                    .map(|relay| (relay.state, relay.uncertain))
                    .collect::<Vec<_>>(),
                self.value.event_id.is_some(),
                self.signing,
                self.value.cancelled,
                self.signing_attempts,
            )
        };
        if self.value.private_post_id.is_some() {
            self.value.event_id = None;
        }
        self.value
    }
}

fn read_receipts(db: &Connection, token: Option<&str>) -> Result<Vec<Publication>, SocialError> {
    let sql = if token.is_some() {
        &SINGLE_RECEIPT
    } else {
        &OUTBOX_RECEIPTS
    };
    let mut query = db.prepare_cached(sql).map_err(private_error)?;
    let mut rows = query
        .query(rusqlite::params_from_iter(token))
        .map_err(private_error)?;
    let now = time::now().as_second();
    let mut result = Vec::new();
    let mut current: Option<Receipt> = None;
    while let Some(row) = rows.next().map_err(private_error)? {
        let key = row
            .get_ref(0)
            .map_err(private_error)?
            .as_str()
            .map_err(|_| SocialError::PrivateStorage)?;
        if current
            .as_ref()
            .is_some_and(|receipt| receipt.value.token != key)
            && let Some(receipt) = current.take()
        {
            result.push(receipt.finish());
        }
        let receipt = match current.as_mut() {
            Some(receipt) => receipt,
            None => current.insert(Receipt::read(row)?),
        };
        receipt.add_relay(row, now)?;
    }
    if let Some(receipt) = current {
        result.push(receipt.finish());
    }
    Ok(result)
}

pub(crate) fn status(db: &Connection, token: &str) -> Result<Option<Publication>, SocialError> {
    validate_token(token)?;
    Ok(read_receipts(db, Some(token))?.pop())
}

// Completed envelopes are no longer useful. Keep both intact while any
// destination can still dispatch or retry, including after a lost ACK.
fn retire_envelopes(db: &Connection, token: &str) -> Result<(), SocialError> {
    db.execute(
        "DELETE FROM publication_envelopes WHERE token=?1 AND NOT EXISTS(
            SELECT 1 FROM publication_relays WHERE token=?1 AND (state='publishing' OR due_at IS NOT NULL))",
        [token]
    ).map_err(private_error)?;
    Ok(())
}

pub(crate) fn cancel(db: &mut Connection, token: &str) -> Result<Publication, SocialError> {
    validate_token(token)?;
    let tx = db
        .transaction_with_behavior(TransactionBehavior::Immediate)
        .map_err(private_error)?;
    let found = tx
        .execute(
            "UPDATE publications SET cancelled=1, signing=0, unsigned_event='' WHERE token=?1",
            [token],
        )
        .map_err(private_error)?;
    if found == 0 {
        return Err(SocialError::PublicationNotFound);
    }
    // Leave a claimed attempt identifiable. Completion can still prove an ACK or a pre-send abort.
    tx.execute(
        "UPDATE publication_relays SET due_at=NULL,
         state=CASE WHEN state='publishing' THEN 'publishing'
                    WHEN uncertain=1 THEN 'unknown' ELSE 'cancelled' END
         WHERE token=?1 AND state NOT IN ('acknowledged','rejected','skipped')",
        [token],
    )
    .map_err(private_error)?;
    let publication = required_status(&tx, token)?;
    if publication.private_post_id.is_some() {
        retire_envelopes(&tx, token)?;
    }
    maintain(&tx)?;
    tx.commit().map_err(private_error)?;
    Ok(publication)
}

pub(crate) fn claim_attempt(db: &mut Connection) -> Result<Option<Attempt>, SocialError> {
    claim_due_attempt(db, time::now().as_second())
}

fn claim_due_attempt(db: &mut Connection, at: i64) -> Result<Option<Attempt>, SocialError> {
    let tx = db
        .transaction_with_behavior(TransactionBehavior::Immediate)
        .map_err(private_error)?;
    let row = tx
        .query_row(
            "SELECT r.token,r.url,CASE WHEN r.copy=0 THEN s.event ELSE w.event END,
                r.attempts,r.copy,w.recipient,d.recipient FROM publication_relays r
         JOIN publications p USING(token) LEFT JOIN signed_events s ON s.id=p.event_id AND r.copy=0
         LEFT JOIN publication_envelopes w ON w.token=r.token AND w.copy=r.copy
         LEFT JOIN publication_envelopes d ON d.token=r.token AND d.copy=1
         WHERE p.cancelled=0 AND p.event_id IS NOT NULL AND r.due_at IS NOT NULL AND r.due_at<=?1
           AND NOT EXISTS (SELECT 1 FROM publication_relays held
               WHERE held.url=r.url AND held.state='publishing')
           AND NOT EXISTS (SELECT 1 FROM publication_relay_backoff b
               WHERE b.url=r.url AND b.retry_at>?1)
         ORDER BY r.due_at,p.created_at,r.token,r.copy,r.url LIMIT 1",
            [at],
            |r| {
                Ok((
                    r.get::<_, String>(0)?,
                    r.get::<_, String>(1)?,
                    r.get::<_, String>(2)?,
                    r.get::<_, u32>(3)?,
                    r.get::<_, u8>(4)?,
                    r.get::<_, Option<String>>(5)?,
                    r.get::<_, Option<String>>(6)?,
                ))
            },
        )
        .optional()
        .map_err(private_error)?;
    let Some((token, relay_url, raw, previous_attempts, copy, recipient, peer)) = row else {
        return Ok(None);
    };
    let private_peer = peer
        .as_deref()
        .map(crate::host::parse_account)
        .transpose()?;
    let event = match (copy, recipient, private_peer) {
        (0, None, None) => protocol::admit(&raw).map_err(|_| SocialError::PrivateStorage)?,
        (1 | 2, Some(owner), Some(_)) => {
            let wrap = Event::from_json(&raw).map_err(|_| SocialError::PrivateStorage)?;
            crate::private_events::verify_wrap(&wrap, crate::host::parse_account(&owner)?)?;
            wrap
        }
        _ => return Err(SocialError::PrivateStorage),
    };
    let number = previous_attempts
        .checked_add(1)
        .ok_or(SocialError::PrivateStorage)?;
    tx.execute(
        "UPDATE publication_relays SET state='publishing', attempts=?3, due_at=NULL
         WHERE token=?1 AND url=?2 AND copy=?4",
        (&token, &relay_url, number, copy),
    )
    .map_err(private_error)?;
    tx.commit().map_err(private_error)?;
    Ok(Some(Attempt {
        token,
        relay_url,
        event,
        number,
        copy,
        private_peer,
    }))
}

pub(crate) fn finish_attempt(
    db: &mut Connection,
    attempt: &Attempt,
    outcome: AttemptOutcome,
) -> Result<(), SocialError> {
    let tx = db
        .transaction_with_behavior(TransactionBehavior::Immediate)
        .map_err(private_error)?;
    let params = (
        &attempt.token,
        &attempt.relay_url,
        attempt.number,
        attempt.copy,
    );
    let prior = tx.query_row(
        "SELECT p.cancelled, r.uncertain FROM publication_relays r JOIN publications p USING(token)
         WHERE r.token=?1 AND r.url=?2 AND r.attempts=?3 AND r.copy=?4 AND r.state='publishing'",
        params, |row| Ok((row.get::<_, bool>(0)?, row.get::<_, bool>(1)?)),
    ).optional().map_err(private_error)?;
    let Some((cancelled, uncertain)) = prior else {
        return Err(SocialError::PublicationConflict);
    };
    let retry_at = (!cancelled).then(|| {
        time::shift(time::now(), retry_delay(attempt.event.id, attempt.number)).as_second()
    });
    let (state, uncertain, due_at) = match outcome {
        AttemptOutcome::Accepted => ("acknowledged", false, None),
        AttemptOutcome::Rejected if uncertain => ("unknown", true, None),
        AttemptOutcome::Rejected => ("rejected", false, None),
        AttemptOutcome::Unknown => ("unknown", true, retry_at),
        AttemptOutcome::Retry if uncertain => ("unknown", true, retry_at),
        AttemptOutcome::Retry if cancelled => ("cancelled", false, None),
        AttemptOutcome::Retry => ("retry", false, retry_at),
    };
    tx.execute(
        "UPDATE publication_relays SET state=?3, uncertain=?4, due_at=?5,
         local_pending=CASE WHEN copy=0 AND ?3='acknowledged' THEN 1 ELSE local_pending END,
         local_due_at=CASE WHEN copy=0 AND ?3='acknowledged' THEN ?6 ELSE local_due_at END
         WHERE token=?1 AND url=?2 AND copy=?7",
        (
            &attempt.token,
            &attempt.relay_url,
            state,
            uncertain,
            due_at,
            time::now().as_second(),
            attempt.copy,
        ),
    )
    .map_err(private_error)?;
    if let Some(retry_at) = due_at {
        set_relay_backoff(&tx, &attempt.relay_url, retry_at)?;
    } else {
        tx.execute(
            "DELETE FROM publication_relay_backoff WHERE url=?1",
            [&attempt.relay_url],
        )
        .map_err(private_error)?;
    }
    if attempt.private_peer.is_some() && due_at.is_none() {
        retire_envelopes(&tx, &attempt.token)?;
    }
    tx.commit().map_err(private_error)
}

pub(crate) fn claim_local_ingestion(
    db: &mut Connection,
) -> Result<Option<LocalIngestion>, SocialError> {
    claim_local_ingestion_at(db, time::now().as_second())
}

fn claim_local_ingestion_at(
    db: &mut Connection,
    now: i64,
) -> Result<Option<LocalIngestion>, SocialError> {
    let tx = db
        .transaction_with_behavior(TransactionBehavior::Immediate)
        .map_err(private_error)?;
    let row: Option<(String, String, String, u32)> = tx
        .query_row(
            "SELECT p.token, r.url, s.event, r.local_attempts
             FROM publication_relays r JOIN publications p USING(token)
             JOIN signed_events s ON s.id=p.event_id
             WHERE r.local_pending=1 AND r.local_due_at>=0 AND r.local_due_at<=?1
             ORDER BY r.local_due_at, p.created_at, p.token, r.url LIMIT 1",
            [now],
            |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?)),
        )
        .optional()
        .map_err(private_error)?;
    let Some((token, relay_url, raw, previous_attempts)) = row else {
        return Ok(None);
    };
    let event = protocol::admit(&raw).map_err(|_| SocialError::PrivateStorage)?;
    let attempts = previous_attempts
        .checked_add(1)
        .ok_or(SocialError::PrivateStorage)?;
    let claimed = tx
        .execute(
            "UPDATE publication_relays SET local_due_at=-1, local_attempts=?4
         WHERE token=?1 AND url=?2 AND local_pending=1 AND local_due_at>=0 AND local_due_at<=?3",
            (&token, &relay_url, now, attempts),
        )
        .map_err(private_error)?;
    if claimed != 1 {
        tx.commit().map_err(private_error)?;
        return Ok(None);
    }
    tx.commit().map_err(private_error)?;
    Ok(Some(LocalIngestion {
        token,
        event,
        relay_url,
        attempts,
    }))
}

pub(crate) fn finish_local_ingestion(
    db: &Connection,
    ingestion: &LocalIngestion,
    committed: bool,
) -> Result<(), SocialError> {
    finish_local_ingestion_at(db, ingestion, committed, time::now().as_second())
}

fn finish_local_ingestion_at(
    db: &Connection,
    ingestion: &LocalIngestion,
    committed: bool,
    now: i64,
) -> Result<(), SocialError> {
    if committed {
        db.execute(
            "UPDATE publication_relays SET local_pending=0, local_due_at=NULL
             WHERE token=?1 AND url=?2 AND local_pending=1 AND local_due_at=-1 AND local_attempts=?3",
            (&ingestion.token, &ingestion.relay_url, ingestion.attempts),
        )
        .map_err(private_error)?;
    } else {
        let retry_at = time::shift(
            jiff::Timestamp::from_second(now).map_err(|_| SocialError::Runtime)?,
            retry_delay(ingestion.event.id, ingestion.attempts),
        )
        .as_second();
        db.execute(
            "UPDATE publication_relays SET local_due_at=?4
             WHERE token=?1 AND url=?2 AND local_pending=1 AND local_due_at=-1 AND local_attempts=?3",
            (&ingestion.token, &ingestion.relay_url, ingestion.attempts, retry_at),
        )
        .map_err(private_error)?;
    }
    Ok(())
}

fn set_relay_backoff(db: &Connection, url: &str, retry_at: i64) -> Result<(), SocialError> {
    db.execute(
        "INSERT INTO publication_relay_backoff(url,retry_at) VALUES (?1,?2)
         ON CONFLICT(url) DO UPDATE SET retry_at=max(retry_at,excluded.retry_at)",
        (url, retry_at),
    )
    .map_err(private_error)?;
    Ok(())
}

pub(crate) fn attempt_is_active(db: &Connection, attempt: &Attempt) -> Result<bool, SocialError> {
    db.query_row(
        "SELECT EXISTS (SELECT 1 FROM publication_relays r JOIN publications p USING(token)
         WHERE r.token=?1 AND r.url=?2 AND r.attempts=?3 AND r.copy=?4 AND r.state='publishing' AND p.cancelled=0)",
        (&attempt.token, &attempt.relay_url, attempt.number,attempt.copy), |row| row.get(0),
    ).map_err(private_error)
}

fn required_status(db: &Connection, token: &str) -> Result<Publication, SocialError> {
    status(db, token)?.ok_or(SocialError::PublicationNotFound)
}

fn publication_state(
    relays: &[(RelayPublicationState, bool)],
    signed: bool,
    signing: bool,
    cancelled: bool,
    signing_attempts: i64,
) -> PublicationState {
    use RelayPublicationState as R;
    let acknowledged = relays
        .iter()
        .filter(|(state, _)| *state == R::Acknowledged)
        .count();
    if acknowledged == 1 && relays.len() == 1 {
        PublicationState::Acknowledged
    } else if acknowledged != 0 && acknowledged == relays.len() {
        PublicationState::Replicated
    } else if acknowledged != 0 {
        PublicationState::PartiallyReplicated
    } else if relays
        .iter()
        .any(|(state, uncertain)| *uncertain || (cancelled && *state == R::Publishing))
    {
        PublicationState::PossiblyPublished
    } else if relays.iter().any(|(state, _)| *state == R::Rejected)
        && relays
            .iter()
            .all(|(state, _)| matches!(state, R::Rejected | R::Cancelled))
    {
        PublicationState::Rejected
    } else if cancelled {
        PublicationState::Cancelled
    } else if relays.iter().any(|(state, _)| *state == R::Publishing) {
        PublicationState::Publishing
    } else if relays.iter().any(|(state, _)| *state == R::RetryPending) {
        PublicationState::RetryPending
    } else if signed {
        PublicationState::Signed
    } else if signing {
        PublicationState::Signing
    } else if signing_attempts != 0 {
        PublicationState::RetryPending
    } else {
        PublicationState::Queued
    }
}

fn coordinate(unsigned: &UnsignedEvent) -> Option<String> {
    let identifier = if unsigned.kind.is_addressable() {
        unsigned.tags.identifier().unwrap_or_default()
    } else if unsigned.kind.is_replaceable() {
        String::new()
    } else {
        return None;
    };
    Some(
        Coordinate {
            kind: unsigned.kind,
            public_key: unsigned.pubkey,
            identifier,
        }
        .to_string(),
    )
}

fn decode_relay_state(state: &str) -> Result<RelayPublicationState, SocialError> {
    use RelayPublicationState as R;
    Ok(match state {
        "pending" => R::Pending,
        "publishing" => R::Publishing,
        "acknowledged" => R::Acknowledged,
        "retry" => R::RetryPending,
        "rejected" => R::Rejected,
        "unknown" => R::PossiblyPublished,
        "cancelled" => R::Cancelled,
        "skipped" => R::Skipped,
        _ => return Err(SocialError::PrivateStorage),
    })
}

fn retry_delay(id: EventId, attempt: u32) -> SignedDuration {
    let base = (INITIAL_RETRY.as_secs() << attempt.saturating_sub(1).min(10))
        .min(SignedDuration::from_mins(45).as_secs());
    let entropy = id.as_bytes()[attempt as usize % 32];
    SignedDuration::from_secs(base + i64::from(entropy) * base / 768)
}

fn validate_token(token: &str) -> Result<(), SocialError> {
    if (1..=MAX_TOKEN_BYTES).contains(&token.len())
        && token
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || b"-_.:".contains(&byte))
    {
        Ok(())
    } else {
        Err(SocialError::InvalidConfiguration)
    }
}

fn publication_authors(unsigned: &UnsignedEvent) -> (Vec<PublicKey>, Vec<PublicKey>) {
    let recipients = if protocol::publishable_post(unsigned.kind) {
        unsigned
            .tags
            .public_keys()
            .filter(|key| *key != unsigned.pubkey)
            .collect::<std::collections::BTreeSet<_>>()
            .into_iter()
            .take(16)
            .collect::<Vec<_>>()
    } else {
        Vec::new()
    };
    let mut authors = vec![unsigned.pubkey];
    authors.extend(&recipients);
    (authors, recipients)
}

async fn publication_routes(
    routing: routing::Routing,
    unsigned: &UnsignedEvent,
    recipients: &[PublicKey],
    destinations: &std::collections::BTreeSet<String>,
    allow_loopback: bool,
) -> Result<Vec<String>, SocialError> {
    let mut urls: Vec<_> = destinations
        .iter()
        .filter(|url| !routing.restricted() || routing.write_enabled(url))
        .cloned()
        .collect();
    if routing.restricted() && unsigned.kind == Kind::from(1018) {
        return Ok(urls);
    }
    let routed = routing
        .write_routes(&unsigned.pubkey, recipients, allow_loopback)
        .await?;
    for url in routed {
        if urls.len() >= MAX_RELAYS {
            break;
        }
        if !urls.contains(&url) {
            urls.push(url);
        }
    }
    if !routing.restricted() && unsigned.kind == Kind::RelayList {
        for tag in unsigned.tags.iter() {
            let [name, url, rest @ ..] = tag.as_slice() else {
                continue;
            };
            if name == "r"
                && rest.first().is_none_or(|role| role == "write")
                && let Ok(url) = relay::canonical_url(url, allow_loopback)
                && !urls.contains(&url)
                && urls.len() < MAX_RELAYS
            {
                urls.push(url);
            }
        }
    }
    Ok(urls)
}

#[uniffi::export]
impl SocialSession {
    pub async fn publish_extended_post(
        self: Arc<Self>,
        token: String,
        kind: u16,
        content: String,
        tags: Vec<Vec<String>>,
        cancellation: Arc<SocialCancellation>,
    ) -> Result<Publication, SocialError> {
        if !matches!(kind, 20 | 21 | 22 | 30023 | 34235 | 34236)
            || content.len() > MAX_NOTE_BYTES
            || tags.len() > 128
            || tags.iter().any(|tag| {
                tag.first()
                    .is_some_and(|name| matches!(name.as_str(), "e" | "a" | "q" | "E" | "A"))
            })
        {
            return Err(SocialError::InvalidEvent);
        }
        let tags = tags
            .into_iter()
            .map(Tag::parse)
            .collect::<Result<Vec<_>, _>>()
            .map_err(|_| SocialError::InvalidEvent)?;
        self.run(
            cancellation,
            move |session, operation, network| async move {
                let signer = session.account_signer()?;
                let unsigned = UnsignedEvent::new(
                    signer.account,
                    Timestamp::now(),
                    Kind::from(kind),
                    tags,
                    content,
                );
                protocol::validate_unsigned(&unsigned)?;
                let request = serde_json::to_string(&(kind, &unsigned.content, &unsigned.tags))
                    .map_err(|_| SocialError::InvalidEvent)?;
                if let Some(existing) = session
                    .with_store(&operation, |store| {
                        status_for_request(&store.private, &token, &request)
                    })
                    .await?
                {
                    return Ok(existing);
                }
                session.ensure_blocks(&operation).await?;
                session
                    .with_store(&operation, |store| {
                        store
                            .moderation
                            .ready()
                            .then_some(())
                            .ok_or(SocialError::ModerationUnavailable)
                    })
                    .await?;
                session
                    .enqueue_with_discovery(&network, &operation, &token, &request, &unsigned)
                    .await
            },
        )
        .await
    }

    pub async fn publication_status(
        self: Arc<Self>,
        token: String,
    ) -> Result<Option<Publication>, SocialError> {
        self.run(
            SocialCancellation::new(),
            |session, operation, _| async move {
                session
                    .with_store(&operation, |store| status(&store.private, &token))
                    .await
            },
        )
        .await
    }

    /// Schedule another attempt for an existing operation while retaining its signed
    /// bytes, uncertainty and applicable per-relay backoff.
    pub async fn retry_publication(
        self: Arc<Self>,
        token: String,
    ) -> Result<Publication, SocialError> {
        self.run(
            SocialCancellation::new(),
            move |session, operation, _| async move {
                let receipt = session
                    .with_store(&operation, |store| {
                        let current = required_status(&store.private, &token)?;
                        if current.cancelled {
                            return Ok(current);
                        }
                        let now = time::now().as_second();
                        let tx = store.private.transaction().map_err(private_error)?;
                        tx.execute(
                            "UPDATE publications SET signing_due_at=min(signing_due_at,?2)
                     WHERE token=?1 AND signing=0 AND signing_rejected=0 AND event_id IS NULL",
                            (&token, now),
                        )
                        .map_err(private_error)?;
                        tx.execute(
                            "UPDATE publication_relays SET due_at=min(due_at,?2)
                     WHERE token=?1 AND state IN ('retry','unknown') AND due_at IS NOT NULL",
                            (&token, now),
                        )
                        .map_err(private_error)?;
                        let receipt = required_status(&tx, &token)?;
                        tx.commit().map_err(private_error)?;
                        Ok(receipt)
                    })
                    .await?;
                session.wake.notify_one();
                Ok(receipt)
            },
        )
        .await
    }

    pub(crate) async fn outbox(self: Arc<Self>) -> Result<Vec<Publication>, SocialError> {
        self.run(
            SocialCancellation::new(),
            move |session, operation, _| async move {
                session
                    .with_store(&operation, |store| read_receipts(&store.private, None))
                    .await
            },
        )
        .await
    }

    /// Release receipts the caller has permanently retired. Pending and uncertain work is protected.
    pub async fn release_publication_receipts(
        self: Arc<Self>,
        tokens: Vec<String>,
    ) -> Result<(), SocialError> {
        if !(1..=128).contains(&tokens.len()) {
            return Err(SocialError::InvalidConfiguration);
        }
        self.run(
            SocialCancellation::new(),
            move |session, operation, _| async move {
                session
                    .with_store(&operation, |store| {
                        release_receipts(&mut store.private, &tokens)?;
                        store.notify_views();
                        Ok(())
                    })
                    .await?;
                session.wake.notify_one();
                Ok(())
            },
        )
        .await
    }

    pub async fn cancel_publication(
        self: Arc<Self>,
        token: String,
    ) -> Result<Publication, SocialError> {
        self.run(
            SocialCancellation::new(),
            |session, operation, _| async move {
                let publication = session
                    .with_store(&operation, |store| {
                        let publication = cancel(&mut store.private, &token)?;
                        if let Some((active_token, cancellation)) =
                            store.active_publication.as_ref()
                            && active_token == &token
                        {
                            cancellation.cancel();
                        }
                        if publication.private_post_id.is_some() {
                            store.notify_thread_replies();
                        } else {
                            store.notify_views();
                        }
                        Ok(publication)
                    })
                    .await?;
                Ok(publication)
            },
        )
        .await
    }
}

impl SocialSession {
    pub(crate) async fn enqueue(
        &self,
        operation: &Operation,
        token: &str,
        request: &str,
        unsigned: &UnsignedEvent,
    ) -> Result<Publication, SocialError> {
        self.enqueue_to(
            operation,
            token,
            request,
            unsigned,
            std::collections::BTreeSet::new(),
        )
        .await
    }

    pub(crate) async fn enqueue_to(
        &self,
        operation: &Operation,
        token: &str,
        request: &str,
        unsigned: &UnsignedEvent,
        destinations: std::collections::BTreeSet<String>,
    ) -> Result<Publication, SocialError> {
        let (authors, recipients) = publication_authors(unsigned);
        let routing = self
            .with_store(operation, |store| routing::Routing::load(store, &authors))
            .await?;
        let routing_is_restricted = routing.restricted();
        let urls = publication_routes(
            routing,
            unsigned,
            &recipients,
            &destinations,
            self.options.allow_loopback_relay,
        )
        .await?;
        if routing_is_restricted && urls.is_empty() {
            return Err(SocialError::NoWriteRelays);
        }
        self.persist_publication(operation, token, request, unsigned, &urls)
            .await
    }

    pub(crate) async fn enqueue_with_discovery(
        &self,
        network: &Network,
        operation: &Operation,
        token: &str,
        request: &str,
        unsigned: &UnsignedEvent,
    ) -> Result<Publication, SocialError> {
        if self.relay_access.restricted() {
            return self.enqueue(operation, token, request, unsigned).await;
        }
        let (authors, recipients) = publication_authors(unsigned);
        let destinations = std::collections::BTreeSet::new();
        let urls = self
            .discover_routes(network, &authors, operation, |routing| {
                let recipients = &recipients;
                let destinations = &destinations;
                async move {
                    let urls = publication_routes(
                        routing,
                        unsigned,
                        recipients,
                        destinations,
                        self.options.allow_loopback_relay,
                    )
                    .await?;
                    Ok((!urls.is_empty()).then_some(urls))
                }
            })
            .await?
            .ok_or(SocialError::NoWriteRelays)?;
        self.persist_publication(operation, token, request, unsigned, &urls)
            .await
    }

    async fn persist_publication(
        &self,
        operation: &Operation,
        token: &str,
        request: &str,
        unsigned: &UnsignedEvent,
        urls: &[String],
    ) -> Result<Publication, SocialError> {
        let publication = self
            .with_store(operation, |store| {
                if identity::has_identity_receipt(&store.private, token)? {
                    return Err(SocialError::PublicationConflict);
                }
                let publication = enqueue(&mut store.private, token, request, unsigned, urls)?;
                if public_parent(unsigned).is_some() {
                    store.notify_thread_replies();
                }
                Ok(publication)
            })
            .await?;
        self.wake.notify_one();
        Ok(publication)
    }

    pub(crate) async fn supervise(&self, token: CancellationToken, network: Arc<Network>) {
        {
            let _worker = self.worker.lock().await;
            let mut needs_recovery = true;
            loop {
                if token.is_cancelled() {
                    break;
                }
                if !self.relay_access.ready() {
                    tokio::select! {
                        () = token.cancelled() => break,
                        () = self.wake.notified() => continue,
                    }
                }
                let operation = Operation::background(&token, Some(self.options.deadline()));
                let recovery = if needs_recovery {
                    self.with_store(&operation, |store| recover(&mut store.private))
                        .await
                } else {
                    Ok(())
                };
                let step = match recovery {
                    Ok(()) => {
                        needs_recovery = false;
                        self.worker_step(&network, &operation).await
                    }
                    Err(error) => Err(error),
                };
                let delay = match step {
                    Ok(true) => continue,
                    Ok(false) => {
                        self.with_store(&operation, |store| retry_wait(&store.private))
                            .await
                    }
                    Err(error) => Err(error),
                };
                let delay = match delay {
                    Ok(delay) => delay,
                    Err(error) => {
                        needs_recovery = true;
                        tracing::warn!(category = ?std::mem::discriminant(&error), "publication worker could not complete a step");
                        Some(std::time::Duration::from_secs(5))
                    }
                };
                tokio::select! {
                    () = token.cancelled() => break,
                    () = self.wake.notified() => {},
                    () = async {
                        if let Some(delay) = delay {
                            tokio::time::sleep(delay).await;
                        } else {
                            std::future::pending().await
                        }
                    } => {},
                }
            }
        }
        network.shutdown().await;
    }

    async fn worker_step(
        &self,
        network: &Network,
        operation: &Operation,
    ) -> Result<bool, SocialError> {
        let local = self
            .with_store(operation, |store| claim_local_ingestion(&mut store.private))
            .await?;
        if let Some(local) = local {
            let result = self
                .commit_from(local.event.clone(), Some(&local.relay_url), operation)
                .await;
            self.with_store_unchecked(|store| {
                finish_local_ingestion(&store.private, &local, result.is_ok())?;
                store.notify_views();
                Ok(())
            })
            .await?;
            if let Err(error) = result {
                tracing::debug!(
                    category = ?std::mem::discriminant(&error),
                    "acknowledged event local ingestion deferred"
                );
            }
            return Ok(true);
        }

        let signer = self.account_signer()?;
        let mut signed = false;
        let pending = self
            .with_store(operation, |store| pending_signatures(&store.private))
            .await?;
        if let Some(token) = pending.first() {
            let _signing = operation
                .wait(async { Ok(self.signing.lock().await) })
                .await?;
            let cancellation = SocialCancellation::new();
            let unsigned = self
                .with_store(operation, |store| {
                    let unsigned = claim_signing(&store.private, token)?;
                    if unsigned.is_some() {
                        store.active_publication = Some((token.clone(), cancellation.clone()));
                    }
                    Ok(unsigned)
                })
                .await?;
            if let Some(unsigned) = unsigned {
                let result = operation
                    .with_cancellation(&cancellation)
                    .wait(signer.sign_event_async(unsigned))
                    .await
                    .and_then(|event| protocol::validate(&event).map(|_| event));
                signed = self
                    .with_store_unchecked(|store| {
                        store.active_publication.take();
                        let db = &mut store.private;
                        match result {
                            Ok(event) => match finish_signing(db, token, &event) {
                                Ok(_) => Ok(true),
                                Err(SocialError::Cancelled) => Ok(false),
                                Err(error) => {
                                    release_signing(db, token)?;
                                    Err(error)
                                }
                            },
                            Err(
                                SocialError::InvalidSignature
                                | SocialError::InvalidEvent
                                | SocialError::IdentityMismatch,
                            ) => {
                                reject_signing(db, token)?;
                                store.notify_thread_replies();
                                Ok(true)
                            }
                            Err(error) => {
                                release_signing(db, token)?;
                                tracing::debug!(
                                    category = ?std::mem::discriminant(&error),
                                    "publication signing deferred"
                                );
                                Ok(false)
                            }
                        }
                    })
                    .await?;
            }
        }
        let due = self
            .with_store(operation, |store| retry_wait(&store.private))
            .await?;
        if due.is_none_or(|delay| !delay.is_zero()) {
            return Ok(signed);
        }
        let _slot = network
            .slot(RequestPriority::Interactive, operation)
            .await?;
        let cancellation = SocialCancellation::new();
        let attempt = self
            .with_store(operation, |store| {
                let attempt = claim_attempt(&mut store.private)?;
                if let Some(attempt) = &attempt {
                    store.active_publication = Some((attempt.token.clone(), cancellation.clone()));
                    if attempt.private_peer.is_none() {
                        store.notify_views();
                    }
                }
                Ok(attempt)
            })
            .await?;
        let Some(attempt) = attempt else {
            return Ok(signed);
        };
        let operation = operation.with_cancellation(&cancellation);
        let outcome = self
            .send_attempt(network, &signer, &attempt, &operation)
            .await;
        self.with_store_unchecked(|store| {
            store.active_publication.take();
            finish_attempt(&mut store.private, &attempt, outcome)?;
            if attempt.private_peer.is_none() {
                store.notify_views();
            } else if attempt.copy == 1 {
                store.notify_thread_replies();
            }
            Ok(())
        })
        .await?;
        Ok(true)
    }

    async fn send_attempt(
        &self,
        network: &Network,
        signer: &AccountSigner,
        attempt: &Attempt,
        operation: &Operation,
    ) -> AttemptOutcome {
        if let Some(peer) = attempt.private_peer {
            let owner = if attempt.copy == 1 {
                peer
            } else {
                signer.account
            };
            if crate::private_events::verify_wrap(&attempt.event, owner).is_err() {
                return AttemptOutcome::Rejected;
            }
            if self.ensure_blocks(operation).await.is_err() {
                return AttemptOutcome::Retry;
            }
            match self
                .with_store(operation, |store| {
                    crate::private_replies::allow(&store.moderation, peer)
                })
                .await
            {
                Ok(()) => {}
                Err(SocialError::ContentUnavailable) => return AttemptOutcome::Rejected,
                Err(_) => return AttemptOutcome::Retry,
            }
        } else if attempt.event.pubkey != signer.account {
            return AttemptOutcome::Rejected;
        }
        let Ok(url) = relay::canonical_url(&attempt.relay_url, self.options.allow_loopback_relay)
        else {
            return AttemptOutcome::Rejected;
        };
        let Ok(peer) = network.write_peer(&url, operation).await else {
            return AttemptOutcome::Retry;
        };
        if peer.connect(operation).await.is_err() {
            return AttemptOutcome::Retry;
        }
        let result = peer
            .send(&attempt.event, operation, async {
                if !self
                    .with_store(operation, |store| {
                        if let Some(peer) = attempt.private_peer {
                            crate::private_replies::allow(&store.moderation, peer)?;
                        }
                        attempt_is_active(&store.private, attempt)
                    })
                    .await?
                {
                    return Err(SocialError::Cancelled);
                }
                signer.authorize().await
            })
            .await;
        match result {
            SendOutcome::Accepted => AttemptOutcome::Accepted,
            SendOutcome::Rejected(message) if message.starts_with("duplicate:") => {
                let Ok(reader) = network.peer(&url, operation).await else {
                    return AttemptOutcome::Unknown;
                };
                match reader.fetch_exact(attempt.event.id, operation).await {
                    Ok(event) if event == attempt.event && event.verify().is_ok() => {
                        AttemptOutcome::Accepted
                    }
                    _ => AttemptOutcome::Unknown,
                }
            }
            SendOutcome::Rejected(message)
                if message.starts_with("rate-limited:") || message.starts_with("error:") =>
            {
                AttemptOutcome::Retry
            }
            SendOutcome::Rejected(_) => AttemptOutcome::Rejected,
            SendOutcome::Unacknowledged => AttemptOutcome::Unknown,
            SendOutcome::NotDispatched => AttemptOutcome::Retry,
        }
    }
}

#[cfg(test)]
mod tests {
    use nostr::event::SignEvent;
    use nostr::prelude::{Keys, Kind, Timestamp};
    use rstest::{fixture, rstest};

    use super::*;

    fn setup(db: &Connection) {
        db.execute(
            "CREATE TABLE signed_events(id TEXT PRIMARY KEY,event TEXT NOT NULL) WITHOUT ROWID",
            [],
        )
        .unwrap();
        migrate(db).unwrap();
        crate::identity::migrate(db).unwrap();
    }

    #[fixture]
    fn db() -> Connection {
        let db = Connection::open_in_memory().unwrap();
        setup(&db);
        db
    }

    fn note(keys: &Keys) -> UnsignedEvent {
        UnsignedEvent::new(
            keys.public_key(),
            Timestamp::now(),
            Kind::TextNote,
            [],
            "test",
        )
    }

    fn sign(db: &mut Connection, token: &str, keys: &Keys) -> Event {
        let unsigned = claim_signing(db, token).unwrap().unwrap();
        assert_eq!(
            required_status(db, token).unwrap().state,
            PublicationState::Signing
        );
        let event = keys.sign_event(unsigned).unwrap();
        assert_eq!(
            finish_signing(db, token, &event).unwrap().state,
            PublicationState::Signed
        );
        event
    }

    #[rstest]
    fn outbox_pages_whole_receipts_and_prioritizes_pending_work(db: Connection) {
        db.execute_batch(
            "WITH RECURSIVE seq(x) AS (VALUES(1) UNION ALL SELECT x+1 FROM seq WHERE x<322)
             INSERT INTO publications(token,request,unsigned_event,created_at,event_id)
               SELECT 'entry-'||x, '', '', x, 'signed-'||x FROM seq;
             INSERT INTO publication_relays(token,url,state)
               SELECT token,'wss://b.example','acknowledged' FROM publications;
             INSERT INTO publication_relays(token,url,state)
               SELECT token,'wss://a.example','acknowledged' FROM publications;
             UPDATE publication_relays SET local_pending=1 WHERE token='entry-1' AND url='wss://a.example';
             INSERT INTO publications(token,request,unsigned_event,created_at,signing_rejected)
               VALUES ('rejected','','',333,1);"
        ).unwrap();
        let outbox = read_receipts(&db, None).unwrap();
        assert_eq!(outbox.len(), 320);
        assert_eq!(outbox[0].token, "entry-1");
        assert!(outbox[0].local_cache_pending);
        assert_eq!(outbox[1].state, PublicationState::Rejected);
        assert!(outbox[1].relays.is_empty());
        assert_eq!(outbox[2].created_at, 322);
        let last = outbox.last().unwrap();
        assert_eq!(last.token, "entry-5");
        assert_eq!(last.relays.len(), 2);
        assert_eq!(last.relays[0].url, "wss://a.example");
        assert_eq!(last.state, PublicationState::Replicated);
        for receipt in [&outbox[0], &outbox[1], last] {
            assert_eq!(required_status(&db, &receipt.token).unwrap(), *receipt);
        }
        assert!(status(&db, "unseen").unwrap().is_none());
    }

    #[rstest]
    fn receipt_exhaustion_can_be_recovered_without_discarding_pending_work(mut db: Connection) {
        let keys = Keys::generate();
        let unsigned = note(&keys);
        let relays = ["wss://one.example".to_owned()];
        enqueue(&mut db, "pending", "private request", &unsigned, &relays).unwrap();
        db.execute(
            "WITH RECURSIVE seq(x) AS (VALUES(1) UNION ALL SELECT x+1 FROM seq WHERE x+1<?1)
             INSERT INTO publications(token,request,unsigned_event,created_at,cancelled)
             SELECT 'old-'||x,'fingerprint','',0,1 FROM seq",
            [MAX_RECEIPTS],
        )
        .unwrap();
        assert!(matches!(
            enqueue(&mut db, "replacement", "replacement", &unsigned, &relays),
            Err(SocialError::PrivateStorageFull)
        ));
        assert!(matches!(
            release_receipts(&mut db, &["pending".into()]),
            Err(SocialError::Busy)
        ));
        release_receipts(&mut db, &["old-1".into()]).unwrap();
        assert!(enqueue(&mut db, "replacement", "replacement", &unsigned, &relays).is_ok());
        let request: String = db
            .query_row(
                "SELECT request FROM publications WHERE token='pending'",
                [],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(request, fingerprint("private request"));
        assert_eq!(
            status_for_request(&db, "pending", "private request")
                .unwrap()
                .unwrap()
                .state,
            PublicationState::Queued
        );
    }

    #[rstest]
    fn cancellation_scrubs_signed_payload_for_an_unexposed_event(mut db: Connection) {
        let keys = Keys::generate();
        enqueue(
            &mut db,
            "cancel",
            "cancel",
            &note(&keys),
            &["wss://one.example".into()],
        )
        .unwrap();
        let signed = sign(&mut db, "cancel", &keys);
        cancel(&mut db, "cancel").unwrap();
        let saved: bool = db
            .query_row(
                "SELECT EXISTS(SELECT 1 FROM signed_events WHERE id=?1)",
                [signed.id.to_hex()],
                |row| row.get(0),
            )
            .unwrap();
        assert!(!saved);
        assert_eq!(
            status_for_request(&db, "cancel", "cancel")
                .unwrap()
                .unwrap()
                .state,
            PublicationState::Cancelled
        );
    }

    #[rstest]
    fn sqlite_page_exhaustion_preserves_durable_pending_operations(mut db: Connection) {
        let keys = Keys::generate();
        let relays = ["wss://one.example".to_owned()];
        enqueue(&mut db, "pending", "pending", &note(&keys), &relays).unwrap();
        let pages: u32 = db
            .pragma_query_value(None, "page_count", |row| row.get(0))
            .unwrap();
        db.pragma_update(None, "max_page_count", pages).unwrap();
        let mut oversized_for_remaining_pages = note(&keys);
        oversized_for_remaining_pages.content = "x".repeat(24 * 1024);
        assert!(matches!(
            enqueue(
                &mut db,
                "no-space",
                "no-space",
                &oversized_for_remaining_pages,
                &relays
            ),
            Err(SocialError::PrivateStorageFull)
        ));
        assert!(status(&db, "no-space").unwrap().is_none());
        assert_eq!(
            required_status(&db, "pending").unwrap().state,
            PublicationState::Queued
        );
    }

    #[test]
    fn retries_reuse_durable_bytes_and_keep_acknowledgements_across_restart() {
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("outbox.sqlite3");
        let mut db = Connection::open(&path).unwrap();
        setup(&db);
        let keys = Keys::generate();
        let relay_urls = ["wss://one.example".into(), "wss://two.example".into()];
        enqueue(&mut db, "token", "test", &note(&keys), &relay_urls).unwrap();
        assert_eq!(pending_signatures(&db).unwrap(), ["token"]);
        let event = sign(&mut db, "token", &keys);
        let first = claim_attempt(&mut db).unwrap().unwrap();
        assert_eq!(first.relay_url, relay_urls[0]);
        assert_eq!(first.event.as_json(), event.as_json());
        finish_attempt(&mut db, &first, AttemptOutcome::Accepted).unwrap();
        let interrupted = claim_attempt(&mut db).unwrap().unwrap();
        assert_eq!(interrupted.relay_url, relay_urls[1]);
        drop(db);

        let mut db = Connection::open(&path).unwrap();
        recover(&mut db).unwrap();
        let mut changed_time = note(&keys);
        changed_time.created_at = Timestamp::from(changed_time.created_at.as_secs() + 1);
        let status = enqueue(&mut db, "token", "test", &changed_time, &[]).unwrap();
        assert_eq!(status.event_id.as_deref(), Some(event.id.to_hex().as_str()));
        assert_eq!(status.state, PublicationState::PartiallyReplicated);
        assert_eq!(status.relays[0].state, RelayPublicationState::Acknowledged);
        assert_eq!(
            status.relays[1].state,
            RelayPublicationState::PossiblyPublished
        );
        let due = i64::try_from(status.relays[1].next_attempt_at.unwrap()).unwrap();
        assert!(claim_due_attempt(&mut db, due - 1).unwrap().is_none());
        let retry = claim_due_attempt(&mut db, due).unwrap().unwrap();
        assert_eq!(retry.number, 2);
        assert_eq!(retry.event.as_json(), interrupted.event.as_json());
        assert!(matches!(
            finish_attempt(&mut db, &interrupted, AttemptOutcome::Rejected),
            Err(SocialError::PublicationConflict)
        ));
        finish_attempt(&mut db, &retry, AttemptOutcome::Accepted).unwrap();
        assert_eq!(
            required_status(&db, "token").unwrap().state,
            PublicationState::Replicated
        );
        assert!(matches!(
            enqueue(&mut db, "token", "other", &changed_time, &relay_urls),
            Err(SocialError::PublicationConflict)
        ));
    }

    #[rstest]
    fn acknowledged_publication_retries_local_ingestion_with_backoff(mut db: Connection) {
        let keys = Keys::generate();
        let url = "wss://one.example";
        enqueue(&mut db, "local-ingest", "test", &note(&keys), &[url.into()]).unwrap();
        let event = sign(&mut db, "local-ingest", &keys);
        let attempt = claim_attempt(&mut db).unwrap().unwrap();
        finish_attempt(&mut db, &attempt, AttemptOutcome::Accepted).unwrap();

        let attempt_at = 1_700_000_000;
        db.execute(
            "UPDATE publication_relays SET local_due_at=?1 WHERE token='local-ingest'",
            [attempt_at],
        )
        .unwrap();
        let first = claim_local_ingestion_at(&mut db, attempt_at)
            .unwrap()
            .unwrap();
        assert_eq!(first.event, event);
        assert_eq!(first.relay_url, url);
        let status = required_status(&db, "local-ingest").unwrap();
        assert_eq!(status.state, PublicationState::Acknowledged);
        assert!(status.local_cache_pending);
        finish_local_ingestion_at(&db, &first, false, attempt_at).unwrap();
        let retry_at: i64 = db
            .query_row(
                "SELECT local_due_at FROM publication_relays WHERE token='local-ingest'",
                [],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(
            retry_at,
            time::shift(
                jiff::Timestamp::from_second(attempt_at).unwrap(),
                retry_delay(event.id, 1),
            )
            .as_second()
        );
        assert!(
            claim_local_ingestion_at(&mut db, retry_at - 1)
                .unwrap()
                .is_none()
        );

        let retry = claim_local_ingestion_at(&mut db, retry_at)
            .unwrap()
            .unwrap();
        assert_eq!(retry.attempts, 2);
        assert_eq!(retry.event.id, first.event.id);
        finish_local_ingestion_at(&db, &retry, true, retry_at).unwrap();
        assert!(
            !required_status(&db, "local-ingest")
                .unwrap()
                .local_cache_pending
        );
        assert!(
            db.query_row::<bool, _, _>(
                "SELECT local_pending=0 FROM publication_relays WHERE token='local-ingest'",
                [],
                |row| row.get(0),
            )
            .unwrap()
        );
        assert!(release_receipts(&mut db, &["local-ingest".into()]).is_ok());
    }

    #[rstest]
    fn event_replication_merges_distinct_relay_receipts_across_tokens(db: Connection) {
        let id = EventId::from_hex(&"22".repeat(32)).unwrap();
        db.execute(
            "INSERT INTO publications(token,request,unsigned_event,created_at,event_id)
             VALUES ('older','older','',1,?1), ('newer','newer','',2,?1)",
            [id.to_hex()],
        )
        .unwrap();
        db.execute_batch(
            "INSERT INTO publication_relays(token,url,state) VALUES
                ('older','wss://one.example','acknowledged'),
                ('newer','wss://one.example','pending'),
                ('newer','wss://two.example','pending');",
        )
        .unwrap();

        assert_eq!(
            states_for_events(&db, &[id]).unwrap().get(&id),
            Some(&PublicationState::PartiallyReplicated)
        );
        db.execute(
            "UPDATE publication_relays SET state='acknowledged' WHERE token='newer'",
            [],
        )
        .unwrap();
        assert_eq!(
            states_for_events(&db, &[id]).unwrap().get(&id),
            Some(&PublicationState::Replicated)
        );
    }

    #[rstest]
    fn event_replication_preserves_uncertain_cancelled_token(db: Connection) {
        let id = EventId::from_hex(&"23".repeat(32)).unwrap();
        db.execute(
            "INSERT INTO publications(token,request,unsigned_event,created_at,event_id,cancelled)
             VALUES ('cancelled','cancelled','',1,?1,1), ('active','active','',2,?1,0)",
            [id.to_hex()],
        )
        .unwrap();
        db.execute_batch(
            "INSERT INTO publication_relays(token,url,state,uncertain) VALUES
                ('cancelled','wss://one.example','publishing',0),
                ('active','wss://two.example','pending',0);",
        )
        .unwrap();

        assert_eq!(
            states_for_events(&db, &[id]).unwrap().get(&id),
            Some(&PublicationState::PossiblyPublished)
        );
    }

    #[rstest]
    fn cancel_keeps_uncertain_exposure_and_prevents_future_dispatch(mut db: Connection) {
        let keys = Keys::generate();
        let url = ["wss://one.example".into()];
        enqueue(&mut db, "token", "test", &note(&keys), &url).unwrap();
        sign(&mut db, "token", &keys);
        let attempt = claim_attempt(&mut db).unwrap().unwrap();
        assert!(attempt_is_active(&db, &attempt).unwrap());
        finish_attempt(&mut db, &attempt, AttemptOutcome::Unknown).unwrap();
        let due = required_status(&db, "token").unwrap().relays[0]
            .next_attempt_at
            .unwrap();
        let due = i64::try_from(due).unwrap();
        let retry = claim_due_attempt(&mut db, due).unwrap().unwrap();
        assert_eq!(
            cancel(&mut db, "token").unwrap().state,
            PublicationState::PossiblyPublished
        );
        assert!(!attempt_is_active(&db, &retry).unwrap());
        finish_attempt(&mut db, &retry, AttemptOutcome::Rejected).unwrap();
        let final_status = required_status(&db, "token").unwrap();
        assert!(final_status.cancelled);
        assert_eq!(final_status.state, PublicationState::PossiblyPublished);
        assert!(final_status.relays[0].uncertain);
        assert!(final_status.relays[0].next_attempt_at.is_none());
        assert!(claim_due_attempt(&mut db, due + 86_400).unwrap().is_none());
    }

    #[rstest]
    fn pending_identity_mutations_cannot_race_or_move_timestamps_backwards(mut db: Connection) {
        let keys = Keys::generate();
        let urls = ["wss://one.example".into()];
        let mut profile = UnsignedEvent::new(
            keys.public_key(),
            Timestamp::now(),
            Kind::Metadata,
            [],
            "{}",
        );
        enqueue(&mut db, "first", "profile", &profile, &urls).unwrap();
        claim_signing(&db, "first").unwrap().unwrap();
        release_signing(&db, "first").unwrap();
        assert!(pending_signatures(&db).unwrap().is_empty());
        assert!(claim_signing(&db, "first").unwrap().is_none());
        let original = profile.created_at;
        profile.created_at = Timestamp::from(original.as_secs() + 1);
        assert!(matches!(
            enqueue(&mut db, "second", "modified", &profile, &urls),
            Err(SocialError::IdentityConflict)
        ));
        assert_eq!(
            cancel(&mut db, "first").unwrap().state,
            PublicationState::Cancelled
        );
        enqueue(&mut db, "second", "modified", &profile, &urls).unwrap();
        profile.created_at = original;
        cancel(&mut db, "second").unwrap();
        assert!(matches!(
            enqueue(&mut db, "third", "older", &profile, &urls),
            Err(SocialError::IdentityConflict)
        ));
    }

    #[rstest]
    fn invalid_signer_result_is_terminal_and_retains_only_the_request_fingerprint(
        mut db: Connection,
    ) {
        let account = Keys::generate();
        let unrelated = Keys::generate();
        let unsigned = note(&account);
        enqueue(
            &mut db,
            "token",
            "test",
            &unsigned,
            &["wss://one.example".into()],
        )
        .unwrap();
        claim_signing(&db, "token").unwrap().unwrap();
        let substituted = unrelated.sign_event(note(&unrelated)).unwrap();
        assert!(matches!(
            finish_signing(&mut db, "token", &substituted),
            Err(SocialError::InvalidEvent)
        ));
        let status = reject_signing(&mut db, "token").unwrap();
        assert_eq!(status.state, PublicationState::Rejected);
        assert_eq!(status.relays[0].state, RelayPublicationState::Skipped);
        assert!(status.event_id.is_none());
        assert!(pending_signatures(&db).unwrap().is_empty());
        assert!(claim_attempt(&mut db).unwrap().is_none());
        let draft: String = db
            .query_row(
                "SELECT unsigned_event FROM publications WHERE token='token'",
                [],
                |row| row.get(0),
            )
            .unwrap();
        assert!(draft.is_empty());
        assert_eq!(
            status_for_request(&db, "token", "test")
                .unwrap()
                .unwrap()
                .state,
            PublicationState::Rejected
        );
    }
}
