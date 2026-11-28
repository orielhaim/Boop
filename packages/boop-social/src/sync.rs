use std::borrow::Cow;
use std::collections::HashSet;
use std::time::Duration;

use jiff::{SignedDuration, Timestamp as UtcTimestamp};
use negentropy::{Id, Negentropy, NegentropyStorageVector};
use nostr::filter::MatchEventOptions;
use nostr::prelude::{
    ClientMessage, Event, EventId, Filter, Kind, PublicKey, RelayMessage, SubscriptionId, Timestamp,
};
use rusqlite::{Connection, OptionalExtension};

use crate::host::parse_account;
use crate::protocol;
use crate::relay::{Frame, Peer};
use crate::runtime::Operation;
use crate::storage::private_error;
use crate::time;
use crate::{RequestPriority, SocialError, SocialSession};

pub(crate) const AUTHORS_PER_FILTER: usize = 32;
pub(crate) const HISTORY_STEP: SignedDuration = SignedDuration::from_hours(7 * 24);
const OVERLAP: SignedDuration = SignedDuration::from_mins(2);
const LIMIT: usize = 128;
const MAX_NEG_ITEMS: usize = 2048;
const MAX_RESPONSE_BYTES: usize = 4 * 1024 * 1024;
const MAX_RELAY_COVERAGE_SCOPES: i64 = 20_000;
const NEG_FRAME_LIMIT: u64 = 16_384;

#[derive(Clone, uniffi::Record)]
pub struct SyncQuery {
    pub authors: Vec<String>,
    pub kinds: Vec<u16>,
    pub since: u64,
    pub until: Option<u64>,
    pub relay_hints: Vec<String>,
    pub priority: RequestPriority,
}

impl SyncQuery {
    pub(crate) fn parse(&self) -> Result<(Vec<PublicKey>, Vec<Kind>, History), SocialError> {
        let now = time::now();
        let until = self
            .until
            .and_then(time::from_seconds)
            .map_or(now, |until| until.min(now));
        let since = time::from_seconds(self.since).ok_or(SocialError::InvalidConfiguration)?;
        if !(1..=96).contains(&self.authors.len())
            || self.kinds.len() > 24
            || self.relay_hints.len() > 16
            || since > until
        {
            return Err(SocialError::InvalidConfiguration);
        }
        let mut authors = self
            .authors
            .iter()
            .map(|key| parse_account(key))
            .collect::<Result<Vec<_>, _>>()?;
        authors.sort_unstable();
        authors.dedup();
        let mut kinds: Vec<Kind> = if self.kinds.is_empty() {
            protocol::supported_kinds().collect()
        } else {
            self.kinds.iter().copied().map(Kind::from).collect()
        };
        kinds.sort_unstable();
        kinds.dedup();
        for kind in &kinds {
            protocol::classify(*kind)?;
        }
        Ok((authors, kinds, History { since, until }))
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, uniffi::Enum)]
pub enum CoverageState {
    Complete,
    Partial,
    LimitTruncated,
    Unavailable,
    Interrupted,
    Uncommitted,
}

impl CoverageState {
    pub(crate) fn from_error(error: &SocialError) -> Self {
        match error {
            SocialError::PublicStorage
            | SocialError::CommitUnconfirmed
            | SocialError::PrivateStorage
            | SocialError::PrivateStorageFull => Self::Uncommitted,
            SocialError::Cancelled
            | SocialError::Deadline
            | SocialError::Unauthorized
            | SocialError::Retired => Self::Interrupted,
            _ => Self::Partial,
        }
    }
}

#[derive(Clone, Debug, uniffi::Record)]
pub struct Coverage {
    pub relay_url: String,
    pub scope: String,
    pub since: u64,
    pub until: u64,
    pub complete_through: Option<u64>,
    pub state: CoverageState,
    pub received: u32,
    pub previously_observed: u32,
    pub invalid: u32,
    pub used_negentropy: bool,
}

pub(crate) fn migrate(db: &Connection) -> Result<(), SocialError> {
    db.execute_batch(
        "CREATE TABLE relay_coverage (
           relay TEXT NOT NULL, scope TEXT NOT NULL, through INTEGER NOT NULL,
           PRIMARY KEY (relay, scope)
         ) WITHOUT ROWID;",
    )
    .map_err(private_error)
}

pub(crate) fn clear_coverage(db: &Connection) -> Result<(), SocialError> {
    db.execute("DELETE FROM relay_coverage", [])
        .map_err(private_error)?;
    Ok(())
}

pub(crate) fn migrate_progress(db: &Connection) -> Result<(), SocialError> {
    db.execute_batch(
        "ALTER TABLE relay_coverage ADD COLUMN next_since INTEGER;
         ALTER TABLE relay_coverage ADD COLUMN slice_seconds INTEGER;",
    )
    .map_err(private_error)?;
    let mut next = (String::new(), String::new());
    loop {
        let rows = db
            .prepare(
                "SELECT relay, scope FROM relay_coverage WHERE (relay, scope)>(?1,?2)
             AND (scope LIKE '{%' OR scope LIKE 'relay:{%') ORDER BY relay,scope LIMIT 64",
            )
            .map_err(private_error)?
            .query_map((&next.0, &next.1), |row| {
                Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))
            })
            .map_err(private_error)?
            .collect::<Result<Vec<_>, _>>()
            .map_err(private_error)?;
        if rows.is_empty() {
            break;
        }
        for (relay, scope) in rows {
            db.execute(
                "UPDATE relay_coverage SET scope=?3 WHERE relay=?1 AND scope=?2",
                (&relay, &scope, crate::publication::fingerprint(&scope)),
            )
            .map_err(private_error)?;
            next = (relay, scope);
        }
    }
    Ok(())
}

pub(crate) fn checkpoint(
    db: &Connection,
    relay: &str,
    scope: &str,
) -> Result<Option<u64>, SocialError> {
    db.query_row(
        "SELECT through FROM relay_coverage WHERE relay=?1 AND scope=?2",
        (relay, scope),
        |row| row.get::<_, i64>(0),
    )
    .optional()
    .map_err(private_error)
    .map(|time| time.and_then(|time| u64::try_from(time).ok()))
}

#[derive(Clone, Copy)]
struct Continuation {
    since: UtcTimestamp,
    width: SignedDuration,
}

fn read_progress(
    db: &Connection,
    relay: &str,
    scope: &str,
) -> Result<(Option<u64>, Option<Continuation>), SocialError> {
    let row: Option<(i64, Option<i64>, Option<i64>)> = db.query_row(
        "SELECT through,next_since,slice_seconds FROM relay_coverage WHERE relay=?1 AND scope=?2",
        (relay, scope), |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
    ).optional().map_err(private_error)?;
    Ok(row.map_or((None, None), |(through, since, width)| {
        let resume = since
            .and_then(|value| u64::try_from(value).ok())
            .and_then(time::from_seconds)
            .zip(width)
            .map(|(since, width)| Continuation {
                since,
                width: SignedDuration::from_secs(width),
            });
        (u64::try_from(through).ok(), resume)
    }))
}

fn save_progress(
    db: &Connection,
    relay: &str,
    scope: &str,
    through: Option<u64>,
    resume: Option<Continuation>,
    max_scopes: i64,
) -> Result<Option<i64>, SocialError> {
    db.query_row(
        "INSERT INTO relay_coverage(relay,scope,through,next_since,slice_seconds)
         SELECT ?1,?2,?3,?4,?5
         WHERE EXISTS (SELECT 1 FROM relay_coverage WHERE relay=?1 AND scope=?2)
            OR (SELECT count(*) FROM relay_coverage) < ?6
         ON CONFLICT(relay,scope) DO UPDATE SET through=max(through,excluded.through),
            next_since=excluded.next_since, slice_seconds=excluded.slice_seconds
         RETURNING through",
        (
            relay,
            scope,
            through.map_or(-1, |through| through as i64),
            resume.map(|next| next.since.as_second()),
            resume.map(|next| next.width.as_secs()),
            max_scopes,
        ),
        |row| row.get::<_, i64>(0),
    )
    .optional()
    .map_err(private_error)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn checkpoint_budget_preserves_existing_coverage_and_rejects_new_scopes() {
        let db = Connection::open_in_memory().unwrap();
        migrate(&db).unwrap();
        migrate_progress(&db).unwrap();

        assert_eq!(
            save_progress(&db, "wss://relay.example", "first", Some(10), None, 1).unwrap(),
            Some(10)
        );
        assert_eq!(
            save_progress(&db, "wss://relay.example", "second", Some(20), None, 1).unwrap(),
            None
        );
        assert_eq!(
            save_progress(&db, "wss://relay.example", "first", Some(30), None, 1).unwrap(),
            Some(30)
        );
        assert_eq!(
            checkpoint(&db, "wss://relay.example", "first").unwrap(),
            Some(30)
        );
        assert_eq!(
            checkpoint(&db, "wss://relay.example", "second").unwrap(),
            None
        );
    }
}

pub(crate) struct Response {
    pub(crate) events: Vec<Event>,
    pub(crate) state: CoverageState,
    pub(crate) invalid: u32,
    wire_bytes: usize,
}

impl Default for Response {
    fn default() -> Self {
        Self {
            events: Vec::new(),
            state: CoverageState::Partial,
            invalid: 0,
            wire_bytes: 0,
        }
    }
}

async fn close(peer: &Peer, id: &SubscriptionId) {
    if tokio::time::timeout(
        Duration::from_millis(250),
        peer.relay.unsubscribe(id).into_future(),
    )
    .await
    .is_err()
    {
        peer.relay.disconnect();
    }
}

use std::future::IntoFuture;

async fn req(peer: &Peer, filter: &Filter, max: usize, operation: &Operation) -> Response {
    req_many(peer, std::slice::from_ref(filter), max, operation).await
}

async fn req_many(peer: &Peer, filters: &[Filter], max: usize, operation: &Operation) -> Response {
    req_matching(peer, filters, max, operation, MatchEventOptions::default()).await
}

pub(crate) async fn req_matching(
    peer: &Peer,
    filters: &[Filter],
    max: usize,
    operation: &Operation,
    options: MatchEventOptions,
) -> Response {
    let id = SubscriptionId::generate();
    let mut receiver = peer.frames();
    let mut response = Response::default();
    let result = operation
        .wait(async {
            peer.relay
                .subscribe(filters.to_vec())
                .with_id(id.clone())
                .await
                .map_err(|_| SocialError::Relay)?;
            let mut seen = HashSet::new();
            let mut total = 0;
            loop {
                match receiver.recv().await {
                    Ok(Frame::Text(raw)) => match RelayMessage::from_json(raw.text.as_bytes()) {
                        Ok(RelayMessage::Event {
                            subscription_id,
                            event,
                        }) if *subscription_id == id => {
                            total += 1;
                            if protocol::validate(&event).is_err()
                                || !filters
                                    .iter()
                                    .any(|filter| filter.match_event(&event, options))
                            {
                                response.invalid += 1;
                            } else if seen.insert(event.id) {
                                if response.wire_bytes + raw.text.len() > MAX_RESPONSE_BYTES {
                                    return Ok(CoverageState::LimitTruncated);
                                }
                                response.wire_bytes += raw.text.len();
                                response.events.push(event.into_owned());
                            }
                            if total >= max {
                                return Ok(CoverageState::LimitTruncated);
                            }
                        }
                        Ok(RelayMessage::EndOfStoredEvents(subscription_id))
                            if *subscription_id == id =>
                        {
                            return Ok(if response.invalid == 0 {
                                CoverageState::Complete
                            } else {
                                CoverageState::Partial
                            });
                        }
                        Ok(RelayMessage::Closed {
                            subscription_id, ..
                        }) if *subscription_id == id => return Ok(CoverageState::Partial),
                        Err(_) => response.invalid = response.invalid.saturating_add(1),
                        _ => {}
                    },
                    Ok(Frame::Overflow) => return Ok(CoverageState::Interrupted),
                    Ok(Frame::Disconnected) => return Ok(CoverageState::Interrupted),
                    Err(_) => return Ok(CoverageState::Partial),
                }
            }
        })
        .await;
    close(peer, &id).await;
    response.state = result.unwrap_or_else(|error| CoverageState::from_error(&error));
    response
}

async fn negotiate(
    peer: &Peer,
    filter: &Filter,
    items: Vec<(EventId, Timestamp)>,
    operation: &Operation,
) -> Result<HashSet<EventId>, SocialError> {
    let mut storage = NegentropyStorageVector::with_capacity(items.len());
    for (id, time) in items {
        storage
            .insert(time.as_secs(), Id::from_byte_array(id.to_bytes()))
            .map_err(|_| SocialError::PublicStorage)?;
    }
    storage.seal().map_err(|_| SocialError::PublicStorage)?;
    let mut negentropy =
        Negentropy::borrowed(&storage, NEG_FRAME_LIMIT).map_err(|_| SocialError::Runtime)?;
    let initial = negentropy.initiate().map_err(|_| SocialError::Runtime)?;
    let id = SubscriptionId::generate();
    let mut stream = peer.frames();
    let result = operation
        .wait(async {
            let initial_message = faster_hex::hex_string(&initial);
            peer.relay
                .send_msg(ClientMessage::NegOpen {
                    subscription_id: Cow::Borrowed(&id),
                    filter: Cow::Borrowed(filter),
                    initial_message: Cow::Borrowed(&initial_message),
                })
                .await
                .map_err(|_| SocialError::Relay)?;
            let mut missing = HashSet::new();
            for _ in 0..32 {
                let timeout = if missing.is_empty() { 900 } else { 1500 };
                let raw = tokio::time::timeout(Duration::from_millis(timeout), async {
                    loop {
                        match stream.recv().await.map_err(|_| SocialError::Relay)? {
                            Frame::Text(raw) => {
                                match RelayMessage::from_json(raw.text.as_bytes()) {
                                    Ok(RelayMessage::NegMsg {
                                        subscription_id,
                                        message,
                                    }) if *subscription_id == id => break Ok(message.into_owned()),
                                    Ok(RelayMessage::NegErr {
                                        subscription_id, ..
                                    }) if *subscription_id == id => break Err(SocialError::Relay),
                                    _ => {}
                                }
                            }
                            Frame::Overflow => break Err(SocialError::Relay),
                            Frame::Disconnected => break Err(SocialError::Relay),
                        }
                    }
                })
                .await
                .map_err(|_| SocialError::Relay)??;
                if raw.len() % 2 != 0 || raw.len() > 2 * NEG_FRAME_LIMIT as usize {
                    return Err(SocialError::Relay);
                }
                let mut bytes = vec![0; raw.len() / 2];
                faster_hex::hex_decode(raw.as_bytes(), &mut bytes)
                    .map_err(|_| SocialError::Relay)?;
                let mut local = Vec::new();
                let mut remote = Vec::new();
                let next = negentropy
                    .reconcile_with_ids(&bytes, &mut local, &mut remote)
                    .map_err(|_| SocialError::Relay)?;
                missing.extend(
                    remote
                        .into_iter()
                        .map(|id| EventId::from_byte_array(id.to_bytes())),
                );
                if missing.len() > MAX_NEG_ITEMS {
                    return Err(SocialError::Relay);
                }
                let Some(next) = next else {
                    return Ok(missing);
                };
                let message = faster_hex::hex_string(&next);
                peer.relay
                    .send_msg(ClientMessage::NegMsg {
                        subscription_id: Cow::Borrowed(&id),
                        message: Cow::Borrowed(&message),
                    })
                    .await
                    .map_err(|_| SocialError::Relay)?;
            }
            Err(SocialError::Relay)
        })
        .await;
    let _ = tokio::time::timeout(
        Duration::from_millis(250),
        peer.relay.send_msg(ClientMessage::NegClose {
            subscription_id: Cow::Borrowed(&id),
        }),
    )
    .await;
    result
}

async fn download(
    peer: &Peer,
    scope: &Filter,
    ids: HashSet<EventId>,
    operation: &Operation,
) -> Response {
    let mut response = Response {
        state: CoverageState::Complete,
        ..Response::default()
    };
    let mut ids: Vec<_> = ids.into_iter().collect();
    ids.sort_unstable();
    for batch in ids.chunks(64) {
        let result = req(
            peer,
            &Filter::new().ids(batch.iter().copied()),
            LIMIT,
            operation,
        )
        .await;
        response.invalid += result.invalid;
        if response.wire_bytes + result.wire_bytes > MAX_RESPONSE_BYTES {
            response.state = CoverageState::LimitTruncated;
            break;
        }
        response.wire_bytes += result.wire_bytes;
        let state = if result.state == CoverageState::Complete && result.events.len() != batch.len()
        {
            CoverageState::Partial
        } else {
            result.state
        };
        response
            .events
            .extend(result.events.into_iter().filter(|event| {
                let matches = scope.match_event(event, MatchEventOptions::default());
                if !matches {
                    response.invalid += 1;
                }
                matches
            }));
        if state != CoverageState::Complete || response.invalid != 0 {
            response.state = if state == CoverageState::Complete {
                CoverageState::Partial
            } else {
                state
            };
            break;
        }
    }
    response
}

#[derive(Clone, Copy, PartialEq, Eq)]
pub(crate) struct History {
    pub(crate) since: UtcTimestamp,
    pub(crate) until: UtcTimestamp,
}

pub(crate) struct Scope {
    pub(crate) filter: Filter,
    pub(crate) range: History,
    pub(crate) relay_specific: bool,
    name: Option<&'static str>,
}

impl Scope {
    pub(crate) fn new(filter: Filter, range: History) -> Self {
        Self {
            filter,
            range,
            relay_specific: false,
            name: None,
        }
    }
    pub(crate) fn named(mut self, name: &'static str) -> Self {
        self.name = Some(name);
        self
    }

    fn key(&self) -> String {
        if let Some(name) = self.name {
            return name.to_owned();
        }
        let filter = self
            .filter
            .clone()
            .since(time::to_nostr(self.range.since))
            .as_json();
        if self.relay_specific {
            crate::publication::fingerprint(&format!("relay:{filter}"))
        } else {
            crate::publication::fingerprint(&filter)
        }
    }
}

pub(crate) async fn history(
    session: &SocialSession,
    peer: &Peer,
    relay_url: &str,
    scope: &Scope,
    operation: &Operation,
) -> Result<Vec<Coverage>, SocialError> {
    let key = scope.key();
    let ((previous, resume), cache_epoch) = session.with_store(operation, |store| {
        Ok((
            read_progress(&store.private, relay_url, &key)?,
            store.cache_epoch,
        ))
    })?;
    let resume = resume.filter(|resume| resume.since <= scope.range.until);
    let mut since = resume
        .map(|resume| resume.since.max(scope.range.since))
        .or_else(|| {
            previous.and_then(time::from_seconds).map(|through| {
                time::shift(through.min(scope.range.until), -OVERLAP).max(scope.range.since)
            })
        })
        .unwrap_or(scope.range.since);
    let mut width = resume.map_or(HISTORY_STEP, |resume| resume.width);
    let mut complete_through = previous;
    let mut reports = Vec::new();
    for _ in 0..8 {
        let until = time::shift(since, width).min(scope.range.until);
        let filter = scope
            .filter
            .clone()
            .since(time::to_nostr(since))
            .until(time::to_nostr(until));
        let local = session.with_store(operation, |store| {
            store.public()?.reconcile_items_from(
                &filter,
                MAX_NEG_ITEMS as i32,
                scope.relay_specific.then_some(relay_url),
            )
        })?;
        let (response, negotiated) = match local {
            Some(items) => match negotiate(peer, &filter, items, operation).await {
                Ok(ids) => (download(peer, &filter, ids, operation).await, true),
                Err(_) => (
                    req(peer, &filter.clone().limit(LIMIT), LIMIT, operation).await,
                    false,
                ),
            },
            None => (
                req(peer, &filter.limit(LIMIT), LIMIT, operation).await,
                false,
            ),
        };
        let mut report = Coverage {
            relay_url: relay_url.to_owned(),
            scope: key.clone(),
            since: time::to_nostr(since).as_secs(),
            until: time::to_nostr(until).as_secs(),
            state: response.state,
            complete_through,
            received: 0,
            previously_observed: 0,
            invalid: response.invalid,
            used_negentropy: negotiated,
        };
        for event in response.events {
            match session.commit_from(event, Some(relay_url), operation).await {
                Ok((_, true)) => report.previously_observed += 1,
                Ok((_, false)) => report.received += 1,
                Err(error) => {
                    report.state = CoverageState::from_error(&error);
                    break;
                }
            }
        }
        let resume = match report.state {
            CoverageState::Complete if until < scope.range.until => Some(Continuation {
                since: time::shift(until, time::SECOND),
                width: if width.is_zero() {
                    time::SECOND
                } else {
                    (width * 2).min(HISTORY_STEP)
                },
            }),
            CoverageState::LimitTruncated => Some(Continuation {
                since,
                width: SignedDuration::from_secs((until - since).as_secs() / 2),
            }),
            _ => None,
        };
        let complete = report.state == CoverageState::Complete;
        if complete || report.state == CoverageState::LimitTruncated {
            match session.with_store(operation, |store| {
                if store.cache_epoch != cache_epoch {
                    return Err(SocialError::CommitUnconfirmed);
                }
                save_progress(
                    &store.private,
                    relay_url,
                    &key,
                    complete.then_some(report.until),
                    resume,
                    MAX_RELAY_COVERAGE_SCOPES,
                )
            }) {
                Ok(Some(through)) => {
                    complete_through = u64::try_from(through).ok();
                    report.complete_through = complete_through;
                }
                Ok(None) => {
                    // Keep existing checkpoints intact; report incomplete coverage when the
                    // account has reached its bounded checkpoint budget.
                    report.state = CoverageState::Partial;
                    report.complete_through = complete_through;
                }
                Err(error) => {
                    report.state = CoverageState::from_error(&error);
                    report.complete_through = None;
                }
            }
        }
        let state = report.state;
        reports.push(report);
        if !matches!(
            state,
            CoverageState::Complete | CoverageState::LimitTruncated
        ) || (state == CoverageState::LimitTruncated && since == until)
        {
            break;
        }
        let Some(next) = resume else { break };
        since = next.since;
        width = next.width;
    }
    Ok(reports)
}

pub(crate) async fn discover(
    session: &SocialSession,
    peer: &Peer,
    authors: Vec<PublicKey>,
    operation: &Operation,
) -> Result<(), SocialError> {
    let filter = Filter::new()
        .authors(authors)
        .kind(Kind::RelayList)
        .limit(LIMIT);
    let response = req(peer, &filter, LIMIT, operation).await;
    for event in response.events {
        session.commit_event(event, operation).await?;
    }
    if response.state == CoverageState::Complete {
        Ok(())
    } else {
        Err(SocialError::Relay)
    }
}

pub(crate) async fn identity_snapshot(
    session: &SocialSession,
    peer: &Peer,
    filter: Filter,
    operation: &Operation,
) -> Result<Option<Event>, SocialError> {
    let response = req(peer, &filter.limit(LIMIT), LIMIT, operation).await;
    let mut latest = None;
    for event in response.events {
        session.commit_event(event.clone(), operation).await?;
        if latest
            .as_ref()
            .is_none_or(|previous| protocol::wins(&event, previous))
        {
            latest = Some(event);
        }
    }
    if response.state == CoverageState::Complete {
        Ok(latest)
    } else {
        Err(SocialError::IdentityUnavailable)
    }
}

pub(crate) async fn live(
    session: &SocialSession,
    peer: &Peer,
    relay_url: &str,
    scope: &Scope,
    since: &mut UtcTimestamp,
    operation: &Operation,
) -> Result<(), SocialError> {
    let filter = scope
        .filter
        .clone()
        .since(time::to_nostr(
            time::shift(*since, -OVERLAP).max(scope.range.since),
        ))
        .limit(LIMIT);
    live_filters(session, peer, relay_url, &[filter], since, operation).await
}

pub(crate) async fn live_filters(
    session: &SocialSession,
    peer: &Peer,
    relay_url: &str,
    filters: &[Filter],
    since: &mut UtcTimestamp,
    operation: &Operation,
) -> Result<(), SocialError> {
    let id = SubscriptionId::generate();
    let mut receiver = peer.frames();
    let result = operation
        .wait(async {
            peer.relay
                .subscribe(filters.to_vec())
                .with_id(id.clone())
                .await
                .map_err(|_| SocialError::Relay)?;
            loop {
                match receiver.recv().await.map_err(|_| SocialError::Relay)? {
                    Frame::Text(raw) => match RelayMessage::from_json(raw.text.as_bytes()) {
                        Ok(RelayMessage::Event {
                            subscription_id,
                            event,
                        }) if *subscription_id == id
                            && filters.iter().any(|filter| {
                                filter.match_event(&event, MatchEventOptions::default())
                            })
                            && protocol::validate(&event).is_ok() =>
                        {
                            let now = time::now();
                            let timestamp = time::from_seconds(event.created_at.as_secs())
                                .map_or(now, |at| at.min(now));
                            session
                                .commit_from(
                                    event.into_owned(),
                                    Some(relay_url),
                                    &operation.limited_to(session.options.deadline()),
                                )
                                .await?;
                            *since = (*since).max(timestamp);
                        }
                        Ok(RelayMessage::Closed {
                            subscription_id, ..
                        }) if *subscription_id == id => return Err(SocialError::Relay),
                        _ => {}
                    },
                    Frame::Overflow => return Err(SocialError::Relay),
                    Frame::Disconnected => return Err(SocialError::Relay),
                }
            }
        })
        .await;
    close(peer, &id).await;
    result
}

pub(crate) async fn related(
    session: &SocialSession,
    peer: &Peer,
    relay_url: &str,
    filters: &[Filter],
    operation: &Operation,
) -> Result<CoverageState, SocialError> {
    let filters: Vec<_> = filters
        .iter()
        .map(|filter| {
            filter
                .clone()
                .limit(filter.limit.unwrap_or(LIMIT).min(LIMIT))
        })
        .collect();
    let response = req_many(peer, &filters, LIMIT, operation).await;
    for event in response.events {
        session
            .commit_from(event, Some(relay_url), operation)
            .await?;
    }
    Ok(response.state)
}

pub(crate) fn unavailable(relay_url: String, scope: &Scope) -> Coverage {
    Coverage {
        relay_url,
        scope: scope.key(),
        since: time::to_nostr(scope.range.since).as_secs(),
        until: time::to_nostr(scope.range.until).as_secs(),
        complete_through: None,
        state: CoverageState::Unavailable,
        received: 0,
        previously_observed: 0,
        invalid: 0,
        used_negentropy: false,
    }
}

pub(crate) fn incomplete(relay_url: String, scope: &Scope, error: &SocialError) -> Coverage {
    Coverage {
        state: CoverageState::from_error(error),
        ..unavailable(relay_url, scope)
    }
}
