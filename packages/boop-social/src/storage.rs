use std::fs::TryLockError;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::Duration;

use nostr::prelude::{Coordinate, Event, EventId, Filter as NostrFilter, Timestamp};
use nostrdb::{Config, Filter, IngestMetadata, Ndb, Subscription, SubscriptionStream, Transaction};
use rusqlite::{Connection, OptionalExtension};
use tokio::sync::watch;
use zeroize::Zeroizing;

use crate::SocialError;
use crate::config::{MAX_EVENT_BYTES, MAX_QUERY_RESULTS};
pub(crate) use crate::protocol::admit as admit_event;

const GRAPH_KINDS: [u64; 3] = [3, 5, 10000];

pub(crate) struct PublicStore {
    pub(crate) db: Ndb,
    commits: Option<Subscription>,
    graph_commits: Option<Subscription>,
    graph_revision: Arc<GraphRevision>,
}

#[derive(Default)]
struct GraphRevision {
    subscription: AtomicU64,
    revision: AtomicU64,
}

impl PublicStore {
    pub(crate) fn open(
        path: &Path,
        cache_mib: u32,
        changes: Option<watch::Sender<u64>>,
    ) -> Result<Self, SocialError> {
        ensure_directory(path)?;
        regular_file_or_missing(&path.join("data.mdb"))?;
        regular_file_or_missing(&path.join("lock.mdb"))?;
        let mut config = Config::new()
            .set_mapsize(cache_mib as usize * 1024 * 1024)
            .set_ingester_threads(2)
            .set_ingest_filter(|note| {
                !note.is_rumor()
                    && crate::config::PUBLIC_KINDS
                        .iter()
                        .any(|kind| u32::from(*kind) == note.kind())
                    && note
                        .json_with_bufsize(MAX_EVENT_BYTES * 2)
                        .is_ok_and(|json| {
                            Event::from_json(&json).is_ok_and(|event| {
                                crate::protocol::validate_cached_payload(&event).is_ok()
                            })
                        })
            });
        let observed = changes.is_some();
        let graph_revision = Arc::new(GraphRevision::default());
        if let Some(changes) = changes {
            let graph_revision = graph_revision.clone();
            config = config.set_sub_callback(move |subscription| {
                if subscription == graph_revision.subscription.load(Ordering::Acquire) {
                    graph_revision.revision.fetch_add(1, Ordering::Release);
                }
                changes.send_modify(|revision| *revision = revision.wrapping_add(1));
            });
        }
        let db = Ndb::new(path.to_str().ok_or(SocialError::Filesystem)?, &config)
            .map_err(public_error)?;
        let graph_commits = observed
            .then(|| {
                db.subscribe(&[Filter::new().kinds(GRAPH_KINDS).build()])
                    .map_err(public_error)
            })
            .transpose()?;
        if let Some(subscription) = graph_commits {
            graph_revision
                .subscription
                .store(subscription.id(), Ordering::Release);
        }
        let commits = observed
            .then(|| db.subscribe(&[Filter::new().build()]).map_err(public_error))
            .transpose()?;
        Ok(Self {
            db,
            commits,
            graph_commits,
            graph_revision,
        })
    }

    pub(crate) fn graph_revision(&self) -> u64 {
        self.graph_revision.revision.load(Ordering::Acquire)
    }

    pub(crate) fn event(&self, id: EventId) -> Result<Option<String>, SocialError> {
        let transaction = Transaction::new(&self.db).map_err(public_error)?;
        match self.db.get_note_by_id(&transaction, id.as_bytes()) {
            Ok(note) => {
                if note.is_rumor()
                    || !u16::try_from(note.kind())
                        .is_ok_and(|kind| crate::config::PUBLIC_KINDS.contains(&kind))
                    || (crate::lists::is_list(nostr::prelude::Kind::from_u16(note.kind() as u16))
                        && !crate::lists::encrypted_payload(note.content(), true))
                {
                    return Ok(None);
                }
                note.json_with_bufsize(MAX_EVENT_BYTES * 2)
                    .map(Some)
                    .map_err(public_error)
            }
            Err(nostrdb::Error::NotFound) => Ok(None),
            Err(error) => Err(public_error(error)),
        }
    }

    pub(crate) fn recent(&self, limit: u32) -> Result<Vec<String>, SocialError> {
        if !(1..=MAX_QUERY_RESULTS).contains(&limit) {
            return Err(SocialError::InvalidConfiguration);
        }
        let filter = Filter::new().kinds([1]).limit(u64::from(limit)).build();
        let transaction = Transaction::new(&self.db).map_err(public_error)?;
        self.db
            .query(&transaction, &[filter], limit as i32)
            .map_err(public_error)?
            .into_iter()
            .map(|row| {
                row.note
                    .json_with_bufsize(MAX_EVENT_BYTES * 2)
                    .map_err(public_error)
            })
            .collect()
    }

    #[cfg(test)]
    pub(crate) fn enqueue(&self, event: &Event) -> Result<(), SocialError> {
        self.enqueue_from(event, None)
    }

    pub(crate) fn enqueue_from(
        &self,
        event: &Event,
        relay: Option<&str>,
    ) -> Result<(), SocialError> {
        if let Some(subscription) = self.commits {
            self.db.poll_for_notes(subscription, 64);
        }
        if let Some(subscription) = self.graph_commits {
            self.db.poll_for_notes(subscription, 64);
        }
        let message = format!("[\"EVENT\",{}]", event.as_json());
        let mut meta = IngestMetadata::new().client(true);
        if let Some(relay) = relay.filter(|relay| relay.len() <= 232) {
            meta = meta.relay(relay);
        }
        self.db
            .process_event_with(&message, meta)
            .map_err(public_error)
    }

    pub(crate) fn seen_on_relay(&self, id: EventId, relay: &str) -> Result<bool, SocialError> {
        let transaction = Transaction::new(&self.db).map_err(public_error)?;
        match self.db.get_note_by_id(&transaction, id.as_bytes()) {
            Ok(note) => Ok(note.relays(&transaction).any(|url| url == relay)),
            Err(nostrdb::Error::NotFound) => Ok(false),
            Err(error) => Err(public_error(error)),
        }
    }

    pub(crate) fn subscribe_event(&self, id: EventId) -> Result<SubscriptionStream, SocialError> {
        let filter = Filter::new().ids([id.as_bytes()]).build();
        let subscription = self.db.subscribe(&[filter]).map_err(public_error)?;
        Ok(subscription.stream(&self.db).notes_per_await(1))
    }

    pub(crate) fn reconcile_items_from(
        &self,
        filter: &NostrFilter,
        max: i32,
        relay: Option<&str>,
    ) -> Result<Option<Vec<(EventId, Timestamp)>>, SocialError> {
        let mut filter = crate::presentation::native_filter(filter)?;
        if let Some(relay) = relay {
            filter = Filter::copy_from(&filter).relays([relay]).build();
        }
        let transaction = Transaction::new(&self.db).map_err(public_error)?;
        let rows = self
            .db
            .query(&transaction, &[filter], max + 1)
            .map_err(public_error)?;
        if rows.len() > max as usize {
            return Ok(None);
        }
        Ok(Some(
            rows.into_iter()
                .map(|row| {
                    (
                        EventId::from_byte_array(*row.note.id()),
                        Timestamp::from_secs(row.note.created_at()),
                    )
                })
                .collect(),
        ))
    }

    pub(crate) fn latest(&self, coordinate: &Coordinate) -> Result<Option<Event>, SocialError> {
        let mut filter = crate::protocol::replacement_filter(coordinate);
        if coordinate.identifier.len() > 246 {
            filter.generic_tags.clear();
        }
        let transaction = Transaction::new(&self.db).map_err(public_error)?;
        let mut latest: Option<Event> = None;
        let ndb = crate::presentation::native_filter(&filter)?;
        let rows = self
            .db
            .query(&transaction, &[ndb], 4097)
            .map_err(public_error)?;
        if rows.len() == 4097 {
            return Err(SocialError::PublicStorage);
        }
        for row in rows {
            let json = row
                .note
                .json_with_bufsize(MAX_EVENT_BYTES * 2)
                .map_err(public_error)?;
            let event = admit_event(&json)?;
            if event.coordinate().as_ref() == Some(coordinate)
                && latest
                    .as_ref()
                    .is_none_or(|current| crate::protocol::wins(&event, current))
            {
                latest = Some(event);
            }
        }
        Ok(latest)
    }

    pub(crate) fn withdrawn(&self, event: &Event) -> Result<bool, SocialError> {
        let transaction = Transaction::new(&self.db).map_err(public_error)?;
        let mut filters = vec![
            Filter::new()
                .kinds([5])
                .authors([event.pubkey.as_bytes()])
                .since(event.created_at.as_secs())
                .events([event.id.as_bytes()])
                .build(),
        ];
        let coordinate = event
            .coordinate()
            .filter(|_| event.kind.is_addressable())
            .map(|coordinate| coordinate.to_string());
        if let Some(value) = &coordinate {
            let filter = Filter::new()
                .kinds([5])
                .authors([event.pubkey.as_bytes()])
                .since(event.created_at.as_secs());
            filters.push(if value.len() > 246 {
                filter.build()
            } else {
                filter.tags([value.as_str()], 'a').build()
            });
        }
        for row in self
            .db
            .query(&transaction, &filters, 4097)
            .map_err(public_error)?
        {
            let request = admit_event(
                &row.note
                    .json_with_bufsize(MAX_EVENT_BYTES * 2)
                    .map_err(public_error)?,
            )?;
            if crate::protocol::withdraws(&request, event) {
                return Ok(true);
            }
        }
        Ok(false)
    }
}

pub(crate) fn public_error(error: nostrdb::Error) -> SocialError {
    tracing::warn!(category = ?std::mem::discriminant(&error), "public cache operation failed");
    SocialError::PublicStorage
}

pub(crate) fn private_error(error: rusqlite::Error) -> SocialError {
    tracing::warn!(code = ?error.sqlite_error_code(), "private state operation failed");
    SocialError::PrivateStorage
}

pub(crate) struct AccountStore {
    pub(crate) graph: crate::graph::GraphCache,
    pub(crate) public: Option<PublicStore>,
    pub(crate) unconfirmed: Option<EventId>,
    pub(crate) private: Connection,
    pub(crate) directory: PathBuf,
    pub(crate) changes: watch::Sender<u64>,
    pub(crate) cache_epoch: u64,
    pub(crate) moderation: crate::moderation::Moderation,
    pub(crate) lists: crate::lists::ListCache,
    pub(crate) notification_revision: watch::Sender<u64>,
}

impl AccountStore {
    pub(crate) fn open(
        root: &Path,
        account: &str,
        key: Zeroizing<Vec<u8>>,
        cache_mib: u32,
    ) -> Result<Self, SocialError> {
        let directory = root.join(account);
        ensure_directory(&directory)?;
        let private_path = directory.join("private.sqlite3");
        regular_file_or_missing(&private_path)?;
        let mut private = Connection::open(private_path).map_err(private_error)?;
        private
            .busy_timeout(Duration::from_millis(500))
            .map_err(private_error)?;
        let mut raw_key = Zeroizing::new(String::from("x'"));
        use std::fmt::Write;
        for byte in key.iter() {
            write!(raw_key, "{byte:02x}").expect("formatting into String");
        }
        raw_key.push('\'');
        private
            .key::<&str, _>(None, raw_key.as_bytes(), false)
            .map_err(private_error)?;
        drop(raw_key);
        drop(key);
        let _: String = private
            .pragma_query_value(None, "cipher_version", |row| row.get(0))
            .map_err(private_error)?;
        // Read the encrypted schema before making any changes. A wrong key fails here.
        let version: u32 = private
            .pragma_query_value(None, "user_version", |row| row.get(0))
            .map_err(private_error)?;
        if version > 4 {
            return Err(SocialError::UnsupportedSchema);
        }
        if version < 2 {
            let transaction = private.transaction().map_err(private_error)?;
            transaction.execute_batch(
                "CREATE TABLE IF NOT EXISTS signed_events (id TEXT PRIMARY KEY, event TEXT NOT NULL) WITHOUT ROWID;",
            ).map_err(private_error)?;
            crate::routing::migrate(&transaction)?;
            crate::publication::migrate(&transaction)?;
            crate::identity::migrate(&transaction)?;
            crate::sync::migrate(&transaction)?;
            transaction
                .pragma_update(None, "user_version", 2)
                .map_err(private_error)?;
            transaction.commit().map_err(private_error)?;
        }
        if version < 3 {
            let transaction = private.transaction().map_err(private_error)?;
            transaction.execute_batch("CREATE INDEX publication_event ON publications(event_id) WHERE event_id IS NOT NULL;").map_err(private_error)?;
            transaction
                .pragma_update(None, "user_version", 3)
                .map_err(private_error)?;
            transaction.commit().map_err(private_error)?;
        }
        if version < 4 {
            let transaction = private.transaction().map_err(private_error)?;
            crate::moderation::migrate(&transaction)?;
            crate::notifications::migrate(&transaction)?;
            crate::lists::migrate(&transaction)?;
            transaction
                .pragma_update(None, "user_version", 4)
                .map_err(private_error)?;
            transaction.commit().map_err(private_error)?;
        }
        let moderation = crate::moderation::Moderation::load(&private)?;
        // Bound retained signed test events independently of the rebuildable cache.
        let pages: u32 = private
            .pragma_update_and_check(None, "max_page_count", 16_384, |row| row.get(0))
            .map_err(private_error)?;
        if pages != 16_384 {
            return Err(SocialError::PrivateStorage);
        }
        crate::publication::recover(&mut private)?;
        let public_dir = directory.join("public");
        if !public_dir.join("data.mdb").is_file() {
            crate::sync::clear_coverage(&private)?;
        }
        let (changes, _) = watch::channel(0);
        let public = PublicStore::open(&public_dir, cache_mib, Some(changes.clone()))?;
        crate::media::reset_downloads(&directory)?;
        Ok(Self {
            graph: crate::graph::GraphCache::new(account),
            public: Some(public),
            unconfirmed: None,
            private,
            directory,
            changes,
            cache_epoch: 0,
            moderation,
            lists: Default::default(),
            notification_revision: watch::channel(0).0,
        })
    }

    pub(crate) fn public(&self) -> Result<&PublicStore, SocialError> {
        self.public.as_ref().ok_or(SocialError::PublicStorage)
    }

    pub(crate) fn confirm_commit(&mut self, id: EventId) -> Result<Option<String>, SocialError> {
        let committed = self.public()?.event(id)?;
        if committed.is_some() && self.unconfirmed == Some(id) {
            self.unconfirmed = None;
        }
        Ok(committed)
    }

    pub(crate) fn signed(&self, id: EventId) -> Result<Option<String>, SocialError> {
        self.private
            .query_row(
                "SELECT event FROM signed_events WHERE id=?1",
                [id.to_hex()],
                |row| row.get(0),
            )
            .optional()
            .map_err(private_error)
    }

    pub(crate) fn reset_cache(&mut self, cache_mib: u32) -> Result<(), SocialError> {
        self.cache_epoch = self
            .cache_epoch
            .checked_add(1)
            .ok_or(SocialError::Runtime)?;
        crate::sync::clear_coverage(&self.private)?;
        drop(self.public.take());
        let path = self.directory.join("public");
        remove_directory(&path)?;
        self.unconfirmed = None;
        self.lists.0.clear();
        if self.moderation.host_mute_list.is_none() {
            self.moderation.set_mutes(None, &[]);
        }
        self.public = Some(PublicStore::open(
            &path,
            cache_mib,
            Some(self.changes.clone()),
        )?);
        self.notify_views();
        Ok(())
    }

    pub(crate) fn notify_views(&self) {
        self.changes
            .send_modify(|revision| *revision = revision.wrapping_add(1));
    }

    pub(crate) fn notify_notifications(&self) {
        self.notification_revision
            .send_modify(|revision| *revision = revision.wrapping_add(1));
    }

    pub(crate) fn observe_graph_commit(&self, kind: nostr::prelude::Kind) {
        if GRAPH_KINDS.contains(&u64::from(kind.as_u16()))
            && let Some(public) = &self.public
        {
            public
                .graph_revision
                .revision
                .fetch_add(1, Ordering::Release);
            self.notify_views();
        }
    }
}

fn ensure_directory(path: &Path) -> Result<(), SocialError> {
    match path.symlink_metadata() {
        Ok(meta) if meta.file_type().is_dir() => Ok(()),
        Ok(_) => Err(SocialError::Filesystem),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
            std::fs::create_dir_all(path).map_err(|_| SocialError::Filesystem)
        }
        Err(_) => Err(SocialError::Filesystem),
    }
}

fn regular_file_or_missing(path: &Path) -> Result<(), SocialError> {
    match path.symlink_metadata() {
        Ok(meta) if meta.file_type().is_file() => Ok(()),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(()),
        _ => Err(SocialError::Filesystem),
    }
}

pub(crate) fn lock_root(root: &Path) -> Result<std::fs::File, SocialError> {
    ensure_directory(root)?;
    let path = root.join(".lock");
    regular_file_or_missing(&path)?;
    let lock = std::fs::OpenOptions::new()
        .write(true)
        .create(true)
        .truncate(false)
        .open(path)
        .map_err(|_| SocialError::Filesystem)?;
    lock.try_lock().map_err(|error| match error {
        TryLockError::WouldBlock => SocialError::Busy,
        TryLockError::Error(_) => SocialError::Filesystem,
    })?;
    Ok(lock)
}

pub(crate) fn remove_directory(path: &Path) -> Result<(), SocialError> {
    match path.symlink_metadata() {
        Ok(meta) if meta.file_type().is_dir() => {
            std::fs::remove_dir_all(path).map_err(|_| SocialError::Filesystem)
        }
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(()),
        _ => Err(SocialError::Filesystem),
    }
}

#[cfg(test)]
mod tests {
    use futures::StreamExt;
    use nostr::prelude::{EventBuilder, FinalizeEvent, Keys, Kind};

    use super::*;

    #[tokio::test]
    async fn subscriptions_observe_commits_and_release_native_handles() {
        let dir = tempfile::tempdir().unwrap();
        let public = PublicStore::open(dir.path(), 16, None).unwrap();
        let keys = Keys::generate();
        for sequence in 0..32 {
            let event = EventBuilder::new(Kind::TextNote, sequence.to_string())
                .finalize(&keys)
                .unwrap();
            let mut stream = public.subscribe_event(event.id).unwrap();
            assert_eq!(public.db.subscription_count(), 1);
            public.enqueue(&event).unwrap();
            let notified = tokio::time::timeout(Duration::from_secs(2), stream.next())
                .await
                .unwrap();
            assert_eq!(notified.unwrap().len(), 1);
            assert_eq!(
                admit_event(&public.event(event.id).unwrap().unwrap()).unwrap(),
                event
            );
            drop(stream);
            assert_eq!(public.db.subscription_count(), 0);
        }
        let unwanted = EventId::from_byte_array([0xff; 32]);
        let mut stream = public.subscribe_event(unwanted).unwrap();
        assert!(futures::poll!(stream.next()).is_pending());
        drop(stream);
        assert_eq!(public.db.subscription_count(), 0);
    }
}
