use std::borrow::Cow;
use std::collections::{HashMap, HashSet};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use crate::SocialCancellation;
use crate::relay::Network;
use futures::StreamExt;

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
use crate::storage::{AccountStore, private_error};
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
        let until = match self.until {
            Some(until) => time::from_seconds(until)
                .ok_or(SocialError::InvalidConfiguration)?
                .min(now),
            None => now,
        };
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

#[derive(Clone, Copy, Debug, PartialEq, Eq, uniffi::Enum, serde::Serialize)]
#[serde(rename_all = "snake_case")]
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

#[derive(Clone, Debug, uniffi::Record, serde::Serialize)]
pub struct RelayReadCoverage {
    pub relay_url: String,
    pub state: CoverageState,
}

pub(crate) fn migrate(db: &Connection) -> Result<(), SocialError> {
    db.execute_batch(
        "CREATE TABLE relay_coverage (
           relay TEXT NOT NULL, scope TEXT NOT NULL, through INTEGER NOT NULL,
           next_since INTEGER, slice_seconds INTEGER, coverage_since INTEGER,
           PRIMARY KEY (relay, scope)
         ) WITHOUT ROWID;",
    )
    .map_err(private_error)?;
    migrate_retention(db)
}

pub(crate) fn migrate_retention(db: &Connection) -> Result<(), SocialError> {
    db.execute_batch(
        "ALTER TABLE relay_coverage ADD COLUMN last_used INTEGER NOT NULL DEFAULT 0;
         CREATE INDEX relay_coverage_lru ON relay_coverage (
             (scope IN ('notifications:p','notifications:P','notifications:own-posts')), last_used
         );",
    )
    .map_err(private_error)
}

pub(crate) fn clear_coverage(db: &Connection) -> Result<(), SocialError> {
    db.execute("DELETE FROM relay_coverage", [])
        .map_err(private_error)?;
    Ok(())
}

/// A checkpoint records relay history coverage, while relay provenance is
/// stored on public events. Keep unscoped checkpoints only when their full
/// interval remains in the retained cache; selected-relay reconciliation
/// depends on provenance and must always be rebuilt. Notification checkpoints
/// remain valid because their events were materialized into private state.
pub(crate) fn clear_pruned_coverage(
    db: &Connection,
    retain_since: UtcTimestamp,
) -> Result<(), SocialError> {
    let retain_since = retain_since.as_second();
    db.execute(
        "DELETE FROM relay_coverage
         WHERE scope NOT IN (
             'notifications:p',
             'notifications:P',
             'notifications:own-posts'
         )
           AND (scope LIKE 'relay:window:%' OR coverage_since IS NULL OR coverage_since<?1
                OR (next_since IS NOT NULL AND next_since<?1))",
        [retain_since],
    )
    .map_err(private_error)?;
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

#[derive(Clone, Copy, Default)]
struct StoredProgress {
    through: Option<u64>,
    resume: Option<Continuation>,
    coverage_since: Option<UtcTimestamp>,
}

#[derive(Clone, Copy)]
struct PreparedProgress {
    through: Option<u64>,
    resume: Option<Continuation>,
    coverage_since: UtcTimestamp,
}

struct ProgressUpdate {
    through: Option<u64>,
    resume: Option<Continuation>,
    coverage_since: UtcTimestamp,
    clear_resume: Option<Continuation>,
    max_scopes: i64,
}

type CheckpointKey = (String, String);
type ActiveCheckpoints = Arc<Mutex<HashMap<CheckpointKey, usize>>>;

#[derive(Default)]
pub(crate) struct Checkpoints(ActiveCheckpoints);

struct CheckpointLease {
    active: ActiveCheckpoints,
    key: CheckpointKey,
}

impl Checkpoints {
    fn lease(&self, relay: &str, scope: &str) -> CheckpointLease {
        let key = (relay.to_owned(), scope.to_owned());
        *self.0.lock().unwrap().entry(key.clone()).or_default() += 1;
        CheckpointLease {
            active: self.0.clone(),
            key,
        }
    }
}

impl Drop for CheckpointLease {
    fn drop(&mut self) {
        let mut active = self.active.lock().unwrap();
        let count = active.get_mut(&self.key).unwrap();
        *count -= 1;
        if *count == 0 {
            active.remove(&self.key);
        }
    }
}

type ProgressRow = (i64, Option<UtcTimestamp>, Option<i64>, Option<UtcTimestamp>);

fn read_progress(db: &Connection, relay: &str, scope: &str) -> Result<StoredProgress, SocialError> {
    let row: Option<ProgressRow> = db
        .query_row(
            "SELECT through,next_since,slice_seconds,coverage_since
         FROM relay_coverage WHERE relay=?1 AND scope=?2",
            (relay, scope),
            |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?)),
        )
        .optional()
        .map_err(private_error)?;
    Ok(row.map_or(
        StoredProgress::default(),
        |(through, since, width, coverage_since)| {
            let resume = since
                .filter(|at| *at >= UtcTimestamp::UNIX_EPOCH)
                .zip(width)
                .map(|(since, width)| Continuation {
                    since,
                    width: SignedDuration::from_secs(width),
                });
            StoredProgress {
                through: u64::try_from(through).ok(),
                resume,
                coverage_since: coverage_since.filter(|at| *at >= UtcTimestamp::UNIX_EPOCH),
            }
        },
    ))
}

fn prepare_progress(
    db: &Connection,
    relay: &str,
    scope: &str,
    requested_since: UtcTimestamp,
    stable: bool,
) -> Result<PreparedProgress, SocialError> {
    db.execute(
        "UPDATE relay_coverage SET last_used=?3 WHERE relay=?1 AND scope=?2",
        (relay, scope, UtcTimestamp::now().as_microsecond()),
    )
    .map_err(private_error)?;
    let stored = read_progress(db, relay, scope)?;
    let mut through = stored.through;
    let mut resume = stored.resume;
    let stored_since = stored.coverage_since;
    let mut coverage_since = stored_since.unwrap_or(requested_since);
    if stored_since.is_none() {
        db.execute(
            "UPDATE relay_coverage SET coverage_since=?3
             WHERE relay=?1 AND scope=?2 AND coverage_since IS NULL",
            (relay, scope, requested_since.as_second()),
        )
        .map_err(private_error)?;
    }
    if stable && stored_since.is_some() && requested_since < coverage_since {
        // Expanding the history backward creates a gap before the old frontier.
        // Rebuild this stable scope from the earlier bound before advancing it.
        db.execute(
            "UPDATE relay_coverage SET through=-1,next_since=NULL,slice_seconds=NULL,
                 coverage_since=?3 WHERE relay=?1 AND scope=?2",
            (relay, scope, requested_since.as_second()),
        )
        .map_err(private_error)?;
        through = None;
        resume = None;
        coverage_since = requested_since;
    } else if stable
        && requested_since > coverage_since
        && through
            .is_none_or(|through| through.saturating_add(1) < requested_since.as_second() as u64)
    {
        // Move the baseline only when the saved frontier leaves a gap. When
        // the frontier already covers the newer start, keep the older proof.
        coverage_since = requested_since;
        db.execute(
            "UPDATE relay_coverage SET through=-1,next_since=NULL,slice_seconds=NULL,
                 coverage_since=?3 WHERE relay=?1 AND scope=?2",
            (relay, scope, requested_since.as_second()),
        )
        .map_err(private_error)?;
        through = None;
        resume = None;
    }
    Ok(PreparedProgress {
        through,
        resume,
        coverage_since,
    })
}

fn save_checkpoint(
    db: &Connection,
    relay: &str,
    scope: &str,
    update: ProgressUpdate,
    checkpoints: &Checkpoints,
) -> Result<Option<i64>, SocialError> {
    let transaction = db.unchecked_transaction().map_err(private_error)?;
    let exists = transaction
        .query_row(
            "SELECT EXISTS (SELECT 1 FROM relay_coverage WHERE relay=?1 AND scope=?2)",
            (relay, scope),
            |row| row.get::<_, bool>(0),
        )
        .map_err(private_error)?;
    if !exists {
        let durable = matches!(
            scope,
            "notifications:p" | "notifications:P" | "notifications:own-posts"
        );
        let count = transaction
            .query_row(
                "SELECT count(*) FROM relay_coverage
             WHERE (scope IN ('notifications:p','notifications:P','notifications:own-posts'))=?1",
                [durable],
                |row| row.get::<_, i64>(0),
            )
            .map_err(private_error)?;
        if count >= update.max_scopes {
            let active = checkpoints.0.lock().unwrap();
            let mut candidates = transaction
                .prepare(
                    "SELECT relay,scope FROM relay_coverage
                 WHERE (scope IN ('notifications:p','notifications:P','notifications:own-posts'))=?1
                 ORDER BY last_used LIMIT ?2",
                )
                .map_err(private_error)?;
            let mut excess = count - update.max_scopes + 1;
            let candidates = candidates
                .query_map((durable, active.len() as i64 + excess), |row| {
                    Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))
                })
                .map_err(private_error)?
                .collect::<rusqlite::Result<Vec<_>>>()
                .map_err(private_error)?;
            for candidate in candidates {
                if !active.contains_key(&candidate) {
                    transaction
                        .execute(
                            "DELETE FROM relay_coverage WHERE relay=?1 AND scope=?2",
                            candidate,
                        )
                        .map_err(private_error)?;
                    excess -= 1;
                    if excess == 0 {
                        break;
                    }
                }
            }
            if excess != 0 {
                return Ok(None);
            }
        }
    }
    let result = transaction.query_row(
        "INSERT INTO relay_coverage(relay,scope,through,next_since,slice_seconds,coverage_since,last_used)
         VALUES (?1,?2,?3,?4,?5,?6,?7)
         ON CONFLICT(relay,scope) DO UPDATE SET through=max(through,excluded.through),
            next_since=CASE
                WHEN ?8 IS NOT NULL AND next_since=?8 AND slice_seconds<=?9 THEN NULL
                WHEN excluded.next_since IS NOT NULL
                 AND (next_since IS NULL OR excluded.next_since>next_since
                      OR (excluded.next_since=next_since AND excluded.slice_seconds<slice_seconds))
                    THEN excluded.next_since
                WHEN excluded.next_since IS NULL AND excluded.through>through THEN NULL
                ELSE next_since END,
            slice_seconds=CASE
                WHEN ?8 IS NOT NULL AND next_since=?8 AND slice_seconds<=?9 THEN NULL
                WHEN excluded.next_since IS NOT NULL
                 AND (next_since IS NULL OR excluded.next_since>next_since
                      OR (excluded.next_since=next_since AND excluded.slice_seconds<slice_seconds))
                    THEN excluded.slice_seconds
                WHEN excluded.next_since IS NULL AND excluded.through>through THEN NULL
                ELSE slice_seconds END,
            coverage_since=excluded.coverage_since, last_used=excluded.last_used
         WHERE relay_coverage.coverage_since IS excluded.coverage_since
         RETURNING through",
        (
            relay,
            scope,
            update.through.map_or(-1, |through| through as i64),
            update.resume.map(|next| next.since.as_second()),
            update.resume.map(|next| next.width.as_secs()),
            update.coverage_since.as_second(),
            UtcTimestamp::now().as_microsecond(),
            update.clear_resume.map(|next| next.since.as_second()),
            update.clear_resume.map(|next| next.width.as_secs()),
        ),
        |row| row.get::<_, i64>(0),
    )
    .optional()
    .map_err(private_error)?;
    transaction.commit().map_err(private_error)?;
    Ok(result)
}

fn narrower_continuation(since: UtcTimestamp, until: UtcTimestamp) -> Option<Continuation> {
    let distance = (until - since).as_secs();
    (distance > 0).then_some(Continuation {
        since,
        width: SignedDuration::from_secs((distance - 1) / 2),
    })
}

#[uniffi::export]
impl SocialSession {
    pub async fn synchronize(
        self: Arc<Self>,
        query: SyncQuery,
        cancellation: Arc<SocialCancellation>,
    ) -> Result<Vec<Coverage>, SocialError> {
        self.run(cancellation, |session, operation, network| async move {
            let scopes = session.scopes(&query, &operation, &network).await?;
            let work = operation.reserve(std::time::Duration::from_millis(25));
            let reports = futures::stream::iter(scopes)
                .map(|(url, scope)| {
                    let network = &network;
                    let operation = &work;
                    let session = &session;
                    async move {
                        let setup = async {
                            let slot = network.slot(query.priority, operation).await?;
                            let peer = network.peer(&url, operation).await?;
                            peer.connect(operation).await?;
                            Ok::<_, SocialError>((slot, peer))
                        }
                        .await;
                        let (_slot, peer) = match setup {
                            Ok(connected) => connected,
                            Err(SocialError::Relay | SocialError::UnsafeRelay) => {
                                return (None, vec![unavailable(url, &scope)]);
                            }
                            Err(error) => return (None, vec![incomplete(url, &scope, &error)]),
                        };
                        history(session, &peer, &url, &scope, operation)
                            .await
                            .map(|(epoch, reports)| (Some(epoch), reports))
                            .unwrap_or_else(|error| (None, vec![incomplete(url, &scope, &error)]))
                    }
                })
                .buffered(6)
                .collect::<Vec<_>>()
                .await;
            let current = session
                .with_store(&operation, |store| Ok(store.cache_epoch()))
                .await?;
            Ok(reports
                .into_iter()
                .flat_map(|(epoch, reports)| {
                    reports.into_iter().map(move |mut report| {
                        if epoch.is_some_and(|epoch| epoch != current) {
                            report.state = crate::CoverageState::Uncommitted;
                            report.complete_through = None;
                        }
                        report
                    })
                })
                .collect())
        })
        .await
    }

    pub async fn subscribe_live(
        self: Arc<Self>,
        query: SyncQuery,
        cancellation: Arc<SocialCancellation>,
    ) -> Result<(), SocialError> {
        if query.until.is_some() {
            return Err(SocialError::InvalidConfiguration);
        }
        self.run_with_budget(
            cancellation,
            None,
            |session, operation, network| async move {
                let connection_budget = session.options.deadline();
                let scopes = session
                    .scopes(&query, &operation.limited_to(connection_budget), &network)
                    .await?;
                let operation = operation.child();
                let concurrency = scopes.len().max(1);
                let mut reports = futures::stream::iter(scopes)
                    .map(|(url, scope)| {
                        let network = &network;
                        let operation = &operation;
                        let session = &session;
                        async move {
                            let mut since = scope.range.since;
                            let mut retry = std::time::Duration::from_secs(1);
                            loop {
                                let result = async {
                                    let _slot = network.live_slot(operation).await?;
                                    let setup = operation.limited_to(connection_budget);
                                    let peer = network.peer(&url, &setup).await?;
                                    peer.connect(&setup).await?;
                                    let lease =
                                        operation.limited_to(std::time::Duration::from_secs(10));
                                    live(session, &peer, &url, &scope, &mut since, &lease).await
                                }
                                .await;
                                match result {
                                    Err(
                                        SocialError::Relay
                                        | SocialError::Busy
                                        | SocialError::Deadline
                                        | SocialError::CommitUnconfirmed,
                                    ) => {
                                        operation
                                            .wait(async {
                                                tokio::time::sleep(retry).await;
                                                Ok(())
                                            })
                                            .await?;
                                        retry = (retry * 2).min(std::time::Duration::from_secs(30));
                                    }
                                    Ok(()) => retry = std::time::Duration::from_secs(1),
                                    result => return result,
                                }
                            }
                        }
                    })
                    .buffer_unordered(concurrency);
                while let Some(result) = reports.next().await {
                    if let Err(error) = result {
                        operation.policy_token().cancel();
                        // Keep polling subscribed siblings until they send CLOSE.
                        while reports.next().await.is_some() {}
                        return Err(error);
                    }
                }
                Ok(())
            },
        )
        .await
    }
}

impl SocialSession {
    async fn scopes(
        &self,
        query: &SyncQuery,
        operation: &Operation,
        network: &Network,
    ) -> Result<Vec<(String, Scope)>, SocialError> {
        let (authors, kinds, range) = query.parse()?;
        let routes = self
            .discover_routes(network, &authors, operation, |routing| {
                let authors = &authors;
                async move {
                    let routes = routing
                        .read_routes(
                            authors,
                            &query.relay_hints,
                            self.options.allow_loopback_relay,
                        )
                        .await?;
                    let routed: HashSet<_> = routes.values().flatten().copied().collect();
                    Ok(authors
                        .iter()
                        .all(|author| routed.contains(author))
                        .then_some(routes))
                }
            })
            .await?
            .ok_or(SocialError::Relay)?;
        Ok(routes
            .into_iter()
            .flat_map(|(url, authors)| {
                authors
                    .chunks(AUTHORS_PER_FILTER)
                    .map(|authors| {
                        (
                            url.clone(),
                            Scope::new(
                                nostr::prelude::Filter::new()
                                    .authors(authors.iter().copied())
                                    .kinds(kinds.iter().copied()),
                                range,
                            ),
                        )
                    })
                    .collect::<Vec<_>>()
            })
            .collect())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn update(
        through: Option<u64>,
        resume: Option<Continuation>,
        coverage_since: UtcTimestamp,
        _stable: bool,
        max_scopes: i64,
    ) -> ProgressUpdate {
        ProgressUpdate {
            through,
            resume,
            coverage_since,
            clear_resume: None,
            max_scopes,
        }
    }

    fn save_progress(
        db: &Connection,
        relay: &str,
        scope: &str,
        update: ProgressUpdate,
    ) -> Result<Option<i64>, SocialError> {
        save_checkpoint(db, relay, scope, update, &Checkpoints::default())
    }

    #[test]
    fn checkpoint_budget_evicts_inactive_scopes_and_keeps_notification_coverage() {
        let db = Connection::open_in_memory().unwrap();
        migrate(&db).unwrap();
        let checkpoints = Checkpoints::default();
        let relay = "wss://relay.example";
        let since = UtcTimestamp::UNIX_EPOCH;
        let save = |scope, through| {
            save_checkpoint(
                &db,
                relay,
                scope,
                update(Some(through), None, since, false, 1),
                &checkpoints,
            )
            .unwrap()
        };
        assert_eq!(save("first", 10), Some(10));
        assert_eq!(save("notifications:p", 15), Some(15));

        let active = checkpoints.lease(relay, "first");
        assert_eq!(save("second", 20), None);
        assert_eq!(checkpoint(&db, relay, "first").unwrap(), Some(10));
        drop(active);

        assert_eq!(save("second", 20), Some(20));
        assert_eq!(checkpoint(&db, relay, "first").unwrap(), None);
        assert_eq!(checkpoint(&db, relay, "second").unwrap(), Some(20));
        assert_eq!(checkpoint(&db, relay, "notifications:p").unwrap(), Some(15));
    }

    #[test]
    fn stale_attempts_cannot_clear_or_rewind_a_saved_continuation() {
        let db = Connection::open_in_memory().unwrap();
        migrate(&db).unwrap();
        let relay = "wss://relay.example";
        let scope = "feed";
        let resume = |since: u64, width: i64| Continuation {
            since: time::from_seconds(since).unwrap(),
            width: SignedDuration::from_secs(width),
        };

        let coverage_since = time::from_seconds(50).unwrap();
        save_progress(
            &db,
            relay,
            scope,
            update(Some(100), Some(resume(101, 60)), coverage_since, false, 10),
        )
        .unwrap();
        // A repeated complete interval cannot erase the next historical slice.
        save_progress(
            &db,
            relay,
            scope,
            update(Some(100), None, coverage_since, false, 10),
        )
        .unwrap();
        // Nor can an older truncated attempt rewind the saved cursor.
        save_progress(
            &db,
            relay,
            scope,
            update(None, Some(resume(99, 30)), coverage_since, false, 10),
        )
        .unwrap();
        let stored = read_progress(&db, relay, scope).unwrap();
        assert_eq!(stored.through, Some(100));
        let continuation = stored.resume.unwrap();
        assert_eq!(continuation.since.as_second(), 101);
        assert_eq!(continuation.width.as_secs(), 60);

        // A narrower retry at the same point is progress and must replace the
        // wider slice so the dense interval can keep converging.
        save_progress(
            &db,
            relay,
            scope,
            update(None, Some(resume(101, 30)), coverage_since, false, 10),
        )
        .unwrap();
        let stored = read_progress(&db, relay, scope).unwrap();
        assert_eq!(stored.resume.unwrap().width.as_secs(), 30);

        save_progress(
            &db,
            relay,
            scope,
            update(None, Some(resume(101, 1)), coverage_since, false, 10),
        )
        .unwrap();
        save_progress(
            &db,
            relay,
            scope,
            ProgressUpdate {
                through: None,
                resume: None,
                coverage_since,
                clear_resume: Some(resume(101, 1)),
                max_scopes: 10,
            },
        )
        .unwrap();
        assert!(read_progress(&db, relay, scope).unwrap().resume.is_none());
    }

    #[test]
    fn truncated_ranges_split_inclusive_endpoints() {
        let start = time::from_seconds(100).unwrap();
        assert!(narrower_continuation(start, start).is_none());
        let singleton = narrower_continuation(start, time::from_seconds(101).unwrap()).unwrap();
        assert!(singleton.width.is_zero());
        let continuation = narrower_continuation(start, time::from_seconds(103).unwrap()).unwrap();
        assert_eq!(continuation.since, start);
        assert_eq!(continuation.width.as_secs(), 1);
    }

    #[test]
    fn stable_window_scope_reuses_rows_and_preserves_contiguous_history() {
        let first = Scope::new(
            Filter::new().kind(Kind::TextNote),
            History {
                since: time::from_seconds(100).unwrap(),
                until: time::from_seconds(200).unwrap(),
            },
        )
        .stable_window(WindowHistoryLane::Latest);
        let refreshed = Scope::new(
            Filter::new().kind(Kind::TextNote),
            History {
                since: time::from_seconds(101).unwrap(),
                until: time::from_seconds(201).unwrap(),
            },
        )
        .stable_window(WindowHistoryLane::Latest);
        assert_eq!(first.key(), refreshed.key());
        assert_ne!(
            first.key(),
            Scope::new(Filter::new().kind(Kind::TextNote), first.range).key()
        );
        let catch_up = Scope::new(Filter::new().kind(Kind::TextNote), first.range)
            .stable_window(WindowHistoryLane::CatchUp);
        assert_ne!(first.key(), catch_up.key());
        let older_lane = Scope::new(
            Filter::new().kind(Kind::TextNote),
            History {
                since: time::from_seconds(0).unwrap(),
                until: time::from_seconds(HISTORY_STEP.as_secs() as u64 + 200).unwrap(),
            },
        )
        .stable_window(WindowHistoryLane::Older);
        let same_older_lane = Scope::new(
            Filter::new().kind(Kind::TextNote),
            History {
                since: time::from_seconds(1).unwrap(),
                until: time::from_seconds(HISTORY_STEP.as_secs() as u64 + 201).unwrap(),
            },
        )
        .stable_window(WindowHistoryLane::Older);
        assert_eq!(older_lane.key(), same_older_lane.key());
        assert_ne!(first.key(), older_lane.key());
        assert!(first.key().starts_with("window:"));

        let db = Connection::open_in_memory().unwrap();
        migrate(&db).unwrap();
        let relay = "wss://relay.example";
        let key = first.key();
        let baseline = time::from_seconds(100).unwrap();
        save_progress(
            &db,
            relay,
            &key,
            update(Some(150), None, baseline, true, 10),
        )
        .unwrap();

        let prepared =
            prepare_progress(&db, relay, &key, time::from_seconds(140).unwrap(), true).unwrap();
        assert_eq!(prepared.through, Some(150));
        assert_eq!(prepared.coverage_since, baseline);

        let prepared =
            prepare_progress(&db, relay, &key, time::from_seconds(90).unwrap(), true).unwrap();
        assert_eq!(prepared.through, None);
        assert!(prepared.resume.is_none());
        assert_eq!(prepared.coverage_since.as_second(), 90);

        for day in 1..=1_000 {
            let since = 100 + day * 86_400;
            let until = since + 10_000;
            let refreshed = Scope::new(
                Filter::new().kind(Kind::TextNote),
                History {
                    since: time::from_seconds(since).unwrap(),
                    until: time::from_seconds(until).unwrap(),
                },
            )
            .stable_window(WindowHistoryLane::Latest);
            assert_eq!(refreshed.key(), key);
            let prepared = prepare_progress(&db, relay, &key, refreshed.range.since, true).unwrap();
            assert_eq!(prepared.through, None);
            save_progress(
                &db,
                relay,
                &key,
                update(Some(until), None, prepared.coverage_since, true, 10),
            )
            .unwrap();
        }
        let row_count: i64 = db
            .query_row("SELECT count(*) FROM relay_coverage", [], |row| row.get(0))
            .unwrap();
        assert_eq!(row_count, 1);
    }

    #[test]
    fn pruning_invalidates_sync_coverage_but_preserves_notification_checkpoints() {
        let db = Connection::open_in_memory().unwrap();
        migrate(&db).unwrap();

        for scope in ["feed-scope", "relay:feed-scope"] {
            assert_eq!(
                save_progress(
                    &db,
                    "wss://relay.example",
                    scope,
                    update(Some(100), None, time::from_seconds(50).unwrap(), false, 10),
                )
                .unwrap(),
                Some(100)
            );
        }
        for scope in [
            "notifications:p",
            "notifications:P",
            "notifications:own-posts",
        ] {
            assert_eq!(
                save_progress(
                    &db,
                    "wss://relay.example",
                    scope,
                    update(Some(100), None, time::from_seconds(50).unwrap(), true, 10),
                )
                .unwrap(),
                Some(100)
            );
        }
        save_progress(
            &db,
            "wss://relay.example",
            "window:unscoped",
            update(
                Some(200),
                Some(Continuation {
                    since: time::from_seconds(160).unwrap(),
                    width: SignedDuration::from_secs(60),
                }),
                time::from_seconds(150).unwrap(),
                true,
                10,
            ),
        )
        .unwrap();
        save_progress(
            &db,
            "wss://relay.example",
            "relay:window:selected",
            update(Some(200), None, time::from_seconds(150).unwrap(), true, 10),
        )
        .unwrap();

        clear_pruned_coverage(&db, time::from_seconds(150).unwrap()).unwrap();

        for scope in ["feed-scope", "relay:feed-scope"] {
            assert_eq!(checkpoint(&db, "wss://relay.example", scope).unwrap(), None);
        }
        for scope in [
            "notifications:p",
            "notifications:P",
            "notifications:own-posts",
        ] {
            assert_eq!(
                checkpoint(&db, "wss://relay.example", scope).unwrap(),
                Some(100)
            );
        }
        assert_eq!(
            checkpoint(&db, "wss://relay.example", "window:unscoped").unwrap(),
            Some(200)
        );
        assert_eq!(
            checkpoint(&db, "wss://relay.example", "relay:window:selected").unwrap(),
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

pub(crate) const SUBSCRIPTION_CLOSE_TIMEOUT: Duration = Duration::from_millis(250);

async fn close(peer: &Peer, id: &SubscriptionId) {
    if !matches!(
        tokio::time::timeout(
            SUBSCRIPTION_CLOSE_TIMEOUT,
            peer.relay.unsubscribe(id).into_future(),
        )
        .await,
        Ok(Ok(_))
    ) {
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
    request_page(peer, filters, max, operation, options, |event| {
        protocol::validate(event).is_ok()
    })
    .await
}

pub(crate) async fn request_page(
    peer: &Peer,
    filters: &[Filter],
    max: usize,
    operation: &Operation,
    options: MatchEventOptions,
    admit: impl Fn(&Event) -> bool,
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
                            if !admit(&event)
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
                        Err(_) if event_envelope_matches(&raw.text, &id) => {
                            response.invalid = response.invalid.saturating_add(1);
                        }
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
    identity: ScopeIdentity,
    pub(crate) page: Option<crate::storage::PageAdmission>,
}

#[derive(Clone, Copy)]
enum ScopeIdentity {
    ExactRange,
    Named(&'static str),
    Window(WindowHistoryLane),
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum WindowHistoryLane {
    Latest,
    CatchUp,
    Older,
    Related,
}

impl Scope {
    pub(crate) fn new(filter: Filter, range: History) -> Self {
        Self {
            filter,
            range,
            relay_specific: false,
            identity: ScopeIdentity::ExactRange,
            page: None,
        }
    }
    pub(crate) fn named(mut self, name: &'static str) -> Self {
        self.identity = ScopeIdentity::Named(name);
        self
    }

    pub(crate) fn stable_window(mut self, lane: WindowHistoryLane) -> Self {
        self.identity = ScopeIdentity::Window(lane);
        self
    }

    pub(crate) fn dedup_key(&self, relay_url: &str) -> String {
        format!("{relay_url}\n{}", self.key())
    }

    pub(crate) fn related(mut filter: Filter, now: UtcTimestamp) -> Option<Self> {
        let since = filter
            .since
            .take()
            .map_or(Some(UtcTimestamp::UNIX_EPOCH), |since| {
                time::from_seconds(since.as_secs())
            })?;
        let until = filter
            .until
            .take()
            .and_then(|until| time::from_seconds(until.as_secs()))
            .map_or(now, |until| until.min(now));
        filter.limit = None;
        (since <= until).then(|| {
            Self::new(filter, History { since, until }).stable_window(WindowHistoryLane::Related)
        })
    }

    fn stable(&self) -> bool {
        !matches!(self.identity, ScopeIdentity::ExactRange)
    }

    fn key(&self) -> String {
        let mut filter = self.filter.clone();
        let key = match self.identity {
            ScopeIdentity::Named(name) => return name.to_owned(),
            ScopeIdentity::ExactRange => filter.since(time::to_nostr(self.range.since)).as_json(),
            ScopeIdentity::Window(lane) => {
                filter.since = None;
                filter.until = None;
                filter.limit = None;
                let lane = match lane {
                    WindowHistoryLane::Latest => "history".to_owned(),
                    WindowHistoryLane::CatchUp => "catch-up".to_owned(),
                    WindowHistoryLane::Related => "related".to_owned(),
                    WindowHistoryLane::Older => format!(
                        "older:{}",
                        self.range
                            .until
                            .as_second()
                            .div_euclid(HISTORY_STEP.as_secs())
                    ),
                };
                let hash =
                    crate::publication::fingerprint(&format!("window:{lane}:{}", filter.as_json()));
                return if self.relay_specific {
                    format!("relay:window:{hash}")
                } else {
                    format!("window:{hash}")
                };
            }
        };
        if self.relay_specific {
            crate::publication::fingerprint(&format!("relay:{key}"))
        } else {
            crate::publication::fingerprint(&key)
        }
    }
}

pub(crate) fn admit_history_checkpoint(
    store: &AccountStore,
    relay: &str,
    scope: &Scope,
    operation: &Operation,
) -> Result<bool, SocialError> {
    let Some(page) = &scope.page else {
        return Ok(false);
    };
    let stored = read_progress(&store.private, relay, &scope.key())?;
    let (Some(coverage_since), Some(through)) = (stored.coverage_since, stored.through) else {
        return Ok(false);
    };
    let since = time::to_nostr(scope.range.since.max(coverage_since));
    let until = Timestamp::from_secs(through.min(time::to_nostr(scope.range.until).as_secs()));
    if since > until {
        return Ok(false);
    }
    let filter = scope.filter.clone().since(since).until(until);
    page.admit_cached(store, relay, &filter, operation)?;
    Ok(since == time::to_nostr(scope.range.since) && until == time::to_nostr(scope.range.until))
}

pub(crate) async fn history(
    session: &SocialSession,
    peer: &Peer,
    relay_url: &str,
    scope: &Scope,
    operation: &Operation,
) -> Result<(u64, Vec<Coverage>), SocialError> {
    history_observed(session, peer, relay_url, scope, operation, |_| {}).await
}

pub(crate) async fn history_observed(
    session: &SocialSession,
    peer: &Peer,
    relay_url: &str,
    scope: &Scope,
    operation: &Operation,
    mut observe: impl FnMut(&Event),
) -> Result<(u64, Vec<Coverage>), SocialError> {
    let key = scope.key();
    let (progress, cache_epoch, _checkpoint) = session
        .with_store(operation, |store| {
            Ok((
                prepare_progress(
                    &store.private,
                    relay_url,
                    &key,
                    scope.range.since,
                    scope.stable(),
                )?,
                store.cache_epoch(),
                store.checkpoints.lease(relay_url, &key),
            ))
        })
        .await?;
    let PreparedProgress {
        through: previous,
        resume,
        coverage_since,
    } = progress;
    let resume = resume.filter(|resume| resume.since <= scope.range.until);
    let mut since = resume
        .map(|resume| resume.since.max(scope.range.since))
        .or_else(|| {
            previous.and_then(time::from_seconds).map(|through| {
                time::shift(through.min(scope.range.until), -OVERLAP).max(scope.range.since)
            })
        })
        .unwrap_or(scope.range.since);
    let max_width = if matches!(
        scope.identity,
        ScopeIdentity::Window(WindowHistoryLane::Related)
    ) {
        scope.range.until - scope.range.since
    } else {
        HISTORY_STEP
    };
    let mut width = resume.map_or(max_width, |resume| resume.width);
    let requested_until = time::to_nostr(scope.range.until).as_secs();
    let mut complete_through = previous.map(|through| through.min(requested_until));
    let mut reports = Vec::new();
    let mut try_negentropy = true;
    for _ in 0..8 {
        let until = time::shift(since, width).min(scope.range.until);
        let filter = scope
            .filter
            .clone()
            .since(time::to_nostr(since))
            .until(time::to_nostr(until));
        let local = session
            .with_store(operation, |store| {
                if store.cache_epoch() != cache_epoch {
                    return Err(SocialError::CommitUnconfirmed);
                }
                if try_negentropy {
                    store.public()?.reconcile_items_from(
                        &filter,
                        MAX_NEG_ITEMS as i32,
                        scope.relay_specific.then_some(relay_url),
                    )
                } else {
                    Ok(None)
                }
            })
            .await?;
        let (response, negotiated) = match local {
            Some(items) => match negotiate(peer, &filter, items, operation).await {
                Ok(ids) => (download(peer, &filter, ids, operation).await, true),
                Err(_) => {
                    try_negentropy = false;
                    (
                        req(peer, &filter.clone().limit(LIMIT), LIMIT, operation).await,
                        false,
                    )
                }
            },
            None => (
                req(peer, &filter.clone().limit(LIMIT), LIMIT, operation).await,
                false,
            ),
        };
        let oldest = response.events.iter().map(|event| event.created_at).min();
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
        for chunk in response.events.chunks(crate::ingestion::COMMIT_BATCH) {
            match session
                .commit_batch(
                    chunk,
                    relay_url,
                    Some((cache_epoch, scope.page.as_ref())),
                    operation,
                )
                .await
            {
                Ok(events) => {
                    for (event, previous) in events {
                        observe(&event);
                        if previous {
                            report.previously_observed += 1
                        } else {
                            report.received += 1
                        }
                    }
                }
                Err(error) => {
                    report.state = CoverageState::from_error(&error);
                    break;
                }
            }
        }
        let advance = || {
            (until < scope.range.until).then(|| Continuation {
                since: time::shift(until, time::SECOND),
                width: if width.is_zero() {
                    time::SECOND
                } else {
                    (width * 2).min(max_width)
                },
            })
        };
        let resume = match report.state {
            CoverageState::Complete => advance(),
            CoverageState::LimitTruncated => narrower_continuation(since, until)
                .map(|mut next| {
                    // On a newest-first relay this skips the already downloaded page.
                    // Coverage still requires querying both sides of the split.
                    if let Some(oldest) = oldest.and_then(|at| time::from_seconds(at.as_secs()))
                        && oldest - since > next.width + time::SECOND
                    {
                        next.width = oldest - since - time::SECOND;
                    }
                    next
                })
                .or_else(advance),
            _ => None,
        };
        let clear_resume = resume.is_none().then_some(Continuation { since, width });
        let complete = report.state == CoverageState::Complete;
        // A saturated second can be skipped for traversal, but never for the coverage frontier.
        let contiguous = since <= coverage_since
            || complete_through.is_some_and(|through| report.since <= through.saturating_add(1));
        if complete || report.state == CoverageState::LimitTruncated {
            match session
                .with_store(operation, |store| {
                    if store.cache_epoch() != cache_epoch {
                        return Err(SocialError::CommitUnconfirmed);
                    }
                    if complete && let Some(page) = &scope.page {
                        page.admit_cached(store, relay_url, &filter, operation)?;
                    }
                    save_checkpoint(
                        &store.private,
                        relay_url,
                        &key,
                        ProgressUpdate {
                            through: (complete && contiguous).then_some(report.until),
                            resume,
                            coverage_since,
                            clear_resume,
                            max_scopes: MAX_RELAY_COVERAGE_SCOPES,
                        },
                        &store.checkpoints,
                    )
                })
                .await
            {
                Ok(Some(through)) => {
                    complete_through = u64::try_from(through)
                        .ok()
                        .map(|through| through.min(requested_until));
                    report.complete_through = complete_through;
                }
                Ok(None) => {
                    // All eviction candidates may be in use by other synchronization tasks.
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
        ) {
            break;
        }
        let Some(next) = resume else { break };
        since = next.since;
        width = next.width;
    }
    if !session.cache_epoch_matches(cache_epoch) {
        return Err(SocialError::CommitUnconfirmed);
    }
    Ok((cache_epoch, reports))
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
    operation.check()?;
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
    relay_url: &str,
    filter: Filter,
    operation: &Operation,
) -> Result<Option<Event>, SocialError> {
    let response = req(peer, &filter.limit(LIMIT), LIMIT, operation).await;
    let mut latest = None;
    for event in response.events {
        session
            .commit_from(event.clone(), Some(relay_url), operation)
            .await?;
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
    live_filters(session, peer, relay_url, &[filter], since, operation, None).await
}

fn event_envelope_matches(text: &str, id: &SubscriptionId) -> bool {
    let Some(fields) = text.trim_start().strip_prefix('[') else {
        return false;
    };
    let mut kind = serde_json::Deserializer::from_str(fields).into_iter::<String>();
    if kind.next().and_then(Result::ok).as_deref() != Some("EVENT") {
        return false;
    }
    fields[kind.byte_offset()..]
        .trim_start()
        .strip_prefix(',')
        .and_then(|fields| {
            serde_json::Deserializer::from_str(fields)
                .into_iter::<String>()
                .next()
        })
        .is_some_and(|subscription| {
            subscription.is_ok_and(|subscription| subscription == id.as_str())
        })
}

pub(crate) async fn live_filters(
    session: &SocialSession,
    peer: &Peer,
    relay_url: &str,
    filters: &[Filter],
    since: &mut UtcTimestamp,
    operation: &Operation,
    mut inbox: Option<crate::private_events::Inbox>,
) -> Result<(), SocialError> {
    let id = SubscriptionId::generate();
    let mut receiver = peer.frames();
    let mut reached_eose = false;
    let mut authenticated = false;
    let mut stored_complete = false;
    let mut stored_head = *since;
    let mut rejected_stored_event = false;
    let mut stored_counts = vec![0usize; filters.len()];
    let mut committing = false;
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
                        }) if *subscription_id == id => {
                            let mut matches = false;
                            for (filter, count) in filters.iter().zip(&mut stored_counts) {
                                if filter.match_event(&event, MatchEventOptions::default()) {
                                    matches = true;
                                    if !reached_eose {
                                        *count = count.saturating_add(1);
                                    }
                                }
                            }
                            if !matches {
                                continue;
                            }
                            if let Some(inbox) = inbox.as_mut() {
                                inbox.accept(&event, operation).await?;
                                continue;
                            }
                            if protocol::validate(&event).is_err() {
                                rejected_stored_event |= !reached_eose;
                                continue;
                            }
                            let now = time::now();
                            let timestamp = time::from_seconds(event.created_at.as_secs())
                                .map_or(now, |at| at.min(now));
                            committing = true;
                            session
                                .commit_from(
                                    event.into_owned(),
                                    Some(relay_url),
                                    &operation.limited_to(session.options.deadline()),
                                )
                                .await?;
                            committing = false;
                            if stored_complete {
                                *since = (*since).max(timestamp);
                            } else if !reached_eose {
                                stored_head = stored_head.max(timestamp);
                            }
                        }
                        Ok(RelayMessage::EndOfStoredEvents(subscription_id))
                            if *subscription_id == id && !reached_eose =>
                        {
                            reached_eose = true;
                            stored_complete = !rejected_stored_event
                                && filters.iter().zip(&stored_counts).all(|(filter, count)| {
                                    filter.limit.is_none_or(|limit| *count < limit)
                                });
                            if let Some(inbox) = inbox.as_mut() {
                                inbox.finish(stored_complete, operation).await?;
                            }
                            if stored_complete {
                                *since = stored_head;
                            }
                        }
                        Ok(RelayMessage::Closed {
                            subscription_id,
                            message,
                        }) if *subscription_id == id => {
                            if inbox.is_none()
                                || authenticated
                                || reached_eose
                                || !message.starts_with("auth-required:")
                            {
                                return Err(SocialError::Relay);
                            }
                            let auth = operation.limited_to(session.options.deadline());
                            peer.authenticate_inbox(session, &auth).await?;
                            authenticated = true;
                            peer.relay
                                .subscribe(filters.to_vec())
                                .with_id(id.clone())
                                .await
                                .map_err(|_| SocialError::Relay)?;
                        }
                        Err(_) if !reached_eose && event_envelope_matches(&raw.text, &id) => {
                            rejected_stored_event = true;
                        }
                        _ => {}
                    },
                    Frame::Overflow => return Err(SocialError::Relay),
                    Frame::Disconnected => return Err(SocialError::Relay),
                }
            }
        })
        .await;
    close(peer, &id).await;
    match result {
        Err(SocialError::Deadline) if reached_eose && !committing => Ok(()),
        Err(SocialError::Deadline) => Err(SocialError::Relay),
        result => result,
    }
}

pub(crate) async fn read_matching(
    session: &SocialSession,
    peer: &Peer,
    relay_url: &str,
    filters: &[Filter],
    operation: &Operation,
) -> Result<CoverageState, SocialError> {
    read_matching_observed(session, peer, relay_url, filters, operation, |_| {}).await
}

pub(crate) async fn read_matching_observed(
    session: &SocialSession,
    peer: &Peer,
    relay_url: &str,
    filters: &[Filter],
    operation: &Operation,
    mut observe: impl FnMut(&Event) + Send,
) -> Result<CoverageState, SocialError> {
    operation.check()?;
    let response = req_many(peer, filters, LIMIT, operation).await;
    for chunk in response.events.chunks(crate::ingestion::COMMIT_BATCH) {
        for (committed, _) in session
            .commit_batch(chunk, relay_url, None, operation)
            .await?
        {
            observe(&committed);
        }
    }
    Ok(response.state)
}

pub(crate) async fn read_interactive(
    session: &SocialSession,
    network: &Network,
    urls: impl Iterator<Item = String>,
    filters: &[Filter],
    operation: &Operation,
) -> Vec<RelayReadCoverage> {
    let operation = &operation.reserve(Duration::from_millis(300));
    let mut coverage = futures::stream::iter(urls.take(4))
        .map(|relay_url| async move {
            let result = async {
                let _permit = network
                    .slot(RequestPriority::Interactive, operation)
                    .await?;
                let peer = network.peer(&relay_url, operation).await?;
                peer.connect(operation).await?;
                read_matching(session, &peer, &relay_url, filters, operation).await
            }
            .await;
            let state = result.unwrap_or_else(|error| match error {
                SocialError::Relay | SocialError::UnsafeRelay => CoverageState::Unavailable,
                error => CoverageState::from_error(&error),
            });
            RelayReadCoverage { relay_url, state }
        })
        .buffer_unordered(2)
        .collect::<Vec<_>>()
        .await;
    coverage.sort_unstable_by(|a, b| a.relay_url.cmp(&b.relay_url));
    coverage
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
