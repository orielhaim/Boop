use std::collections::{BTreeSet, HashMap};
use std::sync::atomic::Ordering;

use nostr::prelude::{Event, EventId, Filter, PublicKey};
use rusqlite::{Connection, OptionalExtension, params};

use crate::{
    SocialCancellation, SocialError, SocialSession,
    storage::{AccountStore, private_error},
};

const MAX_AFFINITIES: i64 = 1024;
const MAX_HIDDEN: i64 = 512;
const HALF_LIFE_SECONDS: f64 = 30.0 * 24.0 * 60.0 * 60.0;
const RECENT_HALF_LIFE_SECONDS: f64 = 3.0 * 24.0 * 60.0 * 60.0;

#[derive(Clone, Debug)]
struct Weight {
    value: f64,
    recent: f64,
    updated_at: i64,
}

/// A read-only projection of local personalization state for one account.
#[derive(Clone, Debug)]
pub(crate) struct Personalization {
    pub(crate) revision: u64,
    enabled: bool,
    authors: HashMap<String, Weight>,
    topics: HashMap<String, Weight>,
    hidden: BTreeSet<EventId>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, serde::Serialize)]
pub(crate) struct Status {
    pub(crate) enabled: bool,
    #[serde(serialize_with = "crate::browsing::decimal")]
    pub(crate) revision: u64,
}

impl SocialSession {
    pub(crate) async fn personalization_status(
        self: std::sync::Arc<Self>,
        cancellation: std::sync::Arc<SocialCancellation>,
    ) -> Result<Status, SocialError> {
        self.run(cancellation, |session, operation, _| async move {
            session
                .with_store(&operation, |store| {
                    Ok(Status {
                        enabled: enabled(&store.private)?,
                        revision: store.personalization_revision.load(Ordering::Acquire),
                    })
                })
                .await
        })
        .await
    }

    pub(crate) async fn set_personalization_enabled(
        self: std::sync::Arc<Self>,
        value: bool,
        cancellation: std::sync::Arc<SocialCancellation>,
    ) -> Result<(), SocialError> {
        self.run(cancellation, move |session, operation, _| async move {
            session
                .with_store(&operation, |store| {
                    if set_enabled(&store.private, value)? {
                        changed(store);
                    }
                    Ok(())
                })
                .await
        })
        .await
    }

    pub(crate) async fn reset_personalization(
        self: std::sync::Arc<Self>,
        cancellation: std::sync::Arc<SocialCancellation>,
    ) -> Result<(), SocialError> {
        self.run(cancellation, |session, operation, _| async move {
            session
                .with_store(&operation, |store| {
                    let before = counts(&store.private)?;
                    reset(&store.private)?;
                    session.personalization_dwells.lock().unwrap().clear();
                    if before != (0, 0, 0) {
                        changed(store);
                    }
                    Ok(())
                })
                .await
        })
        .await
    }

    pub(crate) async fn hide_personalization_event(
        self: std::sync::Arc<Self>,
        event_id: String,
        cancellation: std::sync::Arc<SocialCancellation>,
    ) -> Result<(), SocialError> {
        let event_id = EventId::from_hex(&event_id).map_err(|_| SocialError::InvalidEvent)?;
        self.run(cancellation, move |session, operation, _| async move {
            session
                .with_store(&operation, |store| {
                    let now = crate::time::now().as_second();
                    if hide(&store.private, event_id, now)? {
                        changed(store);
                        if enabled(&store.private).unwrap_or(false)
                            && let Ok(Some(event)) = store
                                .public()
                                .and_then(|public| public.typed_event(event_id))
                        {
                            let _ = record_event_once(
                                &store.private,
                                &format!("hide:{}", event_id.to_hex()),
                                &event,
                                -3.0,
                                now,
                            );
                        }
                    }
                    Ok(())
                })
                .await
        })
        .await
    }

    pub(crate) async fn record_personalization_dwell(
        self: std::sync::Arc<Self>,
        event_id: String,
        foreground_seconds: u32,
        cancellation: std::sync::Arc<SocialCancellation>,
    ) -> Result<(), SocialError> {
        if !(8..=3_600).contains(&foreground_seconds) {
            return Err(SocialError::InvalidConfiguration);
        }
        let id = EventId::from_hex(&event_id).map_err(|_| SocialError::InvalidEvent)?;
        let dedupe_key = id.to_hex();
        self.run(cancellation, move |session, operation, _| async move {
            session
                .with_store(&operation, |store| {
                    if !enabled(&store.private)? {
                        return Ok(());
                    }
                    let event = store.public()?.typed_event(id)?.filter(|event| {
                        crate::presentation::POST_KINDS.contains(&event.kind.as_u16())
                    });
                    let Some(event) = event else { return Ok(()) };
                    if !session.reserve_personalization_dwell(&dedupe_key) {
                        return Ok(());
                    }
                    let words = event.content.split_whitespace().take(160).count() as f64;
                    let deliberate = ((f64::from(foreground_seconds) - 6.0)
                        / (12.0 + words * 0.25))
                        .clamp(0.15, 1.0);
                    let result = record_event(
                        &store.private,
                        &event,
                        0.75 * deliberate,
                        crate::time::now().as_second(),
                    );
                    match &result {
                        Ok(true) => changed(store),
                        Ok(false) | Err(_) => session.forget_personalization_dwell(&dedupe_key),
                    }
                    result.map(|_| ())
                })
                .await
        })
        .await
    }

    pub(crate) async fn record_personalization_profile_dwell(
        self: std::sync::Arc<Self>,
        public_key: String,
        foreground_seconds: u32,
        cancellation: std::sync::Arc<SocialCancellation>,
    ) -> Result<(), SocialError> {
        let author = crate::host::parse_account(&public_key)?.to_hex();
        self.record_personalization_feature_dwell(
            format!("profile:{author}"),
            0,
            author,
            foreground_seconds,
            0.75,
            cancellation,
        )
        .await
    }

    pub(crate) async fn record_personalization_topic_dwell(
        self: std::sync::Arc<Self>,
        topic: String,
        foreground_seconds: u32,
        cancellation: std::sync::Arc<SocialCancellation>,
    ) -> Result<(), SocialError> {
        let topic =
            crate::content::normalize_hashtag(&topic).ok_or(SocialError::InvalidConfiguration)?;
        self.record_personalization_feature_dwell(
            format!("topic:{topic}"),
            1,
            topic,
            foreground_seconds,
            1.0,
            cancellation,
        )
        .await
    }

    async fn record_personalization_feature_dwell(
        self: std::sync::Arc<Self>,
        dedupe_key: String,
        dimension: i64,
        feature: String,
        foreground_seconds: u32,
        delta: f64,
        cancellation: std::sync::Arc<SocialCancellation>,
    ) -> Result<(), SocialError> {
        if !(8..=3_600).contains(&foreground_seconds) {
            return Err(SocialError::InvalidConfiguration);
        }
        self.run(cancellation, move |session, operation, _| async move {
            session
                .with_store(&operation, |store| {
                    if !enabled(&store.private)?
                        || !session.reserve_personalization_dwell(&dedupe_key)
                    {
                        return Ok(());
                    }
                    let result = record(
                        &store.private,
                        dimension,
                        &feature,
                        delta,
                        crate::time::now().as_second(),
                    );
                    match &result {
                        Ok(true) => changed(store),
                        Ok(false) | Err(_) => session.forget_personalization_dwell(&dedupe_key),
                    }
                    result.map(|_| ())
                })
                .await
        })
        .await
    }

    pub(crate) async fn record_personalization_author_action(
        self: std::sync::Arc<Self>,
        token: String,
        author: String,
        delta: f64,
        cancellation: std::sync::Arc<SocialCancellation>,
    ) -> Result<(), SocialError> {
        let author = crate::host::parse_account(&author)?.to_hex();
        self.run(cancellation, move |session, operation, _| async move {
            session
                .with_store(&operation, |store| {
                    if record_author_once(
                        &store.private,
                        &token,
                        &author,
                        delta,
                        crate::time::now().as_second(),
                    )? {
                        changed(store);
                    }
                    Ok(())
                })
                .await
        })
        .await
    }

    pub(crate) async fn record_personalization_target_action(
        self: std::sync::Arc<Self>,
        token: String,
        event_id: String,
        delta: f64,
        cancellation: std::sync::Arc<SocialCancellation>,
    ) -> Result<(), SocialError> {
        let id = EventId::from_hex(&event_id).map_err(|_| SocialError::InvalidEvent)?;
        self.run(cancellation, move |session, operation, _| async move {
            session
                .with_store(&operation, |store| {
                    let Some(event) = store.public()?.typed_event(id)? else {
                        return Ok(());
                    };
                    if record_event_once(
                        &store.private,
                        &token,
                        &event,
                        delta,
                        crate::time::now().as_second(),
                    )? {
                        changed(store);
                    }
                    Ok(())
                })
                .await
        })
        .await
    }
}

fn changed(store: &AccountStore) {
    let revision = store
        .personalization_revision
        .fetch_add(1, Ordering::AcqRel)
        .wrapping_add(1);
    store.personalization_changes.send_replace(revision);
}

fn counts(db: &Connection) -> Result<(i64, i64, i64), SocialError> {
    Ok((
        db.query_row("SELECT count(*) FROM personalization_affinity", [], |row| {
            row.get(0)
        })
        .map_err(private_error)?,
        db.query_row("SELECT count(*) FROM personalization_hidden", [], |row| {
            row.get(0)
        })
        .map_err(private_error)?,
        db.query_row(
            "SELECT count(*) FROM personalization_mutations",
            [],
            |row| row.get(0),
        )
        .map_err(private_error)?,
    ))
}

impl SocialSession {
    pub(crate) async fn record_personalization_target_for_mutation(
        self: std::sync::Arc<Self>,
        token: String,
        target: crate::ContentTarget,
        delta: f64,
        cancellation: std::sync::Arc<SocialCancellation>,
    ) {
        let _ = self
            .run(cancellation, move |session, operation, _| async move {
                session
                    .with_store(&operation, |store| {
                        let target = crate::presentation::Target::parse(&target)?;
                        let Some(event) = store.read_view()?.resolve(&target)? else {
                            return Ok(());
                        };
                        if record_event_once(
                            &store.private,
                            &token,
                            &event,
                            delta,
                            crate::time::now().as_second(),
                        )? {
                            changed(store);
                        }
                        Ok(())
                    })
                    .await
            })
            .await;
    }
}

impl Personalization {
    pub(crate) fn load(db: &Connection, revision: u64) -> Result<Self, SocialError> {
        let enabled = db
            .query_row(
                "SELECT value FROM personalization_settings WHERE key='enabled'",
                [],
                |row| row.get::<_, i64>(0),
            )
            .optional()
            .map_err(private_error)?
            .unwrap_or(1)
            != 0;

        let mut authors = HashMap::new();
        let mut topics = HashMap::new();
        let mut statement = db
            .prepare("SELECT dimension, feature, score, updated_at, recent FROM personalization_affinity")
            .map_err(private_error)?;
        let rows = statement
            .query_map([], |row| {
                Ok((
                    row.get::<_, i64>(0)?,
                    row.get::<_, String>(1)?,
                    row.get::<_, f64>(2)?,
                    row.get::<_, i64>(3)?,
                    row.get::<_, f64>(4)?,
                ))
            })
            .map_err(private_error)?;
        for row in rows {
            let (dimension, feature, value, updated_at, recent) = row.map_err(private_error)?;
            let weight = Weight {
                value,
                recent,
                updated_at,
            };
            match dimension {
                0 => authors.insert(feature, weight),
                1 => topics.insert(feature, weight),
                _ => return Err(SocialError::PrivateStorage),
            };
        }

        let mut hidden = BTreeSet::new();
        let mut statement = db
            .prepare("SELECT event_id FROM personalization_hidden")
            .map_err(private_error)?;
        let rows = statement
            .query_map([], |row| row.get::<_, String>(0))
            .map_err(private_error)?;
        for row in rows {
            let id = row.map_err(private_error)?;
            hidden.insert(EventId::from_hex(&id).map_err(|_| SocialError::PrivateStorage)?);
        }

        Ok(Self {
            revision,
            enabled,
            authors,
            topics,
            hidden,
        })
    }

    pub(crate) fn enabled(&self) -> bool {
        self.enabled
    }

    pub(crate) fn discovery_filters(&self, now: i64) -> Vec<Filter> {
        if !self.enabled {
            return Vec::new();
        }
        let mut authors = self
            .authors
            .iter()
            .filter_map(|(feature, weight)| {
                let score = decayed(weight, now);
                (score >= 0.5)
                    .then(|| PublicKey::from_hex(feature).ok().map(|key| (key, score)))
                    .flatten()
            })
            .collect::<Vec<_>>();
        authors
            .sort_unstable_by(|(left, a), (right, b)| b.total_cmp(a).then_with(|| left.cmp(right)));
        let mut topics = self
            .topics
            .iter()
            .filter(|(topic, _)| !topic.contains(':'))
            .filter_map(|(topic, weight)| {
                let score = decayed(weight, now);
                (score >= 0.5).then_some((topic, score))
            })
            .collect::<Vec<_>>();
        topics
            .sort_unstable_by(|(left, a), (right, b)| b.total_cmp(a).then_with(|| left.cmp(right)));
        let mut filters = Vec::new();
        if !authors.is_empty() {
            filters.push(
                crate::recommend::post_filter()
                    .authors(authors.into_iter().take(12).map(|(key, _)| key)),
            );
        }
        filters.extend(
            topics
                .into_iter()
                .take(6)
                .map(|(topic, _)| crate::recommend::post_filter().hashtag(topic.clone())),
        );
        filters
    }

    pub(crate) fn hidden_ids(&self) -> &BTreeSet<EventId> {
        &self.hidden
    }

    pub(crate) fn hidden(&self, id: EventId) -> bool {
        self.hidden.contains(&id)
    }

    pub(crate) fn affinity(&self, event: &Event, topics: &[String], now_seconds: u64) -> f64 {
        if !self.enabled {
            return 0.0;
        }
        let now = now_seconds.min(i64::MAX as u64) as i64;
        let author = event.pubkey.to_hex();
        let author_affinity = self
            .authors
            .get(&author)
            .map_or(0.0, |weight| decayed(weight, now));
        let (mut topical, mut lexical) = (Vec::new(), Vec::new());
        for topic in topics {
            if let Some(weight) = self.topics.get(topic) {
                let affinity = decayed(weight, now);
                if topic.starts_with("word:") {
                    lexical.push(affinity);
                } else {
                    topical.push(affinity);
                }
            }
        }
        author_affinity + strongest_three_mean(&mut topical) + strongest_three_mean(&mut lexical)
    }
}

fn strongest_three_mean(values: &mut [f64]) -> f64 {
    values.sort_by(|left, right| right.abs().total_cmp(&left.abs()));
    let count = values.len().min(3);
    if count == 0 {
        0.0
    } else {
        values.iter().take(count).sum::<f64>() / count as f64
    }
}

fn decayed(weight: &Weight, now: i64) -> f64 {
    let age = now.saturating_sub(weight.updated_at).max(0) as f64;
    0.8 * weight.value * 2.0_f64.powf(-age / HALF_LIFE_SECONDS)
        + 0.2 * weight.recent * 2.0_f64.powf(-age / RECENT_HALF_LIFE_SECONDS)
}

pub(crate) fn migrate(db: &Connection) -> Result<(), SocialError> {
    db.execute_batch(
        "CREATE TABLE personalization_settings (
            key TEXT PRIMARY KEY,
            value INTEGER NOT NULL CHECK (value IN (0,1))
        ) WITHOUT ROWID;
        INSERT INTO personalization_settings(key,value) VALUES('enabled',1);
        CREATE TABLE personalization_affinity (
            dimension INTEGER NOT NULL CHECK (dimension IN (0,1)),
            feature TEXT NOT NULL,
            score REAL NOT NULL,
            updated_at INTEGER NOT NULL,
            PRIMARY KEY (dimension,feature)
        ) WITHOUT ROWID;
        CREATE TABLE personalization_hidden (
            event_id TEXT PRIMARY KEY,
            updated_at INTEGER NOT NULL
        ) WITHOUT ROWID;
        CREATE TABLE personalization_mutations (
            token TEXT PRIMARY KEY,
            updated_at INTEGER NOT NULL
        ) WITHOUT ROWID;",
    )
    .map_err(private_error)
}

pub(crate) fn enabled(db: &Connection) -> Result<bool, SocialError> {
    db.query_row(
        "SELECT value FROM personalization_settings WHERE key='enabled'",
        [],
        |row| row.get::<_, i64>(0),
    )
    .optional()
    .map_err(private_error)
    .map(|value| value.unwrap_or(1) != 0)
}

pub(crate) fn migrate_recent_affinity(db: &Connection) -> Result<(), SocialError> {
    db.execute_batch(
        "ALTER TABLE personalization_affinity ADD COLUMN recent REAL NOT NULL DEFAULT 0;
         UPDATE personalization_affinity SET recent = score;",
    )
    .map_err(private_error)
}

pub(crate) fn set_enabled(db: &Connection, enabled: bool) -> Result<bool, SocialError> {
    let tx = db.unchecked_transaction().map_err(private_error)?;
    let prior = tx
        .query_row(
            "SELECT value FROM personalization_settings WHERE key='enabled'",
            [],
            |row| row.get::<_, i64>(0),
        )
        .optional()
        .map_err(private_error)?
        .unwrap_or(1)
        != 0;
    if prior != enabled {
        tx.execute(
            "INSERT INTO personalization_settings(key,value) VALUES('enabled',?1)
             ON CONFLICT(key) DO UPDATE SET value=excluded.value",
            [if enabled { 1_i64 } else { 0_i64 }],
        )
        .map_err(private_error)?;
    }
    tx.commit().map_err(private_error)?;
    Ok(prior != enabled)
}

pub(crate) fn reset(db: &Connection) -> Result<(), SocialError> {
    let tx = db.unchecked_transaction().map_err(private_error)?;
    tx.execute("DELETE FROM personalization_affinity", [])
        .map_err(private_error)?;
    tx.execute("DELETE FROM personalization_hidden", [])
        .map_err(private_error)?;
    tx.execute("DELETE FROM personalization_mutations", [])
        .map_err(private_error)?;
    tx.commit().map_err(private_error)
}

pub(crate) fn hide(db: &Connection, event_id: EventId, now: i64) -> Result<bool, SocialError> {
    let tx = db.unchecked_transaction().map_err(private_error)?;
    let id = event_id.to_hex();
    let changed = tx
        .execute(
            "INSERT INTO personalization_hidden(event_id,updated_at) VALUES(?1,?2)
             ON CONFLICT(event_id) DO NOTHING",
            params![id, now],
        )
        .map_err(private_error)?;
    let count: i64 = tx
        .query_row("SELECT count(*) FROM personalization_hidden", [], |row| {
            row.get(0)
        })
        .map_err(private_error)?;
    if count > MAX_HIDDEN {
        tx.execute(
            "DELETE FROM personalization_hidden WHERE event_id IN (
                SELECT event_id FROM personalization_hidden
                ORDER BY updated_at ASC, event_id ASC LIMIT ?1
             )",
            [count - MAX_HIDDEN],
        )
        .map_err(private_error)?;
    }
    tx.commit().map_err(private_error)?;
    Ok(changed != 0)
}

pub(crate) fn record_author_once(
    db: &Connection,
    token: &str,
    author: &str,
    delta: f64,
    now: i64,
) -> Result<bool, SocialError> {
    record_once(db, token, 0, author, delta, now)
}

pub(crate) fn record_event(
    db: &Connection,
    event: &Event,
    delta: f64,
    now: i64,
) -> Result<bool, SocialError> {
    let tx = db.unchecked_transaction().map_err(private_error)?;
    let is_enabled = enabled(&tx)?;
    if !is_enabled {
        tx.commit().map_err(private_error)?;
        return Ok(false);
    }
    upsert(&tx, 0, &event.pubkey.to_hex(), delta, now)?;
    for feature in crate::recommend::interest_features(event) {
        upsert(&tx, 1, &feature, delta * feature_weight(&feature), now)?;
    }
    trim(&tx)?;
    tx.commit().map_err(private_error)?;
    Ok(true)
}

pub(crate) fn record_event_once(
    db: &Connection,
    token: &str,
    event: &Event,
    delta: f64,
    now: i64,
) -> Result<bool, SocialError> {
    let tx = db.unchecked_transaction().map_err(private_error)?;
    if !enabled(&tx)? {
        tx.commit().map_err(private_error)?;
        return Ok(false);
    }
    let inserted = tx
        .execute(
            "INSERT INTO personalization_mutations(token,updated_at) VALUES(?1,?2)
             ON CONFLICT(token) DO NOTHING",
            params![token, now],
        )
        .map_err(private_error)?;
    if inserted == 0 {
        tx.commit().map_err(private_error)?;
        return Ok(false);
    }
    upsert(&tx, 0, &event.pubkey.to_hex(), delta, now)?;
    for feature in crate::recommend::interest_features(event) {
        upsert(&tx, 1, &feature, delta * feature_weight(&feature), now)?;
    }
    trim(&tx)?;
    let count: i64 = tx
        .query_row(
            "SELECT count(*) FROM personalization_mutations",
            [],
            |row| row.get(0),
        )
        .map_err(private_error)?;
    if count > MAX_AFFINITIES {
        tx.execute(
            "DELETE FROM personalization_mutations WHERE token IN (
                SELECT token FROM personalization_mutations
                ORDER BY updated_at ASC, token ASC LIMIT ?1
             )",
            [count - MAX_AFFINITIES],
        )
        .map_err(private_error)?;
    }
    tx.commit().map_err(private_error)?;
    Ok(true)
}

fn record(
    db: &Connection,
    dimension: i64,
    feature: &str,
    delta: f64,
    now: i64,
) -> Result<bool, SocialError> {
    let tx = db.unchecked_transaction().map_err(private_error)?;
    if !enabled(&tx)? {
        tx.commit().map_err(private_error)?;
        return Ok(false);
    }
    upsert(&tx, dimension, feature, delta, now)?;
    trim(&tx)?;
    tx.commit().map_err(private_error)?;
    Ok(true)
}

fn record_once(
    db: &Connection,
    token: &str,
    dimension: i64,
    feature: &str,
    delta: f64,
    now: i64,
) -> Result<bool, SocialError> {
    if token.is_empty() || token.len() > 256 {
        return Err(SocialError::InvalidConfiguration);
    }
    let tx = db.unchecked_transaction().map_err(private_error)?;
    if !enabled(&tx)? {
        tx.commit().map_err(private_error)?;
        return Ok(false);
    }
    let inserted = tx
        .execute(
            "INSERT INTO personalization_mutations(token,updated_at) VALUES(?1,?2)
             ON CONFLICT(token) DO NOTHING",
            params![token, now],
        )
        .map_err(private_error)?;
    if inserted == 0 {
        tx.commit().map_err(private_error)?;
        return Ok(false);
    }
    upsert(&tx, dimension, feature, delta, now)?;
    trim(&tx)?;
    let count: i64 = tx
        .query_row(
            "SELECT count(*) FROM personalization_mutations",
            [],
            |row| row.get(0),
        )
        .map_err(private_error)?;
    if count > MAX_AFFINITIES {
        tx.execute(
            "DELETE FROM personalization_mutations WHERE token IN (
                SELECT token FROM personalization_mutations
                ORDER BY updated_at ASC, token ASC LIMIT ?1
             )",
            [count - MAX_AFFINITIES],
        )
        .map_err(private_error)?;
    }
    tx.commit().map_err(private_error)?;
    Ok(true)
}

fn upsert(
    tx: &rusqlite::Transaction<'_>,
    dimension: i64,
    feature: &str,
    delta: f64,
    now: i64,
) -> Result<(), SocialError> {
    if feature.is_empty() || feature.len() > 128 || !delta.is_finite() {
        return Err(SocialError::InvalidConfiguration);
    }
    let previous = tx
        .query_row(
            "SELECT score,updated_at,recent FROM personalization_affinity
             WHERE dimension=?1 AND feature=?2",
            params![dimension, feature],
            |row| {
                Ok((
                    row.get::<_, f64>(0)?,
                    row.get::<_, i64>(1)?,
                    row.get::<_, f64>(2)?,
                ))
            },
        )
        .optional()
        .map_err(private_error)?;
    let (prior, recent) = previous.map_or((0.0, 0.0), |(value, updated_at, recent)| {
        let age = now.saturating_sub(updated_at).max(0) as f64;
        (
            value * 2.0_f64.powf(-age / HALF_LIFE_SECONDS),
            recent * 2.0_f64.powf(-age / RECENT_HALF_LIFE_SECONDS),
        )
    });
    let limit = if feature.starts_with("word:") {
        3.0
    } else {
        20.0
    };
    let score = (prior + delta).clamp(-limit, limit);
    tx.execute(
        "INSERT INTO personalization_affinity(dimension,feature,score,updated_at,recent)
         VALUES(?1,?2,?3,?4,?5)
         ON CONFLICT(dimension,feature) DO UPDATE SET
           score=excluded.score, updated_at=excluded.updated_at, recent=excluded.recent",
        params![
            dimension,
            feature,
            score,
            now,
            (recent + delta).clamp(-limit, limit)
        ],
    )
    .map_err(private_error)?;
    Ok(())
}

fn trim(tx: &rusqlite::Transaction<'_>) -> Result<(), SocialError> {
    let count: i64 = tx
        .query_row("SELECT count(*) FROM personalization_affinity", [], |row| {
            row.get(0)
        })
        .map_err(private_error)?;
    if count > MAX_AFFINITIES {
        tx.execute(
            "DELETE FROM personalization_affinity WHERE (dimension,feature) IN (
                SELECT dimension,feature FROM personalization_affinity
                ORDER BY updated_at ASC, dimension ASC, feature ASC LIMIT ?1
             )",
            [count - MAX_AFFINITIES],
        )
        .map_err(private_error)?;
    }
    Ok(())
}

fn feature_weight(feature: &str) -> f64 {
    if feature.starts_with("word:") {
        0.12
    } else if feature.starts_with("community:") {
        0.35
    } else {
        0.5
    }
}

#[cfg(test)]
mod tests {
    use nostr::prelude::{EventBuilder, FinalizeEvent, Keys, Kind, Tag};
    use rusqlite::Connection;

    use super::*;

    fn db() -> Connection {
        let db = Connection::open_in_memory().unwrap();
        migrate(&db).unwrap();
        migrate_recent_affinity(&db).unwrap();
        db
    }

    fn event() -> Event {
        let keys = Keys::generate();
        EventBuilder::new(Kind::TextNote, "Careful ceramics make beautiful bowls")
            .tag(Tag::parse(["t", "ceramics"]).unwrap())
            .finalize(&keys)
            .unwrap()
    }

    #[test]
    fn affinities_are_aggregated_bounded_decayed_and_private() {
        let db = db();
        let event = event();
        assert!(record_event(&db, &event, 4.0, 100).unwrap());
        let interests = Personalization::load(&db, 7).unwrap();
        assert_eq!(interests.revision, 7);
        assert!(interests.enabled());
        let features = crate::recommend::interest_features(&event);
        let score = interests.affinity(&event, &features, 100);
        assert!(score > 6.0 && score < 7.0, "unexpected affinity: {score}");
        assert!(interests.affinity(&event, &features, 100 + 30 * 24 * 60 * 60) < score);
        assert!(record_event(&db, &event, 100.0, 200).unwrap());
        let capped = Personalization::load(&db, 8).unwrap();
        assert!(capped.affinity(&event, &features, 200) <= 43.1);
    }

    #[test]
    fn disable_preserves_data_and_reset_preserves_the_toggle() {
        let db = db();
        let event = event();
        record_event(&db, &event, 2.0, 100).unwrap();
        assert!(hide(&db, event.id, 101).unwrap());
        assert!(set_enabled(&db, false).unwrap());
        let disabled = Personalization::load(&db, 3).unwrap();
        assert!(!disabled.enabled());
        assert!(disabled.hidden(event.id));
        assert_eq!(
            disabled.affinity(&event, &crate::recommend::interest_features(&event), 101),
            0.0
        );

        reset(&db).unwrap();
        let reset = Personalization::load(&db, 4).unwrap();
        assert!(!reset.enabled());
        assert!(!reset.hidden(event.id));
        assert_eq!(
            reset.affinity(&event, &crate::recommend::interest_features(&event), 101),
            0.0
        );
    }

    #[test]
    fn explicit_mutation_tokens_are_idempotent() {
        let db = db();
        let event = event();
        assert!(record_event_once(&db, "reaction:1", &event, 2.0, 100).unwrap());
        assert!(!record_event_once(&db, "reaction:1", &event, 2.0, 101).unwrap());
        let interests = Personalization::load(&db, 0).unwrap();
        let score = interests.affinity(&event, &crate::recommend::interest_features(&event), 101);
        assert!(
            score > 3.0 && score < 4.0,
            "mutation recorded more than once: {score}"
        );
    }
}
