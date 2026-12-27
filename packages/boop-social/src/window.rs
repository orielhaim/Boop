use std::collections::{BTreeMap, BTreeSet, VecDeque};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex, Weak};
use std::time::Duration;

use jiff::{SignedDuration, Timestamp};
use nostr::prelude::{
    Event, EventId, Filter, Kind, MatchEventOptions, PublicKey, SingleLetterTag,
    Timestamp as NostrTimestamp,
};
use tokio::sync::{Notify, OwnedSemaphorePermit, watch};
use tokio_util::sync::CancellationToken;

use crate::feed::{FeedNetwork, FeedQuery, Key, PageSelection, Source};
use crate::host::parse_account;
use crate::presentation::{ReadView, Target, engagement_filters};
use crate::runtime::Operation;
use crate::storage::{AccountStore, PageAdmission, ViewChanges, ViewRevision, WindowArrivals};
use crate::sync::{HISTORY_STEP, History, WindowHistoryLane};
use crate::thread::{ThreadCommand, ThreadLayout};
use crate::time;
use crate::{
    ContentTarget, FeedSource, PostView, SocialCancellation, SocialError, SocialSession,
    ThreadContext,
};

const MAX_WINDOW: usize = 120;
const WINDOW_BACKTRACK_ROWS: usize = 8;
const WINDOW_VIEWPORT_ROWS: usize = 20;
const DISCOVER_ORDER_LIMIT: usize = 8192;
const MAX_THREAD: usize = 80;
const COALESCE: Duration = Duration::from_millis(40);
pub(crate) const PENDING_LIMIT: usize = 99;
pub(crate) const INITIAL_HISTORY: SignedDuration = SignedDuration::from_hours(24);
static NEXT_GENERATION: Mutex<u64> = Mutex::new(1);

#[derive(Clone, Copy, Debug, PartialEq, Eq, uniffi::Record, serde::Serialize)]
pub struct WindowRevision {
    #[serde(serialize_with = "crate::browsing::decimal")]
    pub generation: u64,
    #[serde(serialize_with = "crate::browsing::decimal")]
    pub sequence: u64,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, uniffi::Enum, serde::Serialize)]
#[serde(rename_all = "snake_case")]
pub enum WindowSync {
    Local,
    Syncing,
    Current,
    Partial,
    Offline,
    Suspended,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, uniffi::Enum)]
pub enum WindowActivity {
    Suspended,
    Visible,
    Focused,
    Preparing,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, uniffi::Enum, serde::Serialize)]
#[serde(rename_all = "snake_case")]
pub enum WindowContinuation {
    Ready,
    Searchable,
    Preparing,
    Unavailable,
    Exhausted,
}

impl WindowContinuation {
    fn next(state: &State, cached: bool, network: &FeedNetwork) -> Self {
        if cached {
            Self::Ready
        } else if state.discover.local_more {
            Self::Searchable
        } else if *network == FeedNetwork::Local
            || (state.history_complete && state.history.since == Timestamp::UNIX_EPOCH)
        {
            Self::Exhausted
        } else if state.sync == WindowSync::Offline
            || (state.seek_older && state.sync == WindowSync::Partial)
        {
            Self::Unavailable
        } else if state.seek_older {
            Self::Preparing
        } else {
            Self::Searchable
        }
    }
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, uniffi::Record, serde::Serialize)]
pub struct PendingContent {
    /// Eligible new rows observed, capped at 99.
    pub count: u32,
    /// The bounded scan could not establish an exact count.
    pub more: bool,
    /// Eligibility may have changed. A reveal can revisit previously cached rows.
    pub eligibility_changed: bool,
}

#[derive(Clone, Debug, PartialEq, Eq, uniffi::Record)]
pub struct WindowNavigation {
    pub revision: WindowRevision,
    pub target: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Eq, uniffi::Record, serde::Serialize)]
pub struct WindowInfo {
    pub anchor: Option<String>,
    /// More rows are cached before this slice in the window's display order.
    pub previous_cached: bool,
    /// More rows are cached after this slice in the window's display order.
    pub next_cached: bool,
    pub next: WindowContinuation,
    pub sync: WindowSync,
    pub thread: Option<ThreadContext>,
    pub pending: PendingContent,
}

#[derive(Clone, Debug, PartialEq, Eq, uniffi::Record, serde::Serialize)]
pub struct WindowSnapshot {
    pub revision: WindowRevision,
    pub info: WindowInfo,
    pub posts: Vec<PostView>,
}

#[derive(Clone, Debug, PartialEq, Eq, uniffi::Record, serde::Serialize)]
pub struct WindowDelta {
    pub revision: WindowRevision,
    #[serde(serialize_with = "crate::browsing::decimal")]
    pub previous_sequence: u64,
    pub info: Option<WindowInfo>,
    pub upserted: Vec<PostView>,
    pub removed: Vec<String>,
    pub order: Option<Vec<String>>,
}

#[derive(Clone, Debug, PartialEq, Eq, uniffi::Enum, serde::Serialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum WindowUpdate {
    Snapshot { snapshot: WindowSnapshot },
    Delta { delta: WindowDelta },
}

enum WindowSource {
    Feed(Source),
    Thread(ContentTarget),
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct Plan {
    pub(crate) filters: Vec<Filter>,
    pub(crate) local_filters: Vec<Filter>,
    pub(crate) authority: Option<Filter>,
    pub(crate) network: FeedNetwork,
    pub(crate) route_related: bool,
    pub(crate) missing: Vec<Filter>,
    pub(crate) related: Vec<Filter>,
    pub(crate) thread_live: Vec<Filter>,
    pub(crate) thread_author: Option<PublicKey>,
    pub(crate) engagement: BTreeMap<String, Vec<Filter>>,
    pub(crate) engagement_hints: BTreeMap<String, Vec<String>>,
    pub(crate) reference_demands: BTreeMap<String, Vec<(Target, Option<String>)>>,
    pub(crate) poll_votes: Vec<crate::polls::VoteScope>,
    pub(crate) hints: Vec<String>,
}

impl Default for Plan {
    fn default() -> Self {
        Self {
            filters: Vec::new(),
            local_filters: Vec::new(),
            authority: None,
            network: FeedNetwork::Local,
            route_related: true,
            missing: Vec::new(),
            related: Vec::new(),
            thread_live: Vec::new(),
            thread_author: None,
            engagement: BTreeMap::new(),
            engagement_hints: BTreeMap::new(),
            reference_demands: BTreeMap::new(),
            poll_votes: Vec::new(),
            hints: Vec::new(),
        }
    }
}

impl Plan {
    fn observes(&self, note: &nostrdb::Note<'_>, viewer: PublicKey) -> bool {
        let Ok(kind) = u16::try_from(note.kind()).map(Kind::from) else {
            return true;
        };
        if matches!(
            kind,
            Kind::ContactList | Kind::MuteList | Kind::EventDeletion
        ) || (note.pubkey() == viewer.as_bytes() && crate::lists::is_list(kind))
        {
            return true;
        }
        if self.network == FeedNetwork::Discovery && kind == Kind::Reaction {
            return true;
        }
        let possible = self
            .filters
            .iter()
            .chain(&self.local_filters)
            .chain(&self.authority)
            .chain(&self.missing)
            .chain(&self.related)
            .chain(self.poll_votes.iter().map(|scope| &scope.filter))
            .filter(|filter| {
                filter
                    .kinds
                    .as_ref()
                    .is_none_or(|kinds| kinds.contains(&kind))
                    && filter.authors.as_ref().is_none_or(|authors| {
                        authors
                            .iter()
                            .any(|author| author.as_bytes() == note.pubkey())
                    })
            });
        let mut event = None;
        for filter in possible {
            if filter.search.is_some() {
                return true;
            }
            let event = event.get_or_insert_with(|| crate::storage::event_from_note(note));
            if !event
                .as_ref()
                .is_ok_and(|event| !filter.match_event(event, MatchEventOptions::default()))
            {
                return true;
            }
        }
        !self.thread_live.is_empty()
            && kind == Kind::TextNote
            && event
                .get_or_insert_with(|| crate::storage::event_from_note(note))
                .as_ref()
                .is_ok_and(|event| {
                    let links = crate::presentation::reply_references(event);
                    links.parent.is_some() && !links.explicit_root
                })
    }
}

fn private_list_coordinate(
    source: &Source,
    viewer: PublicKey,
) -> Option<&nostr::prelude::Coordinate> {
    match source {
        Source::PrivateBookmarks(coordinate) if coordinate.public_key == viewer => Some(coordinate),
        Source::FollowSet(coordinate) if coordinate.public_key == viewer => Some(coordinate),
        _ => None,
    }
}

#[derive(Clone)]
struct State {
    snapshot: Arc<WindowSnapshot>,
    delta: Option<Arc<WindowDelta>>,
    thread_layout: ThreadLayout,
    accepted: Option<u64>,
    accepted_batch: u64,
    accepted_filters: Arc<Vec<Filter>>,
    accepted_moderation: u64,
    discover: DiscoverOrder,
    accepted_interests: u64,
    accepted_discover_engagement: u64,
    keys: Vec<Key>,
    navigation: Option<(u64, Option<EventId>, WindowNavigation)>,
    navigation_target: Option<String>,
    page: usize,
    plan: Arc<Plan>,
    request: u64,
    history: History,
    history_lane: WindowHistoryLane,
    history_complete: bool,
    seek_older: bool,
    older_budget: u8,
    sync: WindowSync,
    reset_epoch: u64,
    visibility: VisibilityRevision,
    view_revision: ViewRevision,
}

#[derive(Clone, Default)]
struct DiscoverOrder {
    keys: Arc<Vec<Key>>,
    start: usize,
    end: usize,
    cursor: Option<Key>,
    ready: Arc<Vec<DiscoverCandidate>>,
    seen_text: Arc<VecDeque<crate::recommend::Fingerprint>>,
    ready_revision: Option<(u64, crate::DiscoverEngagement)>,
    evidence_pending: bool,
    local_more: bool,
}

#[derive(Clone)]
struct DiscoverCandidate {
    key: Key,
    features: crate::recommend::RankingFeatures,
}

struct FeedSlice {
    rows: Vec<(Key, Event)>,
    previous_cached: bool,
    next_cached: bool,
    anchor: Option<String>,
    pending: PendingContent,
}

fn anchor_row(rows: &[(Key, Event)], anchor: Option<&str>) -> Option<usize> {
    let anchor = EventId::from_hex(anchor?).ok()?;
    rows.iter().position(|(key, _)| key.id == anchor)
}

#[derive(Clone, Default)]
struct VisibilityRevision {
    moderation: u64,
    private_list: u64,
    cache: u64,
    expiration: Option<Timestamp>,
    graph: Option<GraphPolicyRevision>,
    discover_engagement: Option<u64>,
}

#[derive(Clone)]
struct GraphPolicyRevision {
    observed: u64,
    current: Arc<AtomicU64>,
    expiration: Option<Timestamp>,
}

#[derive(uniffi::Object)]
pub struct SocialWindow {
    session: Arc<SocialSession>,
    source: WindowSource,
    viewer: PublicKey,
    policy: CancellationToken,
    stop: CancellationToken,
    permit: Mutex<Option<OwnedSemaphorePermit>>,
    state: Mutex<Option<State>>,
    moderation_revision: Arc<AtomicU64>,
    private_list_revision: Option<Arc<AtomicU64>>,
    discover_engagement: Option<watch::Receiver<crate::DiscoverEngagementStatus>>,
    changed: watch::Sender<u64>,
    pub(crate) network_wake: Arc<Notify>,
    activity: Mutex<(WindowActivity, Vec<String>, CancellationToken)>,
    arrivals: Arc<Mutex<WindowArrivals>>,
}

#[uniffi::export]
impl SocialSession {
    pub async fn open_feed(
        self: Arc<Self>,
        source: FeedSource,
        page_size: u32,
        cancellation: Arc<SocialCancellation>,
    ) -> Result<Arc<SocialWindow>, SocialError> {
        self.open_feed_with_activity(source, page_size, cancellation, WindowActivity::Visible)
            .await
    }

    pub async fn open_thread(
        self: Arc<Self>,
        target: ContentTarget,
        limit: u32,
        cancellation: Arc<SocialCancellation>,
    ) -> Result<Arc<SocialWindow>, SocialError> {
        self.open_thread_with_activity(target, limit, cancellation, WindowActivity::Focused)
            .await
    }
}

impl SocialSession {
    pub(crate) async fn open_feed_with_activity(
        self: Arc<Self>,
        source: FeedSource,
        page_size: u32,
        cancellation: Arc<SocialCancellation>,
        activity: WindowActivity,
    ) -> Result<Arc<SocialWindow>, SocialError> {
        let viewer = parse_account(&self.account)?;
        let source = Source::parse(source, viewer, self.options.allow_loopback_relay)?;
        SocialWindow::open(
            self,
            WindowSource::Feed(source),
            viewer,
            page_size,
            cancellation,
            activity,
        )
        .await
    }

    pub(crate) async fn open_thread_with_activity(
        self: Arc<Self>,
        target: ContentTarget,
        limit: u32,
        cancellation: Arc<SocialCancellation>,
        activity: WindowActivity,
    ) -> Result<Arc<SocialWindow>, SocialError> {
        let viewer = parse_account(&self.account)?;
        SocialWindow::open(
            self,
            WindowSource::Thread(target),
            viewer,
            limit,
            cancellation,
            activity,
        )
        .await
    }
}

#[uniffi::export]
impl SocialWindow {
    pub fn snapshot(&self) -> Result<WindowSnapshot, SocialError> {
        self.check()?;
        let (snapshot, visibility) = {
            let guard = self.state.lock().unwrap();
            let state = guard.as_ref().ok_or(SocialError::Closed)?;
            (state.snapshot.clone(), state.visibility.clone())
        };
        let snapshot = (*snapshot).clone();
        self.check()?;
        self.check_visibility(&visibility)?;
        Ok(snapshot)
    }

    /// The revision belongs to the caller. Cancelling a read leaves it available for replay.
    pub async fn observe(
        &self,
        after: WindowRevision,
        cancellation: Arc<SocialCancellation>,
    ) -> Result<WindowUpdate, SocialError> {
        let operation = Operation::new(self.policy.clone(), cancellation, self.stop.clone(), None);
        let mut changed = self.changed.subscribe();
        operation
            .wait(async {
                loop {
                    changed.borrow_and_update();
                    let (snapshot, delta, visibility) = {
                        let guard = self.state.lock().unwrap();
                        let state = guard.as_ref().ok_or(SocialError::Closed)?;
                        (
                            state.snapshot.clone(),
                            state.delta.clone(),
                            state.visibility.clone(),
                        )
                    };
                    if after != snapshot.revision && self.check_visibility(&visibility).is_ok() {
                        let update = match delta {
                            Some(delta)
                                if after.generation == delta.revision.generation
                                    && after.sequence == delta.previous_sequence =>
                            {
                                WindowUpdate::Delta {
                                    delta: (*delta).clone(),
                                }
                            }
                            _ => WindowUpdate::Snapshot {
                                snapshot: (*snapshot).clone(),
                            },
                        };
                        if self.check_visibility(&visibility).is_ok() {
                            return Ok(update);
                        }
                    }
                    changed.changed().await.map_err(|_| SocialError::Closed)?;
                }
            })
            .await
    }

    pub async fn set_anchor(
        self: Arc<Self>,
        revision: WindowRevision,
        id: String,
    ) -> Result<WindowRevision, SocialError> {
        let anchor = EventId::from_hex(&id).map_err(|_| SocialError::InvalidConfiguration)?;
        self.edit(revision, false, move |window, state, _, _| {
            window.check_visibility(&state.visibility)?;
            if !state.snapshot.posts.iter().any(|post| post.id == id) {
                return Err(SocialError::InvalidConfiguration);
            }
            let mut info = state.snapshot.info.clone();
            info.anchor = Some(id);
            state.thread_layout.set_anchor(anchor);
            Self::publish_info(state, info);
            Ok(state.snapshot.revision)
        })
        .await
    }

    /// Expand or move the window forward in display order.
    pub async fn load_next(
        self: Arc<Self>,
        revision: WindowRevision,
    ) -> Result<WindowRevision, SocialError> {
        Ok(self.command(revision, Command::Next).await?.revision)
    }

    /// Expand or move the window backward in display order.
    pub async fn load_previous(
        self: Arc<Self>,
        revision: WindowRevision,
    ) -> Result<WindowRevision, SocialError> {
        Ok(self.command(revision, Command::Previous).await?.revision)
    }

    pub async fn refresh(
        self: Arc<Self>,
        revision: WindowRevision,
    ) -> Result<WindowRevision, SocialError> {
        Ok(self.command(revision, Command::Refresh).await?.revision)
    }

    /// Accept the current cache batch and return its navigation target.
    pub async fn jump_to_start(
        self: Arc<Self>,
        revision: WindowRevision,
    ) -> Result<WindowNavigation, SocialError> {
        self.command(revision, Command::Reveal(None)).await
    }

    /// Reveal a cached reply in this conversation, including a locally published reply.
    pub async fn reveal_reply(
        self: Arc<Self>,
        revision: WindowRevision,
        event_id: String,
    ) -> Result<WindowNavigation, SocialError> {
        if !matches!(&self.source, WindowSource::Thread(_)) {
            return Err(SocialError::InvalidConfiguration);
        }
        let id = EventId::from_hex(&event_id).map_err(|_| SocialError::InvalidEvent)?;
        self.command(revision, Command::Reveal(Some(id))).await
    }

    pub async fn order_replies(
        self: Arc<Self>,
        revision: WindowRevision,
        order: crate::ReplyOrder,
    ) -> Result<WindowRevision, SocialError> {
        if !matches!(&self.source, WindowSource::Thread(_)) {
            return Err(SocialError::InvalidConfiguration);
        }
        self.edit(revision, false, move |window, state, store, op| {
            window.check_visibility(&state.visibility)?;
            if state.thread_layout.order != order {
                state.thread_layout = ThreadLayout::default();
                state.thread_layout.order = order;
                state.navigation = None;
                state.navigation_target = None;
                window.project(state, store, op, None)?;
            }
            Ok(state.snapshot.revision)
        })
        .await
    }

    pub async fn page_private_replies(
        self: Arc<Self>,
        revision: WindowRevision,
        id: String,
        older: bool,
    ) -> Result<WindowRevision, SocialError> {
        self.edit(revision, false, move |window, state, store, op| {
            window.check_visibility(&state.visibility)?;
            let reply = state
                .snapshot
                .info
                .thread
                .as_ref()
                .and_then(|t| {
                    t.private_replies
                        .iter()
                        .find(|r| r.id == id && if older { r.older } else { r.newer })
                })
                .ok_or(SocialError::InvalidConfiguration)?;
            state.thread_layout.private_cursors.insert(
                reply.target.post_id.clone(),
                crate::private_replies::Cursor {
                    created_at: reply.created_at,
                    id,
                    older,
                },
            );
            window.project(state, store, op, None)?;
            Ok(state.snapshot.revision)
        })
        .await
    }

    pub fn set_activity(
        &self,
        activity: WindowActivity,
        mut visible_post_ids: Vec<String>,
    ) -> Result<(), SocialError> {
        self.check()?;
        if visible_post_ids.len() > 40
            || visible_post_ids
                .iter()
                .any(|id| EventId::from_hex(id).is_err())
        {
            return Err(SocialError::InvalidConfiguration);
        }
        if matches!(
            activity,
            WindowActivity::Suspended | WindowActivity::Preparing
        ) || matches!(self.source, WindowSource::Feed(Source::Discover))
        {
            visible_post_ids.clear();
        }
        visible_post_ids
            .iter_mut()
            .for_each(|id| id.make_ascii_lowercase());
        visible_post_ids.sort_unstable();
        visible_post_ids.dedup();
        let mut current = self.activity.lock().unwrap();
        if current.0 != activity || current.1 != visible_post_ids {
            if current.0 != activity {
                current.2.cancel();
                current.2 = self.stop.child_token();
            }
            current.0 = activity;
            current.1 = visible_post_ids;
            self.network_wake.notify_one();
        }
        Ok(())
    }

    pub fn close_window(&self) {
        self.stop.cancel();
        self.state.lock().unwrap().take();
        *self.arrivals.lock().unwrap() = WindowArrivals::default();
        self.permit.lock().unwrap().take();
    }
}

impl Drop for SocialWindow {
    fn drop(&mut self) {
        self.stop.cancel();
    }
}

enum Command {
    Next,
    Previous,
    Refresh,
    Reveal(Option<EventId>),
}

impl SocialWindow {
    async fn open(
        session: Arc<SocialSession>,
        source: WindowSource,
        viewer: PublicKey,
        page_size: u32,
        cancellation: Arc<SocialCancellation>,
        activity: WindowActivity,
    ) -> Result<Arc<Self>, SocialError> {
        let max = if matches!(&source, WindowSource::Feed(_)) {
            40
        } else {
            MAX_THREAD
        };
        let page = page_size as usize;
        if !(1..=max).contains(&page) {
            return Err(SocialError::InvalidConfiguration);
        }
        session
            .run(
                cancellation,
                move |session, operation, network| async move {
                    session.ensure_blocks(&operation).await?;
                    if let WindowSource::Feed(feed) = &source
                        && let Some(coordinate) = private_list_coordinate(feed, viewer)
                    {
                        session.load_private_list(coordinate, &operation).await?;
                    }
                    let permit = session
                        .windows
                        .clone()
                        .try_acquire_owned()
                        .map_err(|_| SocialError::Busy)?;
                    let (policy, current) = session.view_access()?;
                    if !Arc::ptr_eq(&current, &network) {
                        return Err(SocialError::Cancelled);
                    }
                    let stop = policy.child_token();
                    let activity_operation = stop.child_token();
                    let mut state = State::new(page)?;
                    let (changes, moderation_revision, private_list_revision, local_changes, discover_engagement) = session
                        .with_store(&operation, |store| {
                            Ok((
                                store.changes.subscribe(),
                                store.moderation_revision.clone(),
                                matches!(&source, WindowSource::Feed(feed) if private_list_coordinate(feed, viewer).is_some())
                                    .then(|| store.private_list_revision.clone()),
                                match &source {
                                    WindowSource::Thread(_)=>Some(store.thread_reply_changes.subscribe()),
                                    WindowSource::Feed(Source::Discover)=>Some(store.personalization_changes.subscribe()),
                                    _=>None,
                                },
                                matches!(&source, WindowSource::Feed(Source::Discover))
                                    .then(|| store.discover_engagement.subscribe()),
                            ))
                        })
                        .await?;
                    let window = Arc::new(Self {
                        session: session.clone(),
                        source,
                        viewer,
                        policy,
                        stop,
                        permit: Mutex::new(Some(permit)),
                        state: Mutex::new(None),
                        moderation_revision,
                        private_list_revision,
                        discover_engagement: discover_engagement.clone(),
                        changed: watch::channel(0).0,
                        network_wake: Arc::new(Notify::new()),
                        activity: Mutex::new((activity, Vec::new(), activity_operation)),
                        arrivals: Arc::default(),
                    });
                    session
                        .with_store(&operation, |store| {
                            window.project(&mut state, store, &operation, None)?;
                            store.window_boundaries.retain(|boundary| {
                                boundary.upgrade().is_some_and(|value| value.lock().unwrap().request.is_some())
                            });
                            store.window_boundaries.push(Arc::downgrade(&window.arrivals));
                            window.record_arrivals(&state);
                            Ok(())
                        })
                        .await?;
                    *window.state.lock().unwrap() = Some(state);
                    let weak = Arc::downgrade(&window);
                    let stop = window.stop.clone();
                    let network_future = crate::window_sync::run(
                        weak.clone(),
                        session.clone(),
                        network,
                        stop.clone(),
                    );
                    session.tasks.spawn_on(
                        async move {
                            tokio::join!(
                                observe_store(weak.clone(), changes, local_changes, discover_engagement, stop),
                                network_future
                            );
                            if let Some(window) = weak.upgrade() {
                                window.close_window();
                            }
                        },
                        &session.runtime,
                    );
                    Ok(window)
                },
            )
            .await
    }

    fn check(&self) -> Result<(), SocialError> {
        if self.stop.is_cancelled() {
            return Err(SocialError::Closed);
        }
        Ok(())
    }

    fn operation(&self) -> Operation {
        Operation::new(
            self.policy.clone(),
            SocialCancellation::new(),
            self.stop.clone(),
            Some(self.session.options.deadline()),
        )
    }

    async fn command(
        self: Arc<Self>,
        revision: WindowRevision,
        command: Command,
    ) -> Result<WindowNavigation, SocialError> {
        let refresh = matches!(command, Command::Refresh);
        self.edit(revision, refresh, move |window, state, store, operation| {
            let reveal = match &command {
                Command::Reveal(target) => Some(*target),
                _ => None,
            };
            if let Some(target) = reveal
                && let Some((sequence, previous_target, result)) = &state.navigation
                && revision.sequence <= *sequence
            {
                return if revision.sequence == *sequence && target == *previous_target {
                    window.check_visibility(&state.visibility)?;
                    Ok(result.clone())
                } else {
                    Err(SocialError::InvalidConfiguration)
                };
            }
            window.project(state, store, operation, Some(command))?;
            let result = WindowNavigation {
                revision: state.snapshot.revision,
                target: state.navigation_target.take(),
            };
            if let Some(target) = reveal {
                state.navigation = Some((revision.sequence, target, result.clone()));
            }
            Ok(result)
        })
        .await
    }

    async fn edit<T: Send + 'static>(
        self: Arc<Self>,
        revision: WindowRevision,
        refresh: bool,
        edit: impl FnOnce(&Self, &mut State, &mut AccountStore, &Operation) -> Result<T, SocialError>
        + Send
        + 'static,
    ) -> Result<T, SocialError> {
        self.check()?;
        let session = self.session.clone();
        let stop = self.stop.clone();
        let pending = session.run(
            SocialCancellation::new(),
            move |session, operation, _| async move {
                self.check()?;
                if refresh {
                    session.ensure_blocks(&operation).await?;
                    if let WindowSource::Feed(feed) = &self.source
                        && let Some(coordinate) = private_list_coordinate(feed, self.viewer)
                    {
                        session.load_private_list(coordinate, &operation).await?;
                    }
                }
                session
                    .with_store(&operation, |store| {
                        let mut state = self.working_state()?;
                        if state.snapshot.revision.generation != revision.generation
                            || state.snapshot.revision.sequence < revision.sequence
                        {
                            return Err(SocialError::InvalidConfiguration);
                        }
                        let result = edit(&self, &mut state, store, &operation)?;
                        operation.check_cancelled()?;
                        self.install_state(state)?;
                        Ok(result)
                    })
                    .await
            },
        );
        tokio::select! {
            biased;
            () = stop.cancelled() => Err(SocialError::Closed),
            result = pending => result,
        }
    }

    fn record_arrivals(&self, state: &State) {
        let mut arrivals = self.arrivals.lock().unwrap();
        arrivals.set_boundary(state.accepted);
        arrivals.accept_relay_arrivals(state.accepted_batch);
        arrivals.selected_relay = match &state.plan.network {
            FeedNetwork::Selected(url) => Some(url.clone()),
            _ => None,
        };
        arrivals.request = Some(state.request);
    }

    pub(crate) fn page_admission(&self, request: u64) -> PageAdmission {
        PageAdmission {
            window: Arc::downgrade(&self.arrivals),
            request,
        }
    }

    fn project(
        &self,
        state: &mut State,
        store: &mut AccountStore,
        operation: &Operation,
        command: Option<Command>,
    ) -> Result<(), SocialError> {
        self.check()?;
        if !store.moderation.ready() {
            return Err(SocialError::ModerationUnavailable);
        }
        let paging = matches!(command, Some(Command::Next))
            || matches!(
                (&self.source, &command),
                (WindowSource::Thread(_), Some(Command::Previous))
            );
        if paging {
            state.older_budget = 2;
        }
        let (mut history, mut request) = (state.history, state.request);
        let mut sync = state.sync;
        let mut history_lane = state.history_lane;
        let mut history_complete = state.history_complete;
        let was_presented = state.accepted.is_some();
        let reveal = matches!(command, Some(Command::Reveal(_)));
        let discover_engagement = matches!(&self.source, WindowSource::Feed(Source::Discover))
            .then(|| *store.discover_engagement.borrow());
        if matches!(command, Some(Command::Refresh)) {
            request += 1;
            history_complete = false;
            sync = WindowSync::Syncing;
        }
        let (posts, keys, mut info, mut plan, expiration) = {
            state.view_revision = store.collect_view_commits();
            let cache_replaced = store.cache_epoch() != state.visibility.cache;
            let arrivals = self.arrivals.lock().unwrap();
            if store.reset_epoch != state.reset_epoch {
                state.thread_layout = ThreadLayout::default();
                state.accepted = None;
                state.accepted_batch += 1;
                state.keys.clear();
                state.discover = DiscoverOrder::default();
                state.seek_older = false;
                state.older_budget = 0;
                history = latest_history();
                history_lane = WindowHistoryLane::Latest;
                history_complete = false;
                request += 1;
                sync = WindowSync::Syncing;
            } else if cache_replaced {
                state.accepted = arrivals.boundary;
                request += 1;
                history_complete = false;
                sync = WindowSync::Syncing;
            }
            let public = store.public.as_ref().ok_or(SocialError::PublicStorage)?;
            let discover_source = discover_engagement.is_some();
            let (read, observed) = store.graph.read(
                public,
                &store.private,
                store.cache_epoch(),
                self.session.options.allow_loopback_relay,
                operation,
            )?;
            let read = read.with_state(&store.moderation, &store.lists);
            let graph_data_expiration = store.graph.next_expiration();
            state.visibility.graph =
                store
                    .moderation
                    .max_social_distance()
                    .map(|_| GraphPolicyRevision {
                        observed,
                        current: public.graph_revision_signal(),
                        expiration: graph_data_expiration,
                    });
            let (read, discovery) = if let Some(settings) = discover_engagement {
                let graph = store.graph.discover(
                    store.moderation_revision.load(Ordering::Acquire),
                    &store.moderation,
                    operation,
                )?;
                (
                    read.with_neighborhood(Some(&graph.neighborhood))
                        .with_discover_engagement(settings.level),
                    Some(graph),
                )
            } else {
                (read.with_neighborhood(store.graph.neighborhood()), None)
            };
            if reveal {
                state.accepted_batch += 1;
            }
            let last_key = crate::storage::last_note_key(read.db, &read.transaction)?;
            let accepted = state.accepted.unwrap_or(last_key);
            let read = read.with_arrivals(
                &arrivals,
                accepted,
                last_key,
                reveal || state.accepted.is_none(),
            );
            let graph_expiration = graph_data_expiration
                .into_iter()
                .chain(discovery.and_then(crate::graph::Discover::next_expiration))
                .min();
            match &self.source {
                WindowSource::Thread(target) => {
                    if cache_replaced {
                        state.thread_layout.discard_missing(&read);
                    }
                    let command = match command {
                        Some(Command::Next) => Some(ThreadCommand::Next),
                        Some(Command::Previous) => Some(ThreadCommand::Previous),
                        Some(Command::Reveal(target)) => Some(ThreadCommand::Reveal(target)),
                        Some(Command::Refresh) | None => None,
                    };
                    let mut projection = crate::thread::project(
                        &read,
                        target,
                        state.page,
                        &mut state.thread_layout,
                        command,
                        operation,
                    )?;
                    if projection.view.context.order != crate::ReplyOrder::Private {
                        projection.view.context.outgoing_replies =
                            crate::publication::outgoing_replies(
                                &store.private,
                                &projection.view.posts,
                                &projection.view.context.ancestors,
                            )?;
                    }
                    projection.view.context.private_replies = crate::private_replies::project(
                        &read,
                        &projection.view.posts,
                        &projection.view.context.ancestors,
                        &mut state.thread_layout.private_cursors,
                        operation,
                    )?;
                    state.seek_older = state.thread_layout.waiting_for_page();
                    if reveal || (state.accepted.is_none() && !projection.view.posts.is_empty()) {
                        state.accepted = Some(last_key);
                    }
                    if projection.navigation_target.is_some() {
                        state.navigation_target = projection.navigation_target;
                    }
                    let plan = Plan {
                        filters: projection.live.clone(),
                        thread_live: projection.live,
                        thread_author: projection.root_author,
                        local_filters: projection
                            .watched
                            .into_iter()
                            .chain(projection.dependencies)
                            .collect(),
                        related: projection.related,
                        missing: projection.missing,
                        poll_votes: projection.poll_votes,
                        hints: projection.hints,
                        network: FeedNetwork::Configured,
                        ..Plan::default()
                    };
                    Ok::<_, SocialError>((
                        projection.view.posts,
                        Vec::new(),
                        WindowInfo {
                            anchor: state.thread_layout.anchor(),
                            previous_cached: projection.previous_cached,
                            next_cached: projection.next_cached,
                            next: WindowContinuation::Searchable,
                            sync,
                            thread: Some(projection.view.context),
                            pending: if reveal {
                                PendingContent::default()
                            } else {
                                projection.pending
                            },
                        },
                        plan,
                        projection
                            .next_expiration
                            .into_iter()
                            .chain(graph_expiration)
                            .min(),
                    ))
                }
                WindowSource::Feed(source) => {
                    let query = source.query(&read, self.viewer, discovery, operation)?;
                    let FeedSlice {
                        rows,
                        previous_cached,
                        next_cached,
                        mut anchor,
                        pending,
                    } = if discover_source {
                        let interests = crate::personalization::Personalization::load(
                            &store.private,
                            store.personalization_revision.load(Ordering::Acquire),
                        )?;
                        Self::discover_slice(
                            state, &read, &query, &interests, operation, command, last_key,
                        )?
                    } else {
                        self.feed_slice(state, &read, &query, operation, command, last_key)?
                    };
                    let mut keys = rows.iter().map(|(key, _)| *key).collect::<Vec<_>>();
                    let events = rows.into_iter().map(|(_, event)| event).collect::<Vec<_>>();
                    let projection = if discover_source {
                        read.discover_posts(&events)?
                    } else {
                        read.posts(&events)?
                    };
                    if discover_source && projection.posts.len() != keys.len() {
                        let displayed = projection
                            .posts
                            .iter()
                            .map(|post| post.id.as_str())
                            .collect::<std::collections::BTreeSet<_>>();
                        keys.retain(|key| displayed.contains(key.id.to_hex().as_str()));
                        if anchor.as_deref().is_some_and(|id| !displayed.contains(id)) {
                            anchor = None;
                        }
                        if state
                            .navigation_target
                            .as_deref()
                            .is_some_and(|id| !displayed.contains(id))
                        {
                            state.navigation_target =
                                projection.posts.first().map(|post| post.id.clone());
                        }
                    }
                    let engagement_hints = if discover_source {
                        BTreeMap::new()
                    } else {
                        read.observed_relays(
                            &events.iter().map(|event| event.id).collect::<Vec<_>>(),
                        )?
                        .into_iter()
                        .map(|(id, hints)| (id.to_hex(), hints))
                        .collect()
                    };
                    let FeedQuery {
                        filters,
                        network_filters,
                        has_private_members,
                        authority,
                        network,
                        next_expiration,
                        graph_inputs,
                        ..
                    } = query;
                    let plan = Plan {
                        filters: network_filters,
                        local_filters: filters
                            .into_iter()
                            .chain(projection.related)
                            .chain(projection.missing)
                            .collect(),
                        authority,
                        network,
                        route_related: !discover_source && !has_private_members,
                        related: graph_inputs,
                        poll_votes: if discover_source {
                            Vec::new()
                        } else {
                            projection.poll_votes
                        },
                        engagement_hints,
                        reference_demands: if discover_source || has_private_members {
                            BTreeMap::new()
                        } else {
                            projection.missing_by_post
                        },
                        hints: if discover_source {
                            Vec::new()
                        } else {
                            projection.hints
                        },
                        ..Plan::default()
                    };
                    let sync = if plan.network == FeedNetwork::Local {
                        WindowSync::Local
                    } else {
                        sync
                    };
                    Ok((
                        projection.posts,
                        keys,
                        WindowInfo {
                            anchor,
                            previous_cached,
                            next_cached,
                            next: WindowContinuation::Searchable,
                            sync,
                            thread: None,
                            pending,
                        },
                        plan,
                        next_expiration
                            .into_iter()
                            .chain(projection.next_expiration)
                            .chain(graph_expiration)
                            .min(),
                    ))
                }
            }
        }?;
        let moderation = self.moderation_revision.load(Ordering::Acquire);
        if reveal || !was_presented || state.reset_epoch != store.reset_epoch {
            state.accepted_moderation = moderation;
        } else {
            info.pending.eligibility_changed |= state.accepted_moderation != moderation;
        }
        if let Some(settings) = discover_engagement {
            if reveal || !was_presented || state.reset_epoch != store.reset_epoch {
                state.accepted_discover_engagement = settings.revision;
            } else {
                info.pending.eligibility_changed |=
                    state.accepted_discover_engagement != settings.revision;
            }
        }
        let expiration = expiration
            .into_iter()
            .chain(store.moderation.next_expiration())
            .min();
        operation.check()?;
        self.check()?;
        if state.plan.filters != plan.filters
            || state.plan.authority != plan.authority
            || state.plan.network != plan.network
        {
            request += 1;
            history = latest_history();
            history_lane = WindowHistoryLane::Latest;
            history_complete = false;
            if plan.network != FeedNetwork::Local {
                info.sync = WindowSync::Syncing;
            }
        }
        if (paging || history_complete)
            && state.seek_older
            && state.older_budget > 0
            && plan.network != FeedNetwork::Local
            && history.since != Timestamp::UNIX_EPOCH
            && (history_complete || info.sync != WindowSync::Syncing)
        {
            if history_complete {
                state.older_budget -= 1;
                let until = history.since;
                history = History {
                    since: time::shift(until, -HISTORY_STEP),
                    until,
                };
                history_lane = WindowHistoryLane::Older;
            }
            request += 1;
            history_complete = false;
            info.sync = WindowSync::Syncing;
        } else if state.seek_older && history_complete && state.older_budget == 0 {
            state.seek_older = false;
        }
        state.keys = keys;
        state.history = history;
        state.history_lane = history_lane;
        state.history_complete = history_complete;
        state.sync = info.sync;
        info.next = if !info.next_cached
            && info
                .thread
                .as_ref()
                .is_some_and(|t| t.order == crate::ReplyOrder::Private)
        {
            WindowContinuation::Exhausted
        } else {
            WindowContinuation::next(state, info.next_cached, &plan.network)
        };
        state.reset_epoch = store.reset_epoch;
        state.visibility.moderation = moderation;
        state.visibility.private_list = store.private_list_revision.load(Ordering::Acquire);
        state.visibility.cache = store.cache_epoch();
        state.visibility.expiration = expiration;
        let discover_revision = discover_engagement.map(|status| status.revision);
        let policy_changed = state
            .visibility
            .discover_engagement
            .is_some_and(|previous| Some(previous) != discover_revision);
        state.visibility.discover_engagement = discover_revision;
        state.request = request;
        plan.engagement = engagement_demands(&posts, plan.thread_live.is_empty());
        if *state.plan != plan {
            state.plan = Arc::new(plan);
        }
        self.publish(state, posts, info, policy_changed);
        Ok(())
    }

    fn feed_slice(
        &self,
        state: &mut State,
        read: &ReadView<'_>,
        query: &FeedQuery,
        operation: &Operation,
        command: Option<Command>,
        last_key: u64,
    ) -> Result<FeedSlice, SocialError> {
        let changed_likes = query.revalidate_cached_rows
            && state.accepted.is_some()
            && *state.accepted_filters != query.filters;
        // Unlike removes just that target, keeping the already paged extent.
        let visible_limit = if changed_likes {
            state.seek_older = false;
            state.accepted = None;
            state.page.max(state.keys.len())
        } else {
            state.page
        };
        let page = |selection, count| query.page(read, operation, selection, count);
        let reveal = matches!(command, Some(Command::Reveal(_)));
        let mut anchor = state.snapshot.info.anchor.clone();
        let pending_page = if state.accepted.is_some() {
            Some(query.pending(read, operation, PENDING_LIMIT, reveal)?)
        } else {
            None
        };
        let rows = if reveal || changed_likes || state.accepted.is_none() && state.keys.is_empty() {
            let rows = page(PageSelection::Before(None), visible_limit)?;
            let target = pending_page.as_ref().and_then(|page| page.newest.as_ref());
            let mut rows = if let Some((key, event)) = target
                && !rows.iter().any(|(candidate, _)| *candidate == *key)
            {
                let mut contextual = vec![(*key, event.clone())];
                contextual.extend(page(PageSelection::Before(Some(*key)), state.page - 1)?);
                contextual
            } else {
                rows
            };
            rows.truncate(visible_limit);
            if reveal {
                state.seek_older = false;
                state.navigation_target = target
                    .or_else(|| rows.first())
                    .map(|(key, _)| key.id.to_hex());
                anchor.clone_from(&state.navigation_target);
            }
            if reveal || !rows.is_empty() {
                state.accepted = Some(last_key);
                state.accepted_filters = Arc::new(query.filters.clone());
            }
            rows
        } else {
            let mut rows = Vec::with_capacity(state.keys.len());
            for key in &state.keys {
                if let Some(event) = read.event(key.id)?
                    && read.permits_post(&event)
                    && (self.private_list_revision.is_none()
                        || query
                            .filters
                            .iter()
                            .any(|filter| filter.match_event(&event, MatchEventOptions::default())))
                {
                    if query.revalidate_cached_rows {
                        if event.is_expired() {
                            continue;
                        }
                        if let Some(address) = event.coordinate()
                            && read
                                .latest(&address)?
                                .is_none_or(|head| head.id != event.id)
                        {
                            continue;
                        }
                    }
                    rows.push((*key, event));
                }
            }
            if query.revalidate_cached_rows && !rows.is_empty() {
                let withdrawn =
                    read.withdrawals(&rows.iter().map(|(_, event)| event).collect::<Vec<_>>())?;
                rows.retain(|(_, event)| !withdrawn.contains(&event.id));
            }
            if matches!(command, Some(Command::Previous)) {
                state.seek_older = false;
                if let Some((first, _)) = rows.first() {
                    let mut newer = page(PageSelection::After(*first, true), state.page)?;
                    if let Some(index) = anchor_row(&rows, anchor.as_deref()) {
                        let retained = (index + WINDOW_VIEWPORT_ROWS).min(rows.len());
                        let discard = newer
                            .len()
                            .saturating_sub(MAX_WINDOW.saturating_sub(retained));
                        newer.drain(..discard);
                    }
                    newer.append(&mut rows);
                    rows = newer;
                    rows.truncate(MAX_WINDOW);
                }
            } else if matches!(command, Some(Command::Next)) || state.seek_older {
                let tail = rows.last().map(|(key, _)| *key);
                let count = anchor_row(&rows, anchor.as_deref()).map_or(state.page, |index| {
                    let trim = index.saturating_sub(WINDOW_BACKTRACK_ROWS);
                    state
                        .page
                        .min(MAX_WINDOW.saturating_add(trim).saturating_sub(rows.len()))
                });
                let older = page(PageSelection::Before(tail), count)?;
                state.seek_older = count > 0 && older.is_empty();
                rows.extend(older);
                rows.drain(..rows.len().saturating_sub(MAX_WINDOW));
            }
            rows
        };
        let previous_cached = if let Some((first, _)) = rows.first() {
            !page(PageSelection::After(*first, false), 1)?.is_empty()
        } else {
            false
        };
        let next_cached = if let Some((last, _)) = rows.last() {
            !page(PageSelection::Before(Some(*last)), 1)?.is_empty()
        } else {
            false
        };
        if anchor
            .as_ref()
            .is_some_and(|id| !rows.iter().any(|(key, _)| key.id.to_hex() == *id))
        {
            anchor = None;
        }
        let mut pending =
            pending_page
                .filter(|_| !reveal)
                .map_or_else(PendingContent::default, |page| PendingContent {
                    count: page.matching as u32,
                    more: page.more,
                    eligibility_changed: false,
                });
        pending.eligibility_changed =
            state.accepted.is_some() && *state.accepted_filters != query.filters;
        Ok(FeedSlice {
            rows,
            previous_cached,
            next_cached,
            anchor,
            pending,
        })
    }

    fn discover_slice(
        state: &mut State,
        read: &ReadView<'_>,
        query: &FeedQuery,
        interests: &crate::personalization::Personalization,
        operation: &Operation,
        command: Option<Command>,
        last_key: u64,
    ) -> Result<FeedSlice, SocialError> {
        let hidden = interests.hidden_ids();
        let reveal = matches!(command, Some(Command::Reveal(_)));
        let opening = state.accepted.is_none() || reveal;
        if reveal {
            state.discover = DiscoverOrder::default();
        }
        let order = &mut state.discover;
        let mut anchor = state.snapshot.info.anchor.clone();
        let load = |key: Key| {
            read.event(key.id).map(|event| {
                event
                    .filter(|event| {
                        !hidden.contains(&key.id) && read.permits_post(event) && !event.is_expired()
                    })
                    .map(|event| (key, event))
            })
        };
        let older = matches!(command, Some(Command::Next)) || state.seek_older;
        let ready_revision = (interests.revision, read.discover_engagement());
        let consume_ready = opening || older && order.end == order.keys.len();
        if consume_ready && (order.ready.is_empty() || order.ready_revision != Some(ready_revision))
        {
            let mut excluded = hidden.clone();
            excluded.extend(order.keys.iter().map(|key| key.id));
            let mut candidates = Vec::new();
            let mut cached_features = Vec::new();
            // Event IDs bind immutable content. Reload and revalidate each
            // row, while reusing its deterministic content-derived features.
            for candidate in order.ready.iter() {
                if let Some(row) = load(candidate.key)? {
                    candidates.push(row);
                    cached_features.push(Some(candidate.features.clone()));
                }
            }
            if order.ready.is_empty() {
                // Private selectors only run against the verified local cache.
                let local = interests.discovery_filters(time::now().as_second());
                for (source, budget) in [
                    (
                        PageSelection::DiscoverActivity,
                        crate::recommend::ACTIVITY_TARGET_LIMIT,
                    ),
                    (PageSelection::DiscoverCircle, 48),
                    (PageSelection::DiscoverLocal(&local), 24),
                ] {
                    let page = query.page_excluding(read, operation, source, budget, &excluded)?;
                    excluded.extend(page.iter().map(|(key, _)| key.id));
                    candidates.extend(page);
                }
            }
            if opening {
                let now = time::to_nostr(time::now()).as_secs();
                for (start, end) in [(0, 2), (2, 8), (8, 24), (24, 72), (72, 168)] {
                    let page = query.page_excluding(
                        read,
                        operation,
                        PageSelection::DiscoverAge {
                            since: NostrTimestamp::from_secs(now.saturating_sub(end * 3600) + 1),
                            until: NostrTimestamp::from_secs(now.saturating_sub(start * 3600)),
                        },
                        16,
                        &excluded,
                    )?;
                    excluded.extend(page.iter().map(|(key, _)| key.id));
                    candidates.extend(page);
                }
            }
            if order.ready.is_empty() {
                let mut next_cursor = None;
                candidates.extend(query.scan_page(
                    read,
                    operation,
                    PageSelection::Before(order.cursor),
                    crate::recommend::SAMPLE_LIMIT,
                    &excluded,
                    &mut next_cursor,
                )?);
                if next_cursor.is_some() {
                    order.cursor = next_cursor;
                }
                order.local_more = next_cursor.is_some();
            }
            cached_features.resize(candidates.len(), None);
            let recent = order
                .keys
                .iter()
                .rev()
                .take(18)
                .filter_map(|key| load(*key).transpose())
                .collect::<Result<Vec<_>, _>>()?;
            let count = candidates.len();
            let ranked = crate::recommend::rank_after(
                read,
                candidates,
                interests,
                count,
                crate::recommend::RankingHistory {
                    recent: &recent,
                    duplicates: order.seen_text.iter().copied().collect(),
                },
                &cached_features,
                operation,
            )?;
            order.ready = Arc::new(
                ranked
                    .into_iter()
                    .map(|post| DiscoverCandidate {
                        key: post.row.0,
                        features: post.features,
                    })
                    .collect(),
            );
            order.ready_revision = Some(ready_revision);
        }
        if consume_ready && !order.ready.is_empty() {
            let take = state.page.min(order.ready.len());
            let keys = Arc::make_mut(&mut order.keys);
            let fingerprints = Arc::make_mut(&mut order.seen_text);
            for candidate in Arc::make_mut(&mut order.ready).drain(..take) {
                keys.push(candidate.key);
                fingerprints.extend(candidate.features.fingerprint);
            }
            fingerprints.drain(..fingerprints.len().saturating_sub(DISCOVER_ORDER_LIMIT));
        }
        let previous = matches!(command, Some(Command::Previous));
        let mut pending = PendingContent::default();
        if opening {
            order.end = order.keys.len().min(state.page);
            if order.end > 0 || reveal {
                state.accepted = Some(last_key);
                state.accepted_interests = interests.revision;
                state.accepted_filters = Arc::new(query.network_filters.clone());
            }
            if reveal {
                state.seek_older = false;
                state.navigation_target = order.keys.first().map(|key| key.id.to_hex());
                anchor.clone_from(&state.navigation_target);
            }
        } else {
            let unaccepted =
                query.pending_excluding(read, operation, PENDING_LIMIT, false, hidden)?;
            pending = PendingContent {
                count: unaccepted.matching as u32,
                more: unaccepted.more,
                eligibility_changed: state.accepted_interests != interests.revision
                    || *state.accepted_filters != query.network_filters
                    || order.evidence_pending,
            };
            let anchor_index = anchor
                .as_deref()
                .and_then(|id| EventId::from_hex(id).ok())
                .and_then(|id| (order.start..order.end).find(|&index| order.keys[index].id == id));
            if previous {
                state.seek_older = false;
                let start = order.start.saturating_sub(state.page);
                let end = (start + MAX_WINDOW).max(
                    anchor_index.map_or(0, |index| (index + WINDOW_VIEWPORT_ROWS).min(order.end)),
                );
                order.start = start.max(order.end.min(end).saturating_sub(MAX_WINDOW));
                order.end = order.end.min(end);
            } else if older {
                let end = (order.end + state.page).min(order.keys.len());
                state.seek_older = end == order.end && !order.local_more;
                let start = end.saturating_sub(MAX_WINDOW);
                order.start =
                    order.start.max(start.min(
                        anchor_index.map_or(start, |i| i.saturating_sub(WINDOW_BACKTRACK_ROWS)),
                    ));
                order.end = end.min(order.start + MAX_WINDOW);
            }
        }
        if order.keys.len() > DISCOVER_ORDER_LIMIT {
            let remove = (order.keys.len() - DISCOVER_ORDER_LIMIT).min(order.start);
            Arc::make_mut(&mut order.keys).drain(..remove);
            order.start -= remove;
            order.end -= remove;
        }
        let mut rows = order.keys[order.start..order.end]
            .iter()
            .filter_map(|key| load(*key).transpose())
            .collect::<Result<Vec<_>, _>>()?;
        crate::recommend::retain_eligible(read, &mut rows, operation)?;
        if rows.len() < order.end - order.start {
            Arc::make_mut(&mut order.keys)
                .splice(order.start..order.end, rows.iter().map(|(key, _)| *key));
            order.end = order.start + rows.len();
        }
        let previous_cached = order.start > 0;
        let next_cached = order.end < order.keys.len() || !order.ready.is_empty();
        if anchor
            .as_ref()
            .is_some_and(|id| !rows.iter().any(|(key, _)| key.id.to_hex() == *id))
        {
            anchor = None;
        }
        Ok(FeedSlice {
            rows,
            previous_cached,
            next_cached,
            anchor,
            pending,
        })
    }

    // Only store-gated work may install a projection. Readers keep the previous snapshot
    // while the new one is calculated and never wait for database work under this mutex.
    fn working_state(&self) -> Result<State, SocialError> {
        self.check()?;
        self.state
            .lock()
            .unwrap()
            .clone()
            .ok_or(SocialError::Closed)
    }

    fn install_state(&self, state: State) -> Result<WindowRevision, SocialError> {
        let mut guard = self.state.lock().unwrap();
        self.check()?;
        let previous = guard.as_ref().ok_or(SocialError::Closed)?;
        let revision = state.snapshot.revision;
        let changed = previous.snapshot.revision != revision
            || previous.visibility.revisions() != state.visibility.revisions();
        let network_changed =
            previous.request != state.request || !Arc::ptr_eq(&previous.plan, &state.plan);
        self.record_arrivals(&state);
        *guard = Some(state);
        drop(guard);
        if changed {
            self.changed.send_replace(revision.sequence);
        }
        if network_changed {
            self.network_wake.notify_one();
        }
        Ok(revision)
    }

    fn check_visibility(&self, revision: &VisibilityRevision) -> Result<(), SocialError> {
        if !self.session.cache_epoch_matches(revision.cache) {
            return Err(SocialError::CommitUnconfirmed);
        }
        let now = crate::time::now();
        if revision.moderation != self.moderation_revision.load(Ordering::Acquire)
            || revision.graph.as_ref().is_some_and(|graph| {
                graph.observed != graph.current.load(Ordering::Acquire)
                    || graph.expiration.is_some_and(|at| at <= now)
            })
        {
            return Err(SocialError::ModerationUnavailable);
        }
        if self.private_list_revision.as_ref().is_some_and(|current| {
            revision.private_list != current.load(Ordering::Acquire)
                || revision.expiration.is_some_and(|at| at <= now)
        }) {
            return Err(SocialError::IdentityUnavailable);
        }
        if self
            .discover_engagement
            .as_ref()
            .is_some_and(|current| revision.discover_engagement != Some(current.borrow().revision))
        {
            return Err(SocialError::ModerationUnavailable);
        }
        Ok(())
    }

    fn publish(&self, state: &mut State, posts: Vec<PostView>, info: WindowInfo, force: bool) {
        if !force && posts == state.snapshot.posts && info == state.snapshot.info {
            return;
        }
        let previous = state.snapshot.revision;
        let revision = WindowRevision {
            sequence: previous.sequence + 1,
            ..previous
        };
        let old: std::collections::HashMap<_, _> = state
            .snapshot
            .posts
            .iter()
            .map(|post| (post.id.as_str(), post))
            .collect();
        let new: std::collections::HashSet<_> = posts.iter().map(|post| post.id.as_str()).collect();
        let old_ids = state.snapshot.posts.iter().map(|post| post.id.as_str());
        let new_ids = posts.iter().map(|post| post.id.as_str());
        let order = old_ids
            .ne(new_ids)
            .then(|| posts.iter().map(|post| post.id.clone()).collect());
        state.delta = Some(Arc::new(WindowDelta {
            revision,
            previous_sequence: previous.sequence,
            info: (info != state.snapshot.info).then(|| info.clone()),
            upserted: posts
                .iter()
                .filter(|post| old.get(post.id.as_str()) != Some(post))
                .cloned()
                .collect(),
            removed: state
                .snapshot
                .posts
                .iter()
                .filter(|post| !new.contains(post.id.as_str()))
                .map(|post| post.id.clone())
                .collect(),
            order,
        }));
        state.snapshot = Arc::new(WindowSnapshot {
            revision,
            posts,
            info,
        });
    }

    fn publish_info(state: &mut State, info: WindowInfo) {
        if state.snapshot.info == info {
            return;
        }
        let snapshot = Arc::make_mut(&mut state.snapshot);
        let previous_sequence = snapshot.revision.sequence;
        snapshot.revision.sequence += 1;
        snapshot.info = info;
        state.delta = Some(Arc::new(WindowDelta {
            revision: snapshot.revision,
            previous_sequence,
            info: Some(snapshot.info.clone()),
            upserted: Vec::new(),
            removed: Vec::new(),
            order: None,
        }));
    }

    fn update_reactions(
        &self,
        state: &mut State,
        store: &AccountStore,
        events: &[Event],
    ) -> Result<(), SocialError> {
        self.check_visibility(&state.visibility)?;
        let read = store
            .read_view()?
            .with_state(&store.moderation, &store.lists)
            .with_neighborhood(store.graph.neighborhood());
        let discover = state.plan.network == FeedNetwork::Discovery;
        let read = if discover {
            read.with_discover_engagement(store.discover_engagement.borrow().level)
        } else {
            read
        };
        let mut targets = Vec::new();
        for (id, filters) in &state.plan.engagement {
            if events.iter().any(|event| {
                filters
                    .iter()
                    .any(|filter| filter.match_event(event, MatchEventOptions::default()))
            }) && let Some(event) =
                read.event(EventId::from_hex(id).map_err(|_| SocialError::PublicStorage)?)?
            {
                targets.push(event);
            }
        }
        if targets.is_empty() {
            return Ok(());
        }
        let updated = if discover {
            let projection = read.discover_posts(&targets)?;
            if projection.posts.len() != targets.len() {
                return Err(SocialError::InvalidConfiguration);
            }
            projection
        } else {
            read.posts(&targets)?
        };
        let mut posts = state.snapshot.posts.clone();
        for post in updated.posts {
            if let Some(presented) = posts.iter_mut().find(|presented| presented.id == post.id) {
                presented.engagement = post.engagement;
            }
        }
        state.visibility.expiration = state
            .visibility
            .expiration
            .into_iter()
            .chain(updated.next_expiration)
            .min();
        self.publish(state, posts, state.snapshot.info.clone(), false);
        Ok(())
    }

    pub(crate) fn network_plan(&self) -> Option<(u64, History, Arc<Plan>, WindowHistoryLane)> {
        let state = self.state.lock().unwrap();
        state.as_ref().map(|state| {
            (
                state.request,
                state.history,
                state.plan.clone(),
                state.history_lane,
            )
        })
    }

    pub(crate) fn network_demand(&self) -> (WindowActivity, Vec<String>, CancellationToken) {
        self.activity.lock().unwrap().clone()
    }

    pub(crate) fn network_owner(&self) -> Option<u64> {
        self.state
            .lock()
            .unwrap()
            .as_ref()
            .map(|state| state.snapshot.revision.generation)
    }

    pub(crate) async fn network_result(
        &self,
        request: u64,
        plan: &Plan,
        history_complete: bool,
        sync: WindowSync,
    ) {
        let operation = self.operation();
        let _ = self
            .session
            .with_store(&operation, |store| {
                let mut state = self.working_state()?;
                if state.request == request
                    && *state.plan == *plan
                    && state.visibility.cache == store.cache_epoch()
                {
                    state.history_complete = history_complete;
                    state.sync = sync;
                    let refresh_feed_source =
                        matches!(&self.source, WindowSource::Feed(Source::Liked));
                    if (state.seek_older || refresh_feed_source) && sync != WindowSync::Suspended {
                        if self.project(&mut state, store, &operation, None).is_err() {
                            store.notify_views();
                            return Ok(());
                        }
                        if state.seek_older
                            && matches!(self.source, WindowSource::Thread(_))
                            && state.request == request
                            && state.history_complete
                        {
                            state.thread_layout.finish_page_request();
                            state.seek_older = false;
                        }
                    } else {
                        let mut info = state.snapshot.info.clone();
                        info.sync = sync;
                        info.next =
                            WindowContinuation::next(&state, info.next_cached, &plan.network);
                        Self::publish_info(&mut state, info);
                    }
                    self.install_state(state)?;
                }
                Ok(())
            })
            .await;
    }

    fn expires_at(&self) -> Option<Timestamp> {
        let state = self.state.lock().unwrap();
        state.as_ref()?.visibility.expiration
    }
}

fn engagement_demands(posts: &[PostView], include_replies: bool) -> BTreeMap<String, Vec<Filter>> {
    posts
        .iter()
        .filter(|post| post.visibility.visible())
        .filter_map(|post| {
            let id = EventId::from_hex(&post.id).ok()?;
            let mut aliases = vec![Target::Event(id)];
            if let Some(coordinate) = &post.coordinate
                && let Ok(target) = Target::parse(&ContentTarget::Address {
                    coordinate: coordinate.clone(),
                })
            {
                aliases.push(target);
            }
            let mut filters = engagement_filters(aliases.iter());
            if !include_replies {
                let quote = SingleLetterTag::try_from('q').expect("quote tag");
                for filter in &mut filters {
                    if !filter.generic_tags.contains_key(&quote)
                        && let Some(kinds) = &mut filter.kinds
                    {
                        kinds.retain(|kind| !matches!(kind, Kind::TextNote | Kind::Comment));
                    }
                }
            }
            let author = post.author.public_key.parse::<PublicKey>().ok()?;
            filters.push(
                Filter::new()
                    .author(author)
                    .kinds([Kind::Metadata, Kind::ContactList]),
            );
            Some((post.id.clone(), filters))
        })
        .collect()
}

impl VisibilityRevision {
    fn revisions(&self) -> (u64, u64, u64, Option<u64>, Option<Timestamp>) {
        (
            self.moderation,
            self.private_list,
            self.cache,
            self.graph.as_ref().map(|graph| graph.observed),
            self.expiration,
        )
    }
}

fn latest_history() -> History {
    let until = time::now();
    History {
        since: time::shift(until, -INITIAL_HISTORY),
        until,
    }
}

impl State {
    fn new(page: usize) -> Result<Self, SocialError> {
        let generation = {
            let mut next = NEXT_GENERATION.lock().unwrap();
            let generation = *next;
            *next = generation.checked_add(1).ok_or(SocialError::Runtime)?;
            generation
        };
        Ok(Self {
            snapshot: Arc::new(WindowSnapshot {
                revision: WindowRevision {
                    generation,
                    sequence: 0,
                },
                info: WindowInfo {
                    anchor: None,
                    previous_cached: false,
                    next_cached: false,
                    next: WindowContinuation::Searchable,
                    sync: WindowSync::Syncing,
                    thread: None,
                    pending: PendingContent::default(),
                },
                posts: Vec::new(),
            }),
            delta: None,
            thread_layout: ThreadLayout::default(),
            accepted: None,
            accepted_batch: 0,
            accepted_filters: Arc::default(),
            accepted_moderation: 0,
            discover: DiscoverOrder::default(),
            accepted_interests: 0,
            accepted_discover_engagement: 0,
            keys: Vec::new(),
            navigation: None,
            navigation_target: None,
            plan: Arc::default(),
            page,
            request: 0,
            history: latest_history(),
            history_lane: WindowHistoryLane::Latest,
            history_complete: false,
            seek_older: false,
            older_budget: 0,
            sync: WindowSync::Syncing,
            reset_epoch: 0,
            visibility: VisibilityRevision::default(),
            view_revision: ViewRevision::default(),
        })
    }
}

async fn observe_store(
    window: Weak<SocialWindow>,
    mut changes: watch::Receiver<u64>,
    mut local_changes: Option<watch::Receiver<u64>>,
    mut discover_engagement: Option<watch::Receiver<crate::DiscoverEngagementStatus>>,
    stop: CancellationToken,
) {
    let Some(mut revision) = window.upgrade().map(|window| window.changed.subscribe()) else {
        return;
    };
    let mut retry = false;
    loop {
        let force = if retry {
            tokio::select! {
                () = stop.cancelled() => break,
                () = tokio::time::sleep(Duration::from_secs(2)) => true,
            }
        } else {
            let expires_at = window.upgrade().and_then(|window| window.expires_at());
            tokio::select! {
                biased;
                () = stop.cancelled() => break,
                result = revision.changed() => {
                    if result.is_err() { break; }
                    continue;
                }
                result = changes.changed() => {
                    if result.is_err() { break; }
                    tokio::select! {
                        () = stop.cancelled() => break,
                        () = tokio::time::sleep(COALESCE) => {},
                    }
                    changes.borrow_and_update();
                    false
                }
                result = async {
                    if let Some(changes) = local_changes.as_mut() {
                        changes.changed().await
                    } else {
                        std::future::pending().await
                    }
                } => {
                    if result.is_err() { break; }
                    tokio::select!{
                        ()=stop.cancelled()=>break,
                        ()=tokio::time::sleep(COALESCE)=>{},
                    }
                    if let Some(changes)=local_changes.as_mut(){changes.borrow_and_update();}
                    true
                }
                result = async {
                    if let Some(changes) = discover_engagement.as_mut() {
                        changes.changed().await
                    } else {
                        std::future::pending().await
                    }
                } => {
                    if result.is_err() { break; }
                    true
                }
                () = async {
                    if let Some(at) = expires_at {
                        let delay = Duration::try_from(at - time::now()).unwrap_or_default();
                        tokio::time::sleep(delay).await;
                    } else {
                        std::future::pending().await
                    }
                } => true
            }
        };
        let Some(window) = window.upgrade() else {
            break;
        };
        let operation = window.operation();
        let projected = async {
            if !force {
                let relevant = window
                    .session
                    .with_store(&operation, |store| {
                        let mut state = window.working_state()?;
                        let changes = store.view_changed(&mut state.view_revision, |note| {
                            state.plan.observes(note, window.viewer)
                        })?;
                        match changes {
                            ViewChanges::Invalidated => return Ok(true),
                            ViewChanges::Events(events) => {
                                if state.plan.network == FeedNetwork::Discovery {
                                    let mut qualified = false;
                                    if state.accepted.is_some() {
                                        let read = store
                                            .read_view()?
                                            .with_state(&store.moderation, &store.lists)
                                            .with_neighborhood(store.graph.neighborhood())
                                            .with_discover_engagement(
                                                store.discover_engagement.borrow().level,
                                            );
                                        let targets: BTreeSet<_> = events
                                            .iter()
                                            .filter_map(crate::recommend::activity_reference)
                                            .map(|(target, _, _)| target)
                                            .take(32)
                                            .collect();
                                        for target in targets {
                                            operation.check()?;
                                            if let Some(post) = read.resolve(&target)?
                                                && !state
                                                    .discover
                                                    .keys
                                                    .iter()
                                                    .chain(
                                                        state
                                                            .discover
                                                            .ready
                                                            .iter()
                                                            .map(|candidate| &candidate.key),
                                                    )
                                                    .any(|key| key.id == post.id)
                                                && crate::recommend::candidate(&post)
                                                && read.permits_post(&post)
                                                && !post.is_expired()
                                                && read.discover_eligible(
                                                    &post,
                                                    read.recommendation_engagement(&post)?,
                                                )
                                                && !read.withdrawals(&[&post])?.contains(&post.id)
                                            {
                                                state.discover.evidence_pending = true;
                                                qualified = true;
                                                break;
                                            }
                                        }
                                    }
                                    if state.seek_older || state.accepted.is_none() || qualified {
                                        window.install_state(state)?;
                                        return Ok(true);
                                    }
                                }
                                if window.update_reactions(&mut state, store, &events).is_err() {
                                    return Ok(true);
                                }
                            }
                            ViewChanges::None => {}
                        }
                        window.install_state(state)?;
                        Ok(false)
                    })
                    .await?;
                if !relevant {
                    return Ok(());
                }
            }
            window.session.ensure_blocks(&operation).await?;
            if let WindowSource::Feed(feed) = &window.source
                && let Some(coordinate) = private_list_coordinate(feed, window.viewer)
            {
                window
                    .session
                    .load_private_list(coordinate, &operation)
                    .await?;
            }
            window
                .session
                .with_store(&operation, |store| {
                    let mut state = window.working_state()?;
                    window.project(&mut state, store, &operation, None)?;
                    window.install_state(state)?;
                    Ok(())
                })
                .await
        }
        .await;
        if matches!(
            projected,
            Err(SocialError::Closed | SocialError::Retired | SocialError::Cancelled)
        ) {
            break;
        }
        retry = projected.is_err()
            || window
                .state
                .lock()
                .unwrap()
                .as_ref()
                .is_some_and(|state| state.thread_layout.pending_scan_incomplete());
    }
}
