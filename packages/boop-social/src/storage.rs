use std::collections::{BTreeMap, BTreeSet, HashMap, VecDeque};
use std::fs::TryLockError;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex, Weak};
use std::time::Duration;

use nostr::prelude::{
    Coordinate, Event, EventId, Filter as NostrFilter, Kind, PublicKey, Signature, Tag, Timestamp,
};
use nostrdb::{
    Config, Filter, IngestMetadata, Ndb, NdbStrVariant, Note, NoteKey, Subscription,
    SubscriptionStream, Transaction,
};
use rusqlite::{Connection, OptionalExtension};
use tokio::sync::watch;
use zeroize::Zeroizing;

use crate::SocialError;
use crate::config::{MAX_EVENT_BYTES, MAX_QUERY_RESULTS};

const GRAPH_KINDS: [u64; 3] = [3, 5, 10000];
const PUBLIC: &str = "public";
const PRUNED: &str = "public-pruned";
const BACKUP: &str = "public-before-prune";
const VIEW_COMMIT_LIMIT: usize = 256;
const MAX_UNCONFIRMED_POSTS: usize = VIEW_COMMIT_LIMIT * 4;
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
    revision: Arc<AtomicU64>,
}

#[derive(Clone)]
pub(crate) struct StoreSignals {
    changes: watch::Sender<u64>,
    notifications: watch::Sender<u64>,
}

impl PublicStore {
    pub(crate) fn open(
        path: &Path,
        cache_mib: u32,
        signals: Option<StoreSignals>,
    ) -> Result<Self, SocialError> {
        ensure_directory(path)?;
        regular_file_or_missing(&path.join("data.mdb"))?;
        regular_file_or_missing(&path.join("lock.mdb"))?;
        let mut config = Config::new()
            .set_mapsize(cache_mib as usize * 1024 * 1024)
            .set_ingester_threads(2)
            .set_ingest_filter(|note| public_note_kind(note).is_ok());
        let observed = signals.is_some();
        let graph_revision = Arc::new(GraphRevision::default());
        if let Some(signals) = signals {
            let graph_revision = graph_revision.clone();
            config = config.set_sub_callback(move |subscription| {
                if subscription == graph_revision.subscription.load(Ordering::Acquire) {
                    graph_revision.revision.fetch_add(1, Ordering::Release);
                    signals
                        .notifications
                        .send_modify(|revision| *revision = revision.wrapping_add(1));
                }
                signals
                    .changes
                    .send_modify(|revision| *revision = revision.wrapping_add(1));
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

    /// Drain before the transaction. A saturated queue can lose notes. Catch
    /// up in chunks and rebuild once, rather than rebuilding for every chunk.
    /// A concurrent writer advances the revision and schedules another read.
    pub(crate) fn take_graph_commits(&self) -> Option<Vec<NoteKey>> {
        let subscription = self.graph_commits?;
        let revision = self.graph_revision();
        let notes = self
            .db
            .poll_for_notes(subscription, VIEW_COMMIT_LIMIT as u32);
        if notes.len() < VIEW_COMMIT_LIMIT {
            return (!notes.is_empty()).then_some(notes);
        }
        while revision == self.graph_revision() {
            if self.db.poll_for_notes(subscription, 1024).len() < 1024 {
                break;
            }
        }
        None
    }

    pub(crate) fn graph_revision_signal(&self) -> Arc<AtomicU64> {
        self.graph_revision.revision.clone()
    }

    pub(crate) fn event(&self, id: EventId) -> Result<Option<String>, SocialError> {
        Ok(self.typed_event(id)?.map(|event| event.as_json()))
    }

    pub(crate) fn typed_event(&self, id: EventId) -> Result<Option<Event>, SocialError> {
        let transaction = Transaction::new(&self.db).map_err(public_error)?;
        read_event(&self.db, &transaction, id)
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
            .filter(|row| public_note_kind(&row.note).is_ok())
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
        let mut filter = native_filter(filter)?;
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
}

pub(crate) fn native_filter(filter: &NostrFilter) -> Result<Filter, SocialError> {
    let ids = filter.ids.as_ref().map_or(0, BTreeSet::len)
        + filter.authors.as_ref().map_or(0, BTreeSet::len);
    let tag_bytes = filter
        .generic_tags
        .values()
        .flatten()
        .map(|value| value.len() + 8)
        .sum::<usize>();
    let tag_count = filter
        .generic_tags
        .values()
        .map(BTreeSet::len)
        .sum::<usize>();
    let data = ids * 32 + tag_bytes + filter.search.as_ref().map_or(0, String::len);
    let elements = (ids + tag_count + 24) * 8;
    // The native builder splits each 4 KiB page into element and data arenas.
    let pages = 1 + (data / 3072).max(elements / 1024);
    if pages > 256 || filter.generic_tags.len() > 4 {
        return Err(SocialError::InvalidConfiguration);
    }
    // The native JSON parser copies escaped tag and search strings without unescaping.
    let mut out = Filter::new_with_capacity(pages as i32);
    if let Some(ids) = &filter.ids {
        out = out.ids(ids.iter().map(EventId::as_bytes));
    }
    if let Some(authors) = &filter.authors {
        out = out.authors(authors.iter().map(PublicKey::as_bytes));
    }
    if let Some(kinds) = &filter.kinds {
        out = out.kinds(kinds.iter().map(|kind| u64::from(kind.as_u16())));
    }
    if let Some(since) = filter.since {
        out = out.since(since.as_secs());
    }
    if let Some(until) = filter.until {
        // NostrDB seeks and matches an exclusive upper time bound.
        out = out.until(until.as_secs().saturating_add(1));
    }
    if let Some(limit) = filter.limit {
        out = out.limit(limit as u64);
    }
    if let Some(search) = &filter.search {
        if search.contains('\0') {
            return Err(SocialError::InvalidConfiguration);
        }
        out = out.search(search);
    }
    for (name, tags) in &filter.generic_tags {
        out.start_tag_field(name.as_char())
            .map_err(|_| SocialError::InvalidConfiguration)?;
        for value in tags.iter() {
            if value.contains('\0') {
                return Err(SocialError::InvalidConfiguration);
            }
            if let Ok(id) = EventId::from_hex(value) {
                out.add_id_element(id.as_bytes())
            } else {
                out.add_str_element(value)
            }
            .map_err(|_| SocialError::InvalidConfiguration)?;
        }
        out.end_field();
    }
    Ok(out.build())
}

pub(crate) fn event_from_note(note: &Note<'_>) -> Result<Event, SocialError> {
    let kind = public_note_kind(note)?;
    let tags = note
        .tags()
        .iter()
        .map(|tag| {
            Tag::parse(tag.into_iter().map(|value| match value.variant() {
                NdbStrVariant::Str(text) => text.to_owned(),
                NdbStrVariant::Id(bytes) => EventId::from_byte_array(*bytes).to_hex(),
            }))
            .map_err(|_| SocialError::InvalidEvent)
        })
        .collect::<Result<Vec<_>, _>>()?;
    Ok(Event::new(
        EventId::from_byte_array(*note.id()),
        PublicKey::from_slice(note.pubkey()).map_err(|_| SocialError::InvalidEvent)?,
        Timestamp::from_secs(note.created_at()),
        kind,
        tags,
        note.content(),
        Signature::from_byte_array(*note.sig()),
    ))
}

fn public_note_kind(note: &Note<'_>) -> Result<Kind, SocialError> {
    if note.is_rumor() {
        return Err(SocialError::InvalidEvent);
    }
    let kind = Kind::from_u16(u16::try_from(note.kind()).map_err(|_| SocialError::InvalidEvent)?);
    crate::protocol::classify(kind)?;
    Ok(kind)
}

pub(crate) fn read_event(
    db: &Ndb,
    transaction: &Transaction,
    id: EventId,
) -> Result<Option<Event>, SocialError> {
    match db.get_note_by_id(transaction, id.as_bytes()) {
        Ok(note) => match event_from_note(&note) {
            Ok(event) => Ok(Some(event)),
            Err(SocialError::InvalidEvent) => Ok(None),
            Err(error) => Err(error),
        },
        Err(nostrdb::Error::NotFound) => Ok(None),
        Err(error) => Err(public_error(error)),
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
    pub(crate) restrict_relays: bool,
    pub(crate) graph: crate::graph::GraphCache,
    pub(crate) public: Option<PublicStore>,
    pub(crate) private: Connection,
    pub(crate) directory: PathBuf,
    pub(crate) cache_pressure_due: Option<tokio::time::Instant>,
    pub(crate) media_leases: HashMap<String, Weak<()>>,
    pub(crate) changes: watch::Sender<u64>,
    view_revision: AtomicU64,
    commit_sequence: u64,
    view_commits: VecDeque<NoteKey>,
    queued_posts: Option<BTreeMap<EventId, bool>>,
    historical_posts: NoteKeys,
    pub(crate) window_boundaries: Vec<Weak<Mutex<WindowArrivals>>>,
    pub(crate) cache_generation: Arc<AtomicU64>,
    pub(crate) active_publication: Option<(String, Arc<crate::SocialCancellation>)>,
    pub(crate) checkpoints: crate::sync::Checkpoints,
    pub(crate) reset_epoch: u64,
    pub(crate) moderation: crate::moderation::Moderation,
    pub(crate) moderation_revision: Arc<AtomicU64>,
    pub(crate) lists: crate::lists::ListCache,
    pub(crate) private_list_revision: Arc<AtomicU64>,
    pub(crate) notification_revision: watch::Sender<u64>,
    pub(crate) notification_delivery: watch::Sender<bool>,
    pub(crate) personalization_revision: Arc<AtomicU64>,
    pub(crate) personalization_changes: watch::Sender<u64>,
    pub(crate) thread_reply_changes: watch::Sender<u64>,
    pub(crate) discover_engagement: watch::Sender<crate::DiscoverEngagementStatus>,
}

#[derive(Default)]
pub(crate) struct WindowArrivals {
    pub(crate) boundary: Option<u64>,
    pub(crate) request: Option<u64>,
    pub(crate) selected_relay: Option<String>,
    pub(crate) accepted_batch: u64,
    history: NoteKeys,
    relay_arrivals: NoteKeys,
    // A response can arrive before its accepted notes become visible to a reader.
    staged: BTreeSet<EventId>,
}

impl WindowArrivals {
    pub(crate) fn arrived_on_selected_relay(&self, key: NoteKey) -> bool {
        self.relay_arrivals.contains(key)
    }

    pub(crate) fn relay_arrival_keys(&self) -> impl Iterator<Item = NoteKey> + '_ {
        self.relay_arrivals.keys()
    }

    pub(crate) fn accept_relay_arrivals(&mut self, batch: u64) {
        if self.accepted_batch != batch {
            self.relay_arrivals = NoteKeys::default();
            self.accepted_batch = batch;
        }
    }

    pub(crate) fn is_history(&self, note: &Note<'_>) -> bool {
        note.key().is_some_and(|key| self.history.contains(key))
            || (!self.staged.is_empty()
                && self.staged.contains(&EventId::from_byte_array(*note.id())))
    }

    pub(crate) fn set_boundary(&mut self, boundary: Option<u64>) {
        if self.boundary != boundary {
            self.history = NoteKeys::default();
            self.staged.clear();
            self.boundary = boundary;
        }
    }
}

#[derive(Default)]
struct NoteKeys(Vec<u64>);

impl NoteKeys {
    fn keys(&self) -> impl Iterator<Item = NoteKey> + '_ {
        self.0
            .iter()
            .copied()
            .enumerate()
            .flat_map(|(word, mut bits)| {
                std::iter::from_fn(move || {
                    if bits == 0 {
                        return None;
                    }
                    let bit = bits.trailing_zeros() as u64;
                    bits &= bits - 1;
                    Some(NoteKey::new(word as u64 * 64 + bit))
                })
            })
    }

    fn contains(&self, key: NoteKey) -> bool {
        let key = key.as_u64() as usize;
        self.0
            .get(key / 64)
            .is_some_and(|word| word & (1 << (key % 64)) != 0)
    }

    fn mark(&mut self, key: NoteKey) -> bool {
        let key = key.as_u64() as usize;
        if self.0.len() <= key / 64 {
            self.0.resize(key / 64 + 1, 0);
        }
        let bit = 1 << (key % 64);
        let changed = self.0[key / 64] & bit == 0;
        self.0[key / 64] |= bit;
        changed
    }
}

#[derive(Clone)]
pub(crate) struct PageAdmission {
    pub(crate) window: Weak<Mutex<WindowArrivals>>,
    pub(crate) request: u64,
}

impl PageAdmission {
    pub(crate) fn admit_cached(
        &self,
        store: &AccountStore,
        relay: &str,
        filter: &NostrFilter,
        operation: &crate::runtime::Operation,
    ) -> Result<(), SocialError> {
        let Some(window) = self.window.upgrade() else {
            return Ok(());
        };
        let mut window = window.lock().unwrap();
        let Some(boundary) = window
            .boundary
            .filter(|_| window.request == Some(self.request))
        else {
            return Ok(());
        };
        let public = store.public()?;
        let txn = Transaction::new(&public.db).map_err(public_error)?;
        let mut indexed = filter.clone();
        indexed.generic_tags.retain(|_, values| {
            values
                .iter()
                .all(|value| value.len() <= crate::presentation::MAX_TAG_INDEX_BYTES)
        });
        let needs_verification = indexed != *filter;
        let native = Filter::copy_from(&native_filter(&indexed)?)
            .relays([relay])
            .build();
        let mut changed = false;
        let mut scanned = 0usize;
        public
            .db
            .try_fold(&txn, &[native], Ok(()), |_, note| {
                scanned += 1;
                if scanned.is_multiple_of(64)
                    && let Err(error) = operation.check()
                {
                    return std::ops::ControlFlow::Break(Err(error));
                }
                let key = note.key().expect("transactional note key");
                if (key.as_u64() > boundary || window.arrived_on_selected_relay(key))
                    && store.arrived_through_history(&note)
                {
                    if needs_verification {
                        match event_from_note(&note) {
                            Ok(event)
                                if filter.match_event(
                                    &event,
                                    nostr::prelude::MatchEventOptions::default(),
                                ) => {}
                            Ok(_) => return std::ops::ControlFlow::Continue(Ok(())),
                            Err(error) => return std::ops::ControlFlow::Break(Err(error)),
                        }
                    }
                    changed |= window.history.mark(key);
                }
                std::ops::ControlFlow::Continue(Ok(()))
            })
            .map_err(public_error)??;
        drop(window);
        if changed {
            store.notify_views();
        }
        Ok(())
    }

    fn enqueue(
        &self,
        public: &PublicStore,
        event: &Event,
        relay: Option<&str>,
    ) -> Result<(), SocialError> {
        let Some(window) = self.window.upgrade() else {
            return public.enqueue_from(event, relay);
        };
        let mut window = window.lock().unwrap();
        let Some(boundary) = window
            .boundary
            .filter(|_| window.request == Some(self.request))
        else {
            return public.enqueue_from(event, relay);
        };
        if window.staged.len() >= MAX_UNCONFIRMED_POSTS {
            let txn = Transaction::new(&public.db).map_err(public_error)?;
            let mut staged = std::mem::take(&mut window.staged);
            staged.retain(|id| {
                if let Ok(key) = public.db.get_notekey_by_id(&txn, id.as_bytes()) {
                    if key.as_u64() > boundary {
                        window.history.mark(key);
                    }
                    false
                } else {
                    true
                }
            });
            window.staged = staged;
        }
        if window.staged.len() >= MAX_UNCONFIRMED_POSTS {
            return Err(SocialError::CommitUnconfirmed);
        }
        public.enqueue_from(event, relay)?;
        window.staged.insert(event.id);
        Ok(())
    }
}

pub(crate) fn last_note_key(db: &Ndb, transaction: &Transaction) -> Result<u64, SocialError> {
    // In this cache NostrDB appends dense note keys from one. Pruning rebuilds
    // the sequence, so these positions have meaning only in their cache epoch.
    let exists = |key| match db.get_note_by_key(transaction, NoteKey::new(key)) {
        Ok(_) => Ok(true),
        Err(nostrdb::Error::NotFound) => Ok(false),
        Err(error) => Err(public_error(error)),
    };
    let (mut low, mut high) = (0, 1u64);
    while exists(high)? {
        low = high;
        high = high.checked_mul(2).ok_or(SocialError::PublicStorage)?;
    }
    while high - low > 1 {
        let mid = low + (high - low) / 2;
        if exists(mid)? {
            low = mid;
        } else {
            high = mid;
        }
    }
    Ok(low)
}

#[derive(Clone, Copy, Default)]
pub(crate) struct ViewRevision {
    local: u64,
    commits: u64,
}

pub(crate) enum ViewChanges {
    None,
    Events(Vec<Event>),
    Invalidated,
}

impl AccountStore {
    pub(crate) fn relay_observed(&self, id: EventId, relay: &str) -> Result<(), SocialError> {
        let public = self.public()?;
        let transaction = Transaction::new(&public.db).map_err(public_error)?;
        let note = public
            .db
            .get_note_by_id(&transaction, id.as_bytes())
            .map_err(public_error)?;
        if u16::try_from(note.kind())
            .is_ok_and(|kind| crate::presentation::POST_KINDS.contains(&kind))
        {
            let key = note.key().expect("transactional note key");
            for window in self.window_boundaries.iter().filter_map(Weak::upgrade) {
                let mut window = window.lock().unwrap();
                if window.selected_relay.as_deref() == Some(relay)
                    && window
                        .boundary
                        .is_some_and(|boundary| key.as_u64() <= boundary)
                {
                    window.relay_arrivals.mark(key);
                }
            }
        }
        self.notify_views();
        Ok(())
    }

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
        const SCHEMA_VERSION: u32 = 16;
        if !matches!(version, 0 | 9..=SCHEMA_VERSION) {
            return Err(SocialError::UnsupportedSchema);
        }
        private
            .pragma_update(None, "secure_delete", "ON")
            .map_err(private_error)?;
        if version != SCHEMA_VERSION {
            let schema = private.transaction().map_err(private_error)?;
            if version == 0 {
                schema.execute_batch(
                "CREATE TABLE signed_events (id TEXT PRIMARY KEY, event TEXT NOT NULL) WITHOUT ROWID;",
            ).map_err(private_error)?;
                crate::routing::migrate(&schema)?;
                crate::publication::migrate(&schema)?;
                crate::identity::migrate(&schema)?;
                crate::sync::migrate(&schema)?;
                crate::moderation::migrate(&schema)?;
                crate::notifications::migrate(&schema)?;
                crate::lists::migrate(&schema)?;
                crate::compose::migrate(&schema)?;
            } else if version == 9 {
                crate::sync::migrate_retention(&schema)?;
            }
            if version < 11 {
                crate::personalization::migrate(&schema)?;
            }
            if version < 12 {
                crate::media_cache::migrate(&schema)?;
            }
            if version < 13 {
                crate::notifications::migrate_delivery(&schema)?;
            }
            if version < 14 {
                crate::settings::migrate(&schema)?;
            }
            if version < 15 {
                crate::personalization::migrate_recent_affinity(&schema)?;
            }
            if version != 0 {
                crate::publication::migrate_copies(&schema)?;
            }
            crate::private_events::migrate(&schema)?;
            crate::private_replies::migrate(&schema)?;
            schema
                .pragma_update(None, "user_version", SCHEMA_VERSION)
                .map_err(private_error)?;
            schema.commit().map_err(private_error)?;
        }
        let moderation = crate::moderation::Moderation::load(&private)?;
        let discover_engagement = watch::channel(crate::DiscoverEngagementStatus {
            level: crate::settings::load(&private)?,
            revision: 0,
        })
        .0;
        // SQLite may retain a larger existing file until its free pages are reclaimed.
        private
            .pragma_update(None, "max_page_count", 16_384)
            .map_err(private_error)?;
        let public_dir = directory.join(PUBLIC);
        let backup = directory.join(BACKUP);
        if !public_dir.join("data.mdb").is_file() && backup.is_dir() {
            crate::sync::clear_coverage(&private)?;
            crate::routing::clear_discovery(&private)?;
            remove_directory(&public_dir)?;
            std::fs::rename(&backup, &public_dir).map_err(|_| SocialError::Filesystem)?;
        }
        remove_directory(&directory.join(PRUNED))?;
        if !public_dir.join("data.mdb").is_file() {
            crate::sync::clear_coverage(&private)?;
            crate::routing::clear_discovery(&private)?;
        }
        let changes = watch::channel(0).0;
        let notification_revision = watch::channel(0).0;
        let notification_delivery =
            watch::channel(crate::notifications::delivery_enabled(&private)?).0;
        let personalization_changes = watch::channel(0).0;
        let signals = StoreSignals {
            changes: changes.clone(),
            notifications: notification_revision.clone(),
        };
        let public = match PublicStore::open(&public_dir, cache_mib, Some(signals.clone())) {
            Ok(public) => public,
            Err(_) if backup.is_dir() => {
                crate::sync::clear_coverage(&private)?;
                crate::routing::clear_discovery(&private)?;
                remove_directory(&public_dir)?;
                std::fs::rename(&backup, &public_dir).map_err(|_| SocialError::Filesystem)?;
                PublicStore::open(&public_dir, cache_mib, Some(signals))?
            }
            Err(error) => return Err(error),
        };
        let viewer = PublicKey::from_hex(account).map_err(|_| SocialError::InvalidConfiguration)?;
        crate::publication::recover(&mut private)?;
        crate::publication::maintain(&private)?;
        remove_directory(&backup)?;
        crate::media::reset_downloads(&directory)?;
        crate::media_cache::recover(&directory, &private)?;
        Ok(Self {
            viewer,
            restrict_relays: false,
            graph: crate::graph::GraphCache::new(viewer),
            public: Some(public),
            private,
            directory,
            cache_pressure_due: None,
            media_leases: HashMap::new(),
            changes,
            view_revision: AtomicU64::new(0),
            commit_sequence: 0,
            view_commits: VecDeque::new(),
            queued_posts: Some(BTreeMap::new()),
            historical_posts: NoteKeys::default(),
            window_boundaries: Vec::new(),
            cache_generation: Default::default(),
            reset_epoch: 0,
            active_publication: None,
            checkpoints: Default::default(),
            moderation,
            moderation_revision: Arc::new(AtomicU64::new(0)),
            lists: Default::default(),
            private_list_revision: Arc::default(),
            notification_revision,
            notification_delivery,
            personalization_revision: Arc::default(),
            personalization_changes,
            thread_reply_changes: watch::channel(0).0,
            discover_engagement,
        })
    }

    fn arrived_through_history(&self, note: &Note<'_>) -> bool {
        note.key()
            .is_some_and(|key| self.historical_posts.contains(key))
            || self.queued_posts.as_ref().is_some_and(|queued| {
                queued.get(&EventId::from_byte_array(*note.id())) == Some(&true)
            })
    }

    pub(crate) fn committed_post(&mut self, id: EventId) -> Result<(), SocialError> {
        if let Some(queued) = &mut self.queued_posts
            && queued.remove(&id) == Some(true)
        {
            let public = self.public.as_ref().ok_or(SocialError::PublicStorage)?;
            let txn = Transaction::new(&public.db).map_err(public_error)?;
            self.historical_posts.mark(
                public
                    .db
                    .get_notekey_by_id(&txn, id.as_bytes())
                    .map_err(public_error)?,
            );
        }
        Ok(())
    }

    pub(crate) fn enqueue_event(
        &mut self,
        event: &Event,
        relay: Option<&str>,
        page: Option<&PageAdmission>,
    ) -> Result<(), SocialError> {
        let public = self.public.as_ref().ok_or(SocialError::PublicStorage)?;
        if !crate::presentation::POST_KINDS.contains(&event.kind.as_u16()) {
            return public.enqueue_from(event, relay);
        }
        let Some(queued) = &mut self.queued_posts else {
            return if page.is_some() {
                Err(SocialError::CommitUnconfirmed)
            } else {
                public.enqueue_from(event, relay)
            };
        };
        if queued.contains_key(&event.id) {
            return public.enqueue_from(event, relay);
        }
        if queued.len() >= MAX_UNCONFIRMED_POSTS {
            let txn = Transaction::new(&public.db).map_err(public_error)?;
            queued.retain(|id, historical| {
                let Ok(key) = public.db.get_notekey_by_id(&txn, id.as_bytes()) else {
                    return true;
                };
                if *historical {
                    self.historical_posts.mark(key);
                }
                false
            });
            if queued.len() >= MAX_UNCONFIRMED_POSTS {
                if page.is_some() {
                    return Err(SocialError::CommitUnconfirmed);
                }
                // A write no longer fits in the ledger. Until cache replacement, a
                // missing note cannot prove that this is its first enqueue.
                public.enqueue_from(event, relay)?;
                self.queued_posts = None;
                return Ok(());
            }
        }
        if let Some(page) = page {
            page.enqueue(public, event, relay)?;
        } else {
            public.enqueue_from(event, relay)?;
        }
        queued.insert(event.id, page.is_some());
        Ok(())
    }

    pub(crate) fn public(&self) -> Result<&PublicStore, SocialError> {
        self.public.as_ref().ok_or(SocialError::PublicStorage)
    }

    pub(crate) fn read_view(&self) -> Result<crate::presentation::ReadView<'_>, SocialError> {
        crate::presentation::ReadView::new(&self.public()?.db, &self.private, self.viewer, false)
    }

    pub(crate) fn withdrawn(&self, event: &Event) -> Result<bool, SocialError> {
        Ok(self.read_view()?.withdrawals(&[event])?.contains(&event.id))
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
        if changed {
            self.private_list_revision.fetch_add(1, Ordering::Release);
        }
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
        crate::media_cache::clear(self)?;
        crate::sync::clear_coverage(&self.private)?;
        crate::routing::clear_discovery(&self.private)?;
        self.invalidate_cache()?;
        self.reset_epoch = self.cache_epoch();
        drop(self.public.take());
        clear_public_files(&self.directory)?;
        self.public = Some(PublicStore::open(
            &self.directory.join(PUBLIC),
            cache_mib,
            Some(self.signals()),
        )?);
        self.notify_views();
        Ok(())
    }

    pub(crate) fn compact_cache(
        &mut self,
        cache_mib: u32,
        operation: &crate::runtime::Operation,
    ) -> Result<(), SocialError> {
        self.compact_cache_retaining(cache_mib, &[crate::notifications::RETAIN], operation)
    }

    pub(crate) fn public_cache_under_pressure(&self, cache_mib: u32) -> Option<bool> {
        Self::allocated_public_bytes(&self.directory.join(PUBLIC))
            .map(|bytes| bytes >= u64::from(cache_mib) * 1024 * 1024 * 7 / 8)
    }

    fn allocated_public_bytes(directory: &Path) -> Option<u64> {
        #[cfg(unix)]
        {
            use std::os::unix::fs::MetadataExt;
            std::fs::metadata(directory.join("data.mdb"))
                .ok()
                .map(|file| file.blocks().saturating_mul(512))
        }
        #[cfg(not(unix))]
        {
            // The mapped file's logical length can be preallocated. On these
            // platforms maintenance is triggered by an unconfirmed write.
            let _ = directory;
            None
        }
    }

    pub(crate) fn compact_cache_under_pressure(
        &mut self,
        cache_mib: u32,
        operation: &crate::runtime::Operation,
    ) -> Result<(), SocialError> {
        self.compact_cache_retaining(
            cache_mib,
            &[48, 24, 6, 1].map(jiff::SignedDuration::from_hours),
            operation,
        )
    }

    fn compact_cache_retaining(
        &mut self,
        cache_mib: u32,
        retention: &[jiff::SignedDuration],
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
            .read_view()?
            .latest(&Coordinate::new(Kind::ContactList, viewer))?;
        let now = crate::time::now();
        let mut retain_since = now;
        let mut keep = vec![
            Filter::new().authors([viewer.as_bytes()]).build(),
            Filter::new().kinds([5]).build(),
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
                            .kinds([0, 3, 10000, 10002])
                            .build()
                    }),
            );
        }
        let copy = (|| {
            let source = &self.public()?.db;
            let mut retention = retention.iter().peekable();
            while let Some(span) = retention.next() {
                retain_since = crate::time::shift(now, -*span);
                let cutoff = crate::time::to_nostr(retain_since).as_secs();
                keep.push(Filter::new().since(cutoff).build());
                source
                    .prune(pruned.to_str().ok_or(SocialError::Filesystem)?, &keep)
                    .map_err(public_error)?;
                operation.check()?;
                let target_bytes = u64::from(cache_mib) * 1024 * 1024 * 3 / 4;
                if retention.peek().is_none()
                    || Self::allocated_public_bytes(&pruned)
                        .is_some_and(|bytes| bytes <= target_bytes)
                {
                    break;
                }
                keep.pop();
                remove_directory(&pruned)?;
            }
            let target = PublicStore::open(&pruned, cache_mib, None)?;
            let before = Transaction::new(source).map_err(public_error)?;
            let after = Transaction::new(&target.db).map_err(public_error)?;
            let handles = self
                .window_boundaries
                .iter()
                .filter_map(Weak::upgrade)
                .collect::<Vec<_>>();
            let mut boundaries = handles
                .iter()
                .map(|handle| (handle.lock().unwrap(), WindowArrivals::default()))
                .collect::<Vec<_>>();
            // Prune can skip a note when a native index write fails. Check the replacement
            // before preserving any coverage that depends on those notes.
            let mut historical_posts = NoteKeys::default();
            let complete = source
                .all(&before, &keep, |note| {
                    if operation.check().is_err() {
                        return false;
                    }
                    let Ok(new_key) = target.db.get_notekey_by_id(&after, note.id()) else {
                        return false;
                    };
                    if u16::try_from(note.kind())
                        .is_ok_and(|kind| crate::presentation::POST_KINDS.contains(&kind))
                    {
                        if self.arrived_through_history(&note) {
                            historical_posts.mark(new_key);
                        }
                        let key = note.key().expect("transactional note").as_u64();
                        for (previous, next) in &mut boundaries {
                            if previous
                                .arrived_on_selected_relay(note.key().expect("transactional note"))
                            {
                                next.relay_arrivals.mark(new_key);
                            }
                            if let Some(boundary) = previous.boundary {
                                if key <= boundary {
                                    next.boundary =
                                        Some(next.boundary.unwrap_or(0).max(new_key.as_u64()));
                                } else if previous.is_history(&note) {
                                    // The new boundary is finalized after all notes have been visited.
                                    next.boundary.get_or_insert(0);
                                    next.history.mark(new_key);
                                }
                            }
                        }
                    }
                    true
                })
                .map_err(public_error)?;
            operation.check()?;
            if !complete {
                return Err(SocialError::PublicStorage);
            }
            Ok((
                historical_posts,
                handles
                    .iter()
                    .cloned()
                    .zip(boundaries.into_iter().map(|(previous, mut next)| {
                        next.request = previous.request;
                        next.selected_relay.clone_from(&previous.selected_relay);
                        next.accepted_batch = previous.accepted_batch;
                        if previous.boundary.is_some() {
                            next.boundary.get_or_insert(0);
                        }
                        next
                    }))
                    .collect::<Vec<_>>(),
            ))
        })();
        let (historical_posts, boundaries) = match copy {
            Ok(copy) => copy,
            Err(error) => {
                remove_directory(&pruned)?;
                return Err(error);
            }
        };
        crate::sync::clear_pruned_coverage(&self.private, retain_since)?;
        crate::routing::clear_discovery(&self.private)?;
        self.invalidate_cache()?;
        drop(self.public.take());
        let replace = (|| -> Result<PublicStore, SocialError> {
            std::fs::rename(&active, &backup).map_err(|_| SocialError::Filesystem)?;
            std::fs::rename(&pruned, &active).map_err(|_| SocialError::Filesystem)?;
            PublicStore::open(&active, cache_mib, Some(self.signals()))
        })();
        match replace {
            Ok(public) => {
                self.historical_posts = historical_posts;
                for (handle, next) in boundaries {
                    let mut current = handle.lock().unwrap();
                    if current.request.is_some() {
                        *current = next;
                    }
                }
                self.public = Some(public);
                self.notify_views();
                remove_directory(&backup)
            }
            Err(error) => {
                if backup.is_dir() {
                    remove_directory(&active)?;
                    std::fs::rename(&backup, &active).map_err(|_| SocialError::Filesystem)?;
                }
                self.public = Some(PublicStore::open(&active, cache_mib, Some(self.signals()))?);
                self.notify_views();
                Err(error)
            }
        }
    }

    pub(crate) fn cache_epoch(&self) -> u64 {
        self.cache_generation.load(Ordering::Acquire)
    }

    fn signals(&self) -> StoreSignals {
        StoreSignals {
            changes: self.changes.clone(),
            notifications: self.notification_revision.clone(),
        }
    }

    fn invalidate_cache(&mut self) -> Result<(), SocialError> {
        let epoch = self
            .cache_epoch()
            .checked_add(1)
            .ok_or(SocialError::Runtime)?;
        self.cache_generation.store(epoch, Ordering::Release);
        self.view_commits.clear();
        self.queued_posts = Some(BTreeMap::new());
        self.historical_posts = NoteKeys::default();
        self.commit_sequence += 1;
        self.lists.0.clear();
        self.private_list_revision.fetch_add(1, Ordering::Release);
        self.moderation.invalidate_mutes();
        self.notify_moderation();
        Ok(())
    }

    pub(crate) fn notify_thread_replies(&self) {
        self.thread_reply_changes
            .send_modify(|revision| *revision = revision.wrapping_add(1));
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
                // A full native queue can drop commits without reporting the loss.
                // Invalidate incremental cursors and wake the next drain.
                self.commit_sequence += 1;
                self.notify_views();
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
    ) -> Result<ViewChanges, SocialError> {
        let current = self.collect_view_commits();
        let new_commits = (current.commits - before.commits) as usize;
        let check_all = current.local != before.local || new_commits > self.view_commits.len();
        *before = current;
        if check_all {
            return Ok(ViewChanges::Invalidated);
        }
        if new_commits == 0 {
            return Ok(ViewChanges::None);
        }
        let public = self.public()?;
        let transaction = Transaction::new(&public.db).map_err(public_error)?;
        let mut events = Vec::new();
        for key in self.view_commits.iter().rev().take(new_commits) {
            match public.db.get_note_by_key(&transaction, *key) {
                Ok(note) if !interested(&note) => continue,
                Ok(note) if note.kind() == Kind::Reaction.as_u16() as u32 && events.len() < 32 => {
                    events.push(event_from_note(&note)?);
                }
                _ => return Ok(ViewChanges::Invalidated),
            }
        }
        if events.is_empty() {
            Ok(ViewChanges::None)
        } else {
            Ok(ViewChanges::Events(events))
        }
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
            if interested(&note) {
                events.push(event_from_note(&note)?);
            }
        }
        Ok((current, Some(events)))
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
}

pub(crate) fn ensure_directory(path: &Path) -> Result<(), SocialError> {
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

    #[test]
    fn encrypted_checkpoints_keep_integer_seconds_and_decode_as_jiff_timestamps() {
        let dir = tempfile::tempdir().unwrap();
        let account = Keys::generate().public_key().to_hex();
        let open =
            || AccountStore::open(dir.path(), &account, Zeroizing::new(vec![37; 32]), 16).unwrap();
        let db = open();
        let at = jiff::Timestamp::from_second(2_200_000_001).unwrap();
        db.private
            .execute(
                "INSERT INTO private_inbox(relay,through) VALUES('wss://test.invalid/',?1)",
                [at.as_second()],
            )
            .unwrap();
        drop(db);
        let db = open();
        let (storage, value): (String, jiff::Timestamp) = db
            .private
            .query_row(
                "SELECT typeof(through),through FROM private_inbox",
                [],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )
            .unwrap();
        assert_eq!(storage, "integer");
        assert_eq!(value, at);
        assert!(
            db.private
                .query_row("SELECT 9223372036854775807", [], |row| row
                    .get::<_, jiff::Timestamp>(0))
                .is_err()
        );
    }

    #[test]
    fn migrations_preserve_existing_encrypted_account_state() {
        for version in [9, 10, 11, 12, 13, 14, 15] {
            let dir = tempfile::tempdir().unwrap();
            let keys = Keys::generate();
            let account = keys.public_key().to_hex();
            let open =
                || AccountStore::open(dir.path(), &account, Zeroizing::new(vec![42; 32]), 16);
            let store = open().unwrap();
            let draft_id = "00000000000000000000000000000001";
            let draft = r#"{"Post":{"post":{"text":"Retained pre-upgrade draft","hashtags":[],"mentioned_authors":[],"sensitive":false}}}"#;
            store
                .private
                .execute(
                    "INSERT INTO social_drafts(id,updated_at,content) VALUES (?1,100,?2)",
                    rusqlite::params![draft_id, draft],
                )
                .unwrap();
            store.private.execute_batch(
                "DROP TABLE private_replies;
                 DROP TABLE private_inbox;
                 DROP TABLE private_envelopes;
                 DROP TABLE publication_envelopes;
                 DROP INDEX publication_reply;
                 ALTER TABLE publications DROP COLUMN reply_parent;
                 ALTER TABLE publications DROP COLUMN private_post_id;
                 INSERT INTO publications(token,request,unsigned_event,created_at,event_id)
                    VALUES('existing','digest','',100,lower(hex(randomblob(32))));
                 INSERT INTO publication_relays(token,url,state,attempts) VALUES('existing','wss://test.invalid/','acknowledged',2);"
            ).unwrap();
            if version < 14 {
                store
                    .private
                    .execute_batch("DROP TABLE discover_engagement;")
                    .unwrap();
            }
            if version < 13 {
                store
                    .private
                    .execute_batch("DROP TABLE social_notification_preferences;")
                    .unwrap();
            }
            if version < 12 {
                store
                    .private
                    .execute_batch("DROP TABLE public_media_cache;")
                    .unwrap();
            }
            if version < 11 {
                store
                    .private
                    .execute_batch(
                        "DROP TABLE personalization_settings;
                 DROP TABLE personalization_affinity;
                 DROP TABLE personalization_hidden;
                 DROP TABLE personalization_mutations;",
                    )
                    .unwrap();
            } else if version == 15 {
                store
                    .private
                    .execute(
                        "INSERT INTO personalization_affinity VALUES(1,'ceramics',2.5,100,2.5)",
                        [],
                    )
                    .unwrap();
            } else {
                store
                    .private
                    .execute_batch(
                        "INSERT INTO personalization_affinity VALUES(1,'ceramics',2.5,100,1.0);
                         ALTER TABLE personalization_affinity DROP COLUMN recent;",
                    )
                    .unwrap();
            }
            if version == 9 {
                store
                    .private
                    .execute_batch(
                        "DROP INDEX relay_coverage_lru;
                     ALTER TABLE relay_coverage DROP COLUMN last_used;",
                    )
                    .unwrap();
            }
            store
                .private
                .pragma_update(None, "user_version", version)
                .unwrap();
            drop(store);

            let upgraded = open().unwrap();
            let prior = crate::publication::status(&upgraded.private, "existing")
                .unwrap()
                .unwrap();
            assert_eq!(prior.state, crate::PublicationState::Acknowledged);
            assert_eq!(prior.relays[0].attempts, 2);
            assert!(!prior.relays[0].sender_copy);
            assert!(prior.private_post_id.is_none());
            if version >= 11 {
                let weights: (f64, f64) = upgraded
                    .private
                    .query_row(
                        "SELECT score,recent FROM personalization_affinity WHERE feature='ceramics'",
                        [],
                        |row| Ok((row.get(0)?, row.get(1)?)),
                    )
                    .unwrap();
                assert_eq!(weights, (2.5, 2.5));
            }
            let retained: String = upgraded
                .private
                .query_row(
                    "SELECT content FROM social_drafts WHERE id=?1",
                    [draft_id],
                    |row| row.get(0),
                )
                .unwrap();
            assert_eq!(retained, draft);
            assert!(!*upgraded.notification_delivery.borrow());
            assert_eq!(
                upgraded.discover_engagement.borrow().level,
                crate::DiscoverEngagement::Low
            );
            assert!(
                upgraded
                    .private
                    .prepare("SELECT key FROM public_media_cache")
                    .is_ok()
            );
            assert!(
                crate::personalization::Personalization::load(&upgraded.private, 0)
                    .unwrap()
                    .enabled()
            );
        }
    }

    #[test]
    fn media_cache_reset_failure_keeps_public_store_open() {
        let dir = tempfile::tempdir().unwrap();
        let keys = Keys::generate();
        let mut store = AccountStore::open(
            dir.path(),
            &keys.public_key().to_hex(),
            Zeroizing::new(vec![42; 32]),
            16,
        )
        .unwrap();
        let epoch = store.cache_epoch();
        store
            .private
            .execute("DROP TABLE public_media_cache", [])
            .unwrap();

        assert!(store.reset_cache(16).is_err());
        assert_eq!(store.cache_epoch(), epoch);
        assert!(store.read_view().is_ok());
    }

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

        let contacts = EventBuilder::new(Kind::ContactList, "")
            .tag(Tag::public_key(Keys::generate().public_key()))
            .finalize(&keys)
            .unwrap();
        // Only the native writer sees this commit. No session operation is waiting for it.
        store.public().unwrap().enqueue(&contacts).unwrap();

        tokio::time::timeout(Duration::from_secs(1), notifications.changed())
            .await
            .expect("relationship changes wake notification observers")
            .unwrap();
        assert_ne!(*notifications.borrow_and_update(), before);
    }

    #[tokio::test]
    async fn saturated_commit_queue_invalidates_incremental_readers() {
        let dir = tempfile::tempdir().unwrap();
        let keys = Keys::generate();
        let mut store = AccountStore::open(
            dir.path(),
            &keys.public_key().to_hex(),
            Zeroizing::new(vec![42; 32]),
            16,
        )
        .unwrap();
        let before = store.collect_view_commits();
        let public = store.public().unwrap();
        let mut commits = public
            .db
            .subscribe(&[Filter::new().build()])
            .unwrap()
            .stream(&public.db)
            .notes_per_await(1);
        for number in 0..=VIEW_COMMIT_LIMIT {
            let event = EventBuilder::new(Kind::TextNote, number.to_string())
                .finalize(&keys)
                .unwrap();
            public.enqueue(&event).unwrap();
        }
        tokio::time::timeout(Duration::from_secs(5), async {
            for _ in 0..=VIEW_COMMIT_LIMIT {
                commits.next().await.unwrap();
            }
        })
        .await
        .unwrap();
        drop(commits);
        let (_, incremental) = store.committed_since(before, |_| true).unwrap();
        assert!(incremental.is_none());
    }

    #[test]
    fn own_list_and_out_of_order_withdrawal_survive_cache_reset() {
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
            .custom_created_at(Timestamp::from_secs(99))
            .finalize(&keys)
            .unwrap();
        let mut store = open();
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

    #[test]
    fn unsupported_private_schema_is_left_intact() {
        let dir = tempfile::tempdir().unwrap();
        let viewer = Keys::generate().public_key().to_hex();
        let open = || AccountStore::open(dir.path(), &viewer, Zeroizing::new(vec![42; 32]), 16);
        let store = open().unwrap();
        store
            .private
            .pragma_update(None, "user_version", 8)
            .unwrap();
        let path = store.directory.join("private.sqlite3");
        drop(store);
        let original = std::fs::read(&path).unwrap();
        assert!(matches!(open(), Err(SocialError::UnsupportedSchema)));
        assert_eq!(std::fs::read(path).unwrap(), original);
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
                crate::protocol::admit(&public.event(event.id).unwrap().unwrap()).unwrap(),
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
