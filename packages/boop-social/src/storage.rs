use std::collections::VecDeque;
use std::fs::TryLockError;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::time::Duration;

use nostr::prelude::{
    Coordinate, Event, EventId, Filter as NostrFilter, Kind, PublicKey, Timestamp,
};
use nostrdb::{
    Config, Filter, IngestMetadata, Ndb, Note, NoteKey, Subscription, SubscriptionStream,
    Transaction,
};
use rusqlite::{Connection, OptionalExtension};
use tokio::sync::watch;
use zeroize::Zeroizing;

use crate::SocialError;
use crate::config::{MAX_EVENT_BYTES, MAX_QUERY_RESULTS};
pub(crate) use crate::protocol::admit as admit_event;

const GRAPH_KINDS: [u64; 3] = [3, 5, 10000];
const PUBLIC: &str = "public";
const PRUNED: &str = "public-pruned";
const BACKUP: &str = "public-before-prune";
const VIEW_COMMIT_LIMIT: usize = 256;
pub(crate) const MAX_RELAY_PROVENANCE_BYTES: usize = 232;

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
    pending: AtomicBool,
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
                    && crate::presentation::event_from_note(note)
                        .is_ok_and(|event| crate::protocol::validate_cached_payload(&event).is_ok())
            });
        let observed = changes.is_some();
        let graph_revision = Arc::new(GraphRevision::default());
        if let Some(changes) = changes {
            let graph_revision = graph_revision.clone();
            config = config.set_sub_callback(move |subscription| {
                if subscription == graph_revision.subscription.load(Ordering::Acquire) {
                    graph_revision.revision.fetch_add(1, Ordering::Release);
                    graph_revision.pending.store(true, Ordering::Release);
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
        if let Some(subscription) = self.graph_commits
            && self.graph_revision.pending.swap(false, Ordering::AcqRel)
            && self
                .db
                .poll_for_notes(subscription, VIEW_COMMIT_LIMIT as u32)
                .len()
                == VIEW_COMMIT_LIMIT
        {
            // NostrDB only invokes the callback when a note fits in its queue.
            self.graph_revision.pending.store(true, Ordering::Release);
            self.graph_revision.revision.fetch_add(1, Ordering::Release);
        }
        self.graph_revision.revision.load(Ordering::Acquire)
    }

    pub(crate) fn event(&self, id: EventId) -> Result<Option<String>, SocialError> {
        Ok(self.typed_event(id)?.map(|event| event.as_json()))
    }

    pub(crate) fn typed_event(&self, id: EventId) -> Result<Option<Event>, SocialError> {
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
                crate::presentation::event_from_note(&note).map(Some)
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
        if let Some(subscription) = self.graph_commits {
            self.db.poll_for_notes(subscription, 64);
        }
        let message = format!("[\"EVENT\",{}]", event.as_json());
        let mut meta = IngestMetadata::new().client(true);
        if let Some(relay) = relay {
            if relay.len() > MAX_RELAY_PROVENANCE_BYTES {
                return Err(SocialError::UnsafeRelay);
            }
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
            let event = crate::presentation::event_from_note(&row.note)?;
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
}

pub(crate) fn public_error(error: nostrdb::Error) -> SocialError {
    tracing::warn!(category = ?std::mem::discriminant(&error), "public cache operation failed");
    SocialError::PublicStorage
}

pub(crate) fn private_error(error: rusqlite::Error) -> SocialError {
    tracing::warn!(code = ?error.sqlite_error_code(), "private state operation failed");
    if error.sqlite_error_code() == Some(rusqlite::ErrorCode::DiskFull) {
        SocialError::PrivateStorageFull
    } else {
        SocialError::PrivateStorage
    }
}

pub(crate) struct AccountStore {
    pub(crate) viewer: PublicKey,
    pub(crate) graph: crate::graph::GraphCache,
    pub(crate) public: Option<PublicStore>,
    pub(crate) private: Connection,
    pub(crate) directory: PathBuf,
    pub(crate) changes: watch::Sender<u64>,
    view_revision: AtomicU64,
    commit_sequence: u64,
    view_commits: VecDeque<NoteKey>,
    notification_commits: VecDeque<EventId>,
    pub(crate) cache_generation: Arc<AtomicU64>,
    pub(crate) reset_epoch: u64,
    pub(crate) moderation: crate::moderation::Moderation,
    pub(crate) moderation_revision: Arc<AtomicU64>,
    pub(crate) lists: crate::lists::ListCache,
    pub(crate) notification_revision: watch::Sender<u64>,
}

#[derive(Clone, Copy, Default)]
pub(crate) struct ViewRevision {
    local: u64,
    commits: u64,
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
        if version > 8 {
            return Err(SocialError::UnsupportedSchema);
        }
        private
            .pragma_update(None, "secure_delete", "ON")
            .map_err(private_error)?;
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
        if version < 5 {
            let transaction = private.transaction().map_err(private_error)?;
            crate::compose::migrate(&transaction)?;
            crate::publication::migrate_receipts(&transaction)?;
            crate::notifications::migrate_delivery(&transaction)?;
            crate::sync::migrate_progress(&transaction)?;
            transaction
                .pragma_update(None, "user_version", 5)
                .map_err(private_error)?;
            transaction.commit().map_err(private_error)?;
        }
        let moderation = crate::moderation::Moderation::load(&private)?;
        // SQLite may retain a larger existing file until its free pages are reclaimed.
        private
            .pragma_update(None, "max_page_count", 16_384)
            .map_err(private_error)?;
        let public_dir = directory.join(PUBLIC);
        let backup = directory.join(BACKUP);
        if !public_dir.join("data.mdb").is_file() && backup.is_dir() {
            crate::sync::clear_coverage(&private)?;
            remove_directory(&public_dir)?;
            std::fs::rename(&backup, &public_dir).map_err(|_| SocialError::Filesystem)?;
        }
        remove_directory(&directory.join(PRUNED))?;
        if !public_dir.join("data.mdb").is_file() {
            crate::sync::clear_coverage(&private)?;
        }
        let (changes, _) = watch::channel(0);
        let public = match PublicStore::open(&public_dir, cache_mib, Some(changes.clone())) {
            Ok(public) => public,
            Err(_) if backup.is_dir() => {
                crate::sync::clear_coverage(&private)?;
                remove_directory(&public_dir)?;
                std::fs::rename(&backup, &public_dir).map_err(|_| SocialError::Filesystem)?;
                PublicStore::open(&public_dir, cache_mib, Some(changes.clone()))?
            }
            Err(error) => return Err(error),
        };
        let viewer = PublicKey::from_hex(account).map_err(|_| SocialError::InvalidConfiguration)?;
        if version < 6 {
            use std::ops::ControlFlow;
            let update = private.transaction().map_err(private_error)?;
            crate::lists::migrate_withdrawals(&update)?;
            crate::notifications::migrate_resolution(&update)?;
            crate::sync::migrate_stable_scopes(&update)?;
            let read = Transaction::new(&public.db).map_err(public_error)?;
            let filter = Filter::new()
                .authors([viewer.as_bytes()])
                .kinds(crate::protocol::supported_kinds().filter_map(|kind| {
                    (kind == Kind::EventDeletion || crate::lists::is_list(kind))
                        .then_some(u64::from(kind.as_u16()))
                }))
                .build();
            public
                .db
                .try_fold(&read, &[filter], Ok(()), |_, note| {
                    let result = crate::presentation::event_from_note(&note).and_then(|event| {
                        if crate::protocol::validate(&event).is_err() {
                            return Err(SocialError::PublicStorage);
                        }
                        crate::lists::retain_identity_event(&update, viewer, &event).map(|_| ())
                    });
                    match result {
                        Ok(()) => ControlFlow::Continue(Ok(())),
                        Err(error) => ControlFlow::Break(Err(error)),
                    }
                })
                .map_err(public_error)??;
            update
                .pragma_update(None, "user_version", 6)
                .map_err(private_error)?;
            update.commit().map_err(private_error)?;
        }
        if version < 7 {
            let update = private.transaction().map_err(private_error)?;
            update.execute_batch(
                "ALTER TABLE publication_relays
                    ADD COLUMN local_pending INTEGER NOT NULL DEFAULT 0 CHECK (local_pending IN (0, 1));
                 ALTER TABLE publication_relays ADD COLUMN local_due_at INTEGER;
                 ALTER TABLE publication_relays ADD COLUMN local_attempts INTEGER NOT NULL DEFAULT 0;
                 CREATE INDEX publication_local_due ON publication_relays(local_due_at)
                    WHERE local_pending=1;
                 UPDATE publication_relays SET local_pending=1, local_due_at=0
                    WHERE state='acknowledged' AND EXISTS (
                        SELECT 1 FROM publications p JOIN signed_events s ON s.id=p.event_id
                        WHERE p.token=publication_relays.token
                    );",
            ).map_err(private_error)?;
            update
                .pragma_update(None, "user_version", 7)
                .map_err(private_error)?;
            update.commit().map_err(private_error)?;
        }
        if version < 8 {
            let update = private.transaction().map_err(private_error)?;
            crate::identity::migrate_receipt_ordering(&update)?;
            update
                .pragma_update(None, "user_version", 8)
                .map_err(private_error)?;
            update.commit().map_err(private_error)?;
        }
        crate::publication::recover(&mut private)?;
        crate::publication::maintain(&private)?;
        remove_directory(&backup)?;
        crate::media::reset_downloads(&directory)?;
        Ok(Self {
            viewer,
            graph: crate::graph::GraphCache::new(account),
            public: Some(public),
            private,
            directory,
            changes,
            view_revision: AtomicU64::new(0),
            commit_sequence: 0,
            view_commits: VecDeque::new(),
            notification_commits: VecDeque::new(),
            cache_generation: Default::default(),
            reset_epoch: 0,
            moderation,
            moderation_revision: Arc::new(AtomicU64::new(0)),
            lists: Default::default(),
            notification_revision: watch::channel(0).0,
        })
    }

    pub(crate) fn public(&self) -> Result<&PublicStore, SocialError> {
        self.public.as_ref().ok_or(SocialError::PublicStorage)
    }

    pub(crate) fn withdrawn(&self, event: &Event) -> Result<bool, SocialError> {
        let read = crate::presentation::ReadView::new(
            &self.public()?.db,
            &self.private,
            self.viewer,
            false,
        )?;
        Ok(read.withdrawals(&[event])?.contains(&event.id))
    }

    pub(crate) fn retain_identity_event(&mut self, event: &Event) -> Result<bool, SocialError> {
        if event.pubkey != self.viewer
            || !(crate::lists::is_list(event.kind) || event.kind == Kind::EventDeletion)
        {
            return Ok(false);
        }
        crate::protocol::validate(event)?;
        let transaction = self.private.transaction().map_err(private_error)?;
        let changed = crate::lists::retain_identity_event(&transaction, self.viewer, event)?;
        transaction.commit().map_err(private_error)?;
        Ok(changed)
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
        crate::sync::clear_coverage(&self.private)?;
        self.invalidate_cache()?;
        self.reset_epoch = self.cache_epoch();
        drop(self.public.take());
        clear_public_files(&self.directory)?;
        self.public = Some(PublicStore::open(
            &self.directory.join(PUBLIC),
            cache_mib,
            Some(self.changes.clone()),
        )?);
        self.notify_views();
        Ok(())
    }

    pub(crate) fn compact_cache(
        &mut self,
        cache_mib: u32,
        operation: &crate::runtime::Operation,
    ) -> Result<(), SocialError> {
        self.public()?;
        let viewer = self.viewer;
        let active = self.directory.join(PUBLIC);
        let pruned = self.directory.join(PRUNED);
        let backup = self.directory.join(BACKUP);
        remove_directory(&pruned)?;
        remove_directory(&backup)?;
        let own_contacts = self
            .public()?
            .latest(&Coordinate::new(Kind::ContactList, viewer))?;
        let retain_since = crate::time::shift(crate::time::now(), -crate::notifications::RETAIN);
        let cutoff = crate::time::to_nostr(retain_since).as_secs();
        let mut keep = vec![
            Filter::new().authors([viewer.as_bytes()]).build(),
            Filter::new().since(cutoff).build(),
        ];
        if let Some(contacts) = own_contacts
            && !contacts.is_expired()
            && !self.withdrawn(&contacts)?
        {
            let follows = contacts
                .tags
                .public_keys()
                .collect::<std::collections::BTreeSet<_>>();
            keep.extend(
                follows
                    .into_iter()
                    .collect::<Vec<_>>()
                    .chunks(64)
                    .map(|batch| {
                        Filter::new()
                            .authors(batch.iter().map(|key| key.as_bytes()))
                            .kinds([0, 3, 5, 10000, 10002])
                            .build()
                    }),
            );
        }
        let copy = (|| {
            let source = &self.public()?.db;
            source
                .prune(pruned.to_str().ok_or(SocialError::Filesystem)?, &keep)
                .map_err(public_error)?;
            operation.check()?;
            let target = PublicStore::open(&pruned, cache_mib, None)?;
            let before = Transaction::new(source).map_err(public_error)?;
            let after = Transaction::new(&target.db).map_err(public_error)?;
            // Prune can skip a note when a native index write fails. Check the replacement
            // before preserving any coverage that depends on those notes.
            let complete = source
                .all(&before, &keep, |note| {
                    operation.check().is_ok() && target.db.get_note_by_id(&after, note.id()).is_ok()
                })
                .map_err(public_error)?;
            operation.check()?;
            if !complete {
                return Err(SocialError::PublicStorage);
            }
            Ok(())
        })();
        if let Err(error) = copy {
            remove_directory(&pruned)?;
            return Err(error);
        }
        crate::sync::clear_pruned_coverage(&self.private, retain_since)?;
        self.invalidate_cache()?;
        drop(self.public.take());
        let replace = (|| -> Result<PublicStore, SocialError> {
            std::fs::rename(&active, &backup).map_err(|_| SocialError::Filesystem)?;
            std::fs::rename(&pruned, &active).map_err(|_| SocialError::Filesystem)?;
            PublicStore::open(&active, cache_mib, Some(self.changes.clone()))
        })();
        match replace {
            Ok(public) => {
                self.public = Some(public);
                self.notify_views();
                remove_directory(&backup)
            }
            Err(error) => {
                if backup.is_dir() {
                    remove_directory(&active)?;
                    std::fs::rename(&backup, &active).map_err(|_| SocialError::Filesystem)?;
                }
                self.public = Some(PublicStore::open(
                    &active,
                    cache_mib,
                    Some(self.changes.clone()),
                )?);
                self.notify_views();
                Err(error)
            }
        }
    }

    pub(crate) fn cache_epoch(&self) -> u64 {
        self.cache_generation.load(Ordering::Acquire)
    }

    fn invalidate_cache(&mut self) -> Result<(), SocialError> {
        let epoch = self
            .cache_epoch()
            .checked_add(1)
            .ok_or(SocialError::Runtime)?;
        self.cache_generation.store(epoch, Ordering::Release);
        self.view_commits.clear();
        self.notification_commits.clear();
        self.lists.0.clear();
        self.moderation.invalidate_mutes();
        self.notify_moderation();
        Ok(())
    }

    pub(crate) fn notify_views(&self) {
        self.view_revision.fetch_add(1, Ordering::Release);
        self.changes
            .send_modify(|revision| *revision = revision.wrapping_add(1));
    }

    pub(crate) fn collect_view_commits(&mut self) -> ViewRevision {
        if let Some(public) = &self.public
            && let Some(subscription) = public.commits
        {
            let notes = public
                .db
                .poll_for_notes(subscription, VIEW_COMMIT_LIMIT as u32);
            if notes.len() == VIEW_COMMIT_LIMIT {
                self.changes
                    .send_modify(|revision| *revision = revision.wrapping_add(1));
            }
            self.commit_sequence += notes.len() as u64;
            self.view_commits.extend(notes);
            let overflow = self.view_commits.len().saturating_sub(VIEW_COMMIT_LIMIT);
            self.view_commits.drain(..overflow);
        }
        ViewRevision {
            local: self.view_revision.load(Ordering::Acquire),
            commits: self.commit_sequence,
        }
    }

    pub(crate) fn view_changed(
        &mut self,
        before: &mut ViewRevision,
        interested: impl Fn(&Note<'_>) -> bool,
    ) -> Result<bool, SocialError> {
        let current = self.collect_view_commits();
        let new_commits = (current.commits - before.commits) as usize;
        let check_all = current.local != before.local || new_commits > self.view_commits.len();
        *before = current;
        if check_all || new_commits == 0 {
            return Ok(check_all);
        }
        let public = self.public()?;
        let transaction = Transaction::new(&public.db).map_err(public_error)?;
        for key in self.view_commits.iter().rev().take(new_commits) {
            match public.db.get_note_by_key(&transaction, *key) {
                Ok(note) if !interested(&note) => continue,
                _ => return Ok(true),
            }
        }
        Ok(false)
    }

    pub(crate) fn committed_since(
        &mut self,
        previous: ViewRevision,
        interested: impl Fn(&Note<'_>) -> bool,
    ) -> Result<(ViewRevision, Option<Vec<Event>>), SocialError> {
        let current = self.collect_view_commits();
        let count = (current.commits - previous.commits) as usize;
        if count > self.view_commits.len() {
            return Ok((current, None));
        }
        if count == 0 {
            return Ok((current, Some(Vec::new())));
        }
        let public = self.public()?;
        let transaction = Transaction::new(&public.db).map_err(public_error)?;
        let mut events = Vec::new();
        for key in self
            .view_commits
            .iter()
            .skip(self.view_commits.len() - count)
        {
            let note = public
                .db
                .get_note_by_key(&transaction, *key)
                .map_err(public_error)?;
            let id = EventId::from_byte_array(*note.id());
            if interested(&note) && !self.notification_commits.contains(&id) {
                events.push(crate::presentation::event_from_note(&note)?);
            }
        }
        Ok((current, Some(events)))
    }

    pub(crate) fn process_notification_commit(&mut self, event: &Event) -> Result<(), SocialError> {
        if !self.notification_commits.contains(&event.id) {
            crate::notifications::committed(self, self.viewer, event)?;
            if self.notification_commits.len() == VIEW_COMMIT_LIMIT {
                self.notification_commits.pop_front();
            }
            self.notification_commits.push_back(event.id);
        }
        Ok(())
    }

    pub(crate) fn notify_notifications(&self) {
        self.notification_revision
            .send_modify(|revision| *revision = revision.wrapping_add(1));
    }

    pub(crate) fn notify_moderation(&self) {
        self.moderation_revision.fetch_add(1, Ordering::Release);
        self.notify_views();
        self.notify_notifications();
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
            // Relationship changes can alter notification visibility without adding a row.
            self.notify_notifications();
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

pub(crate) fn clear_public_files(directory: &Path) -> Result<(), SocialError> {
    for part in [BACKUP, PRUNED, PUBLIC] {
        remove_directory(&directory.join(part))?;
    }
    Ok(())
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
    use nostr::prelude::{EventBuilder, FinalizeEvent, Keys, Kind, Tag};

    use super::*;

    #[tokio::test]
    async fn graph_commit_wakes_notification_observers_without_a_new_notification() {
        let dir = tempfile::tempdir().unwrap();
        let keys = Keys::generate();
        let store = AccountStore::open(
            dir.path(),
            &keys.public_key().to_hex(),
            Zeroizing::new(vec![42; 32]),
            16,
        )
        .unwrap();
        let mut notifications = store.notification_revision.subscribe();
        let before = *notifications.borrow_and_update();

        store.observe_graph_commit(Kind::ContactList);

        tokio::time::timeout(Duration::from_secs(1), notifications.changed())
            .await
            .expect("relationship changes wake notification observers")
            .unwrap();
        assert_ne!(*notifications.borrow_and_update(), before);
    }

    #[rstest::rstest]
    #[case::cancelled_before_public_ingestion(false)]
    #[case::recovery_of_public_commit_from_version_five(true)]
    #[tokio::test]
    async fn own_list_and_out_of_order_withdrawal_survive_cache_reset(#[case] legacy: bool) {
        use nostr::nips::nip44;

        let dir = tempfile::tempdir().unwrap();
        let keys = Keys::generate();
        let owner = keys.public_key();
        let account = owner.to_hex();
        let open =
            || AccountStore::open(dir.path(), &account, Zeroizing::new(vec![42; 32]), 16).unwrap();
        let list = EventBuilder::new(
            Kind::Bookmarks,
            nip44::encrypt(keys.secret_key(), &owner, "[]", nip44::Version::V2).unwrap(),
        )
        .custom_created_at(Timestamp::from_secs(100))
        .finalize(&keys)
        .unwrap();
        let deletion = EventBuilder::new(Kind::EventDeletion, "")
            .tags([Tag::event(list.id)])
            .custom_created_at(Timestamp::from_secs(101))
            .finalize(&keys)
            .unwrap();
        let mut store = open();
        if legacy {
            store
                .private
                .execute_batch(
                    "DROP TABLE own_withdrawals;
                 DROP TABLE social_notification_pending;
                 DROP TABLE social_notification_resolution_state;
                 ALTER TABLE relay_coverage DROP COLUMN coverage_since;
                 DROP INDEX publication_local_due;
                 ALTER TABLE publication_relays DROP COLUMN local_pending;
                 ALTER TABLE publication_relays DROP COLUMN local_due_at;
                 ALTER TABLE publication_relays DROP COLUMN local_attempts;
                 ALTER TABLE host_identity_receipts DROP COLUMN base_created_at;
                 ALTER TABLE host_identity_receipts DROP COLUMN base_event_id;
                 PRAGMA user_version=5;",
                )
                .unwrap();
            let public = store.public().unwrap();
            for event in [&deletion, &list] {
                let mut stream = public.subscribe_event(event.id).unwrap();
                public.enqueue(event).unwrap();
                tokio::time::timeout(Duration::from_secs(2), stream.next())
                    .await
                    .unwrap()
                    .unwrap();
                assert_eq!(public.typed_event(event.id).unwrap().as_ref(), Some(event));
            }
        } else {
            assert!(store.retain_identity_event(&deletion).unwrap());
            assert!(store.retain_identity_event(&list).unwrap());
            assert!(!store.retain_identity_event(&list).unwrap());
            assert!(
                store
                    .public()
                    .unwrap()
                    .typed_event(list.id)
                    .unwrap()
                    .is_none()
            );
        }
        drop(store);
        let mut store = open();
        store.reset_cache(16).unwrap();
        let coordinate = list.coordinate().unwrap();
        assert_eq!(
            crate::lists::authoritative_head(&store.private, &coordinate, None).unwrap(),
            Some(list.clone())
        );
        assert_eq!(
            crate::lists::retained_head(&store.private, &coordinate, None).unwrap(),
            None
        );
        assert!(store.withdrawn(&list).unwrap());
        let replacement = EventBuilder::new(Kind::Bookmarks, list.content.clone())
            .custom_created_at(Timestamp::from_secs(102))
            .finalize(&keys)
            .unwrap();
        assert!(store.retain_identity_event(&replacement).unwrap());
        assert_eq!(
            crate::lists::retained_head(&store.private, &coordinate, None).unwrap(),
            Some(replacement)
        );
    }

    #[rstest::rstest]
    #[case::missing_active_database(false)]
    #[case::corrupt_active_database(true)]
    #[tokio::test]
    async fn interrupted_cache_replacement_recovers_the_readable_backup(#[case] corrupt: bool) {
        let dir = tempfile::tempdir().unwrap();
        let keys = Keys::generate();
        let account = keys.public_key().to_hex();
        let open =
            || AccountStore::open(dir.path(), &account, Zeroizing::new(vec![42; 32]), 16).unwrap();
        let store = open();
        store.private.execute(
            "INSERT INTO relay_coverage(relay,scope,through) VALUES ('wss://example.test', 'test', 42)",
            [],
        ).unwrap();
        let event = EventBuilder::new(Kind::TextNote, "cache before prune")
            .finalize(&keys)
            .unwrap();
        let public = store.public().unwrap();
        let mut commit = public.subscribe_event(event.id).unwrap();
        public.enqueue(&event).unwrap();
        tokio::time::timeout(Duration::from_secs(2), commit.next())
            .await
            .unwrap()
            .unwrap();
        drop(commit);
        drop(store);
        let account_dir = dir.path().join(&account);
        let active = account_dir.join(PUBLIC);
        std::fs::rename(&active, account_dir.join(BACKUP)).unwrap();
        std::fs::create_dir(&active).unwrap();
        if corrupt {
            std::fs::write(active.join("data.mdb"), "incomplete cache replacement").unwrap();
        }

        let recovered = open();
        assert_eq!(
            recovered.public().unwrap().typed_event(event.id).unwrap(),
            Some(event)
        );
        assert!(!account_dir.join(BACKUP).exists());
        assert_eq!(
            recovered
                .private
                .query_row("SELECT count(*) FROM relay_coverage", [], |row| row
                    .get::<_, i64>(0))
                .unwrap(),
            0,
        );
    }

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
