use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex, Weak};
use std::time::Duration;

use jiff::{SignedDuration, Timestamp};
use nostr::prelude::{Filter, Kind, MatchEventOptions, PublicKey};
use tokio::sync::{Notify, OwnedSemaphorePermit, watch};
use tokio_util::sync::CancellationToken;

use crate::feed::{FeedNetwork, FeedQuery, Key, Source};
use crate::host::parse_account;
use crate::presentation::ReadView;
use crate::runtime::Operation;
use crate::storage::{AccountStore, ViewRevision};
use crate::sync::{HISTORY_STEP, History, WindowHistoryLane};
use crate::thread::{ThreadCommand, ThreadLayout};
use crate::time;
use crate::{
    ContentTarget, FeedSource, PostView, SocialCancellation, SocialError, SocialSession,
    ThreadContext,
};

const MAX_WINDOW: usize = 120;
const MAX_THREAD: usize = 80;
const COALESCE: Duration = Duration::from_millis(40);
pub(crate) const INITIAL_HISTORY: SignedDuration = SignedDuration::from_hours(24);
static NEXT_GENERATION: Mutex<u64> = Mutex::new(1);

#[derive(Clone, Copy, Debug, PartialEq, Eq, uniffi::Record)]
pub struct WindowRevision {
    pub generation: u64,
    pub sequence: u64,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, uniffi::Enum)]
pub enum WindowSync {
    Local,
    Syncing,
    Current,
    Partial,
    Offline,
}

#[derive(Clone, Debug, PartialEq, Eq, uniffi::Record)]
pub struct WindowInfo {
    pub anchor: Option<String>,
    /// More rows are cached before this slice in the window's display order.
    pub previous_cached: bool,
    /// More rows are cached after this slice in the window's display order.
    pub next_cached: bool,
    pub sync: WindowSync,
    pub thread: Option<ThreadContext>,
}

#[derive(Clone, Debug, PartialEq, Eq, uniffi::Record)]
pub struct WindowSnapshot {
    pub revision: WindowRevision,
    pub info: WindowInfo,
    pub posts: Vec<PostView>,
}

#[derive(Clone, Debug, PartialEq, Eq, uniffi::Record)]
pub struct WindowDelta {
    pub revision: WindowRevision,
    pub previous_sequence: u64,
    pub info: Option<WindowInfo>,
    pub upserted: Vec<PostView>,
    pub removed: Vec<String>,
    pub order: Option<Vec<String>>,
}

#[derive(Clone, Debug, PartialEq, Eq, uniffi::Enum)]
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
        false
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

#[derive(Clone, Copy)]
struct Layout {
    ceiling: Option<Key>,
    anchor: Option<Key>,
    count: usize,
}

#[derive(Clone)]
struct State {
    snapshot: Arc<WindowSnapshot>,
    delta: Option<Arc<WindowDelta>>,
    layout: Layout,
    thread_layout: ThreadLayout,
    keys: Vec<Key>,
    page: usize,
    plan: Arc<Plan>,
    request: u64,
    history: History,
    history_lane: WindowHistoryLane,
    history_complete: bool,
    seek_older: bool,
    sync: WindowSync,
    reset_epoch: u64,
    visibility: VisibilityRevision,
    view_revision: ViewRevision,
}

#[derive(Clone, Default)]
struct VisibilityRevision {
    moderation: u64,
    private_list: u64,
    cache: u64,
    expiration: Option<Timestamp>,
    graph: Option<GraphPolicyRevision>,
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
    changed: watch::Sender<u64>,
    pub(crate) network_wake: Arc<Notify>,
}

#[uniffi::export]
impl SocialSession {
    pub async fn open_feed(
        self: Arc<Self>,
        source: FeedSource,
        page_size: u32,
        cancellation: Arc<SocialCancellation>,
    ) -> Result<Arc<SocialWindow>, SocialError> {
        let viewer = parse_account(&self.account)?;
        let source = Source::parse(source, viewer, self.options.allow_loopback_relay)?;
        SocialWindow::open(
            self,
            WindowSource::Feed(source),
            viewer,
            page_size,
            cancellation,
        )
        .await
    }

    pub async fn open_thread(
        self: Arc<Self>,
        target: ContentTarget,
        limit: u32,
        cancellation: Arc<SocialCancellation>,
    ) -> Result<Arc<SocialWindow>, SocialError> {
        let viewer = parse_account(&self.account)?;
        SocialWindow::open(
            self,
            WindowSource::Thread(target),
            viewer,
            limit,
            cancellation,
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
        self.command(revision, Command::Anchor(id)).await
    }

    /// Expand or move the window forward in display order.
    pub async fn load_next(
        self: Arc<Self>,
        revision: WindowRevision,
    ) -> Result<WindowRevision, SocialError> {
        self.command(revision, Command::Next).await
    }

    /// Expand or move the window backward in display order.
    pub async fn load_previous(
        self: Arc<Self>,
        revision: WindowRevision,
    ) -> Result<WindowRevision, SocialError> {
        self.command(revision, Command::Previous).await
    }

    pub async fn refresh(
        self: Arc<Self>,
        revision: WindowRevision,
    ) -> Result<WindowRevision, SocialError> {
        self.command(revision, Command::Refresh).await
    }

    /// Return to the live feed head or the start of a thread's reply order.
    pub async fn jump_to_start(
        self: Arc<Self>,
        revision: WindowRevision,
    ) -> Result<WindowRevision, SocialError> {
        self.command(revision, Command::Start).await
    }

    pub fn close_window(&self) {
        self.stop.cancel();
        self.state.lock().unwrap().take();
        self.permit.lock().unwrap().take();
    }
}

impl Drop for SocialWindow {
    fn drop(&mut self) {
        self.stop.cancel();
    }
}

enum Command {
    Anchor(String),
    Next,
    Previous,
    Refresh,
    Start,
}

impl SocialWindow {
    async fn open(
        session: Arc<SocialSession>,
        source: WindowSource,
        viewer: PublicKey,
        page_size: u32,
        cancellation: Arc<SocialCancellation>,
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
                    let mut state = State::new(page)?;
                    let (changes, moderation_revision, private_list_revision) = session
                        .with_store(&operation, |store| {
                            Ok((
                                store.changes.subscribe(),
                                store.moderation_revision.clone(),
                                matches!(&source, WindowSource::Feed(feed) if private_list_coordinate(feed, viewer).is_some())
                                    .then(|| store.private_list_revision.clone()),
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
                        changed: watch::channel(0).0,
                        network_wake: Arc::new(Notify::new()),
                    });
                    session
                        .with_store(&operation, |store| {
                            window.project(&mut state, store, &operation, None)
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
                                observe_store(weak.clone(), changes, stop),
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
    ) -> Result<WindowRevision, SocialError> {
        self.check()?;
        let session = self.session.clone();
        let stop = self.stop.clone();
        let pending = session.run(
            SocialCancellation::new(),
            move |session, operation, _| async move {
                self.check()?;
                if matches!(command, Command::Refresh) {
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
                        self.project(&mut state, store, &operation, Some(command))?;
                        operation.check_cancelled()?;
                        self.install_state(state)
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
        let (mut layout, mut seek_older, mut history, mut request) =
            (state.layout, state.seek_older, state.history, state.request);
        let mut sync = state.sync;
        let mut history_lane = state.history_lane;
        let mut history_complete = state.history_complete;
        if matches!(command, Some(Command::Refresh | Command::Start)) {
            history = latest_history();
            history_lane = WindowHistoryLane::Latest;
            request += 1;
            history_complete = false;
            sync = WindowSync::Syncing;
        }
        let (posts, keys, mut info, plan, expiration) = {
            state.view_revision = store.collect_view_commits();
            if store.reset_epoch != state.reset_epoch {
                layout = Layout {
                    ceiling: None,
                    anchor: None,
                    count: state.page,
                };
                state.thread_layout = ThreadLayout::default();
                seek_older = false;
                history = latest_history();
                history_lane = WindowHistoryLane::Latest;
                history_complete = false;
                request += 1;
                sync = WindowSync::Syncing;
            } else if store.cache_epoch() != state.visibility.cache {
                request += 1;
                history_complete = false;
                sync = WindowSync::Syncing;
            }
            let public = store.public.as_ref().ok_or(SocialError::PublicStorage)?;
            let graph_revision = (store.cache_epoch(), public.graph_revision());
            let discover_source = matches!(&self.source, WindowSource::Feed(Source::Discover));
            let read = ReadView::new(
                &public.db,
                &store.private,
                self.viewer,
                self.session.options.allow_loopback_relay,
            )?
            .with_state(&store.moderation, &store.lists);
            store
                .graph
                .refresh(&read, graph_revision, self.viewer, operation)?;
            let graph_data_expiration = store.graph.next_expiration();
            state.visibility.graph =
                store
                    .moderation
                    .max_social_distance()
                    .map(|_| GraphPolicyRevision {
                        observed: graph_revision.1,
                        current: public.graph_revision_signal(),
                        expiration: graph_data_expiration,
                    });
            let (read, discovery) = if discover_source {
                let graph = store.graph.discover(
                    &read,
                    graph_revision,
                    self.viewer,
                    &store.moderation,
                    operation,
                )?;
                (read.with_distances(Some(&graph.distances)), Some(graph))
            } else {
                (read.with_distances(store.graph.distances()), None)
            };
            let graph_expiration = graph_data_expiration
                .into_iter()
                .chain(discovery.and_then(crate::graph::Discover::next_expiration))
                .min();
            match &self.source {
                WindowSource::Thread(target) => {
                    let command = match command {
                        Some(Command::Anchor(id)) => Some(ThreadCommand::Anchor(id)),
                        Some(Command::Next) => Some(ThreadCommand::Next),
                        Some(Command::Previous) => Some(ThreadCommand::Previous),
                        Some(Command::Start) => Some(ThreadCommand::Start),
                        Some(Command::Refresh) | None => None,
                    };
                    let projection = crate::thread::project(
                        &read,
                        target,
                        state.page,
                        &mut state.thread_layout,
                        command,
                        operation,
                    )?;
                    let plan = Plan {
                        local_filters: projection.watched,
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
                            sync,
                            thread: Some(projection.view.context),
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
                    let query = source.query(&read, self.viewer, discovery)?;
                    let page = |upper, lower, count, nearest_lower| {
                        Ok::<_, SocialError>(
                            query
                                .page(&read, operation, upper, lower, count, nearest_lower)?
                                .rows,
                        )
                    };
                    match &command {
                        Some(Command::Anchor(id)) => {
                            let key = state
                                .keys
                                .iter()
                                .find(|key| key.id.to_hex() == *id)
                                .copied()
                                .ok_or(SocialError::InvalidConfiguration)?;
                            layout.anchor = Some(key);
                            layout.ceiling = state.keys.first().copied();
                        }
                        Some(Command::Start) => {
                            layout = Layout {
                                ceiling: None,
                                anchor: None,
                                count: state.page,
                            };
                            seek_older = false;
                        }
                        Some(Command::Previous) => {
                            seek_older = false;
                            if let Some(top) = state.keys.first().copied() {
                                let newer = page(None, Some(top), state.page + 1, true)?;
                                if newer.len() > state.page {
                                    layout.ceiling = Some(newer[1].0);
                                } else {
                                    layout.ceiling = None;
                                }
                                layout.count = (layout.count + state.page).min(MAX_WINDOW);
                            }
                        }
                        Some(Command::Next) => {
                            if layout.ceiling.is_none() {
                                layout.ceiling = state.keys.first().copied();
                            }
                            seek_older = true;
                            if query.network != FeedNetwork::Local
                                && history.since != Timestamp::UNIX_EPOCH
                                && (history_complete || !matches!(sync, WindowSync::Syncing))
                            {
                                if history_complete {
                                    let until = history.since;
                                    history = History {
                                        since: time::shift(until, -HISTORY_STEP),
                                        until,
                                    };
                                    history_lane = WindowHistoryLane::Older;
                                }
                                request += 1;
                                history_complete = false;
                                sync = WindowSync::Syncing;
                            }
                        }
                        _ => {}
                    }
                    let mut rows = page(layout.ceiling, None, layout.count + 1, false)?;
                    if seek_older && rows.len() > layout.count {
                        if layout.count == MAX_WINDOW {
                            let shift = page(layout.ceiling, None, MAX_WINDOW + state.page, false)?;
                            let offset = shift.len().saturating_sub(MAX_WINDOW);
                            layout.ceiling = shift.get(offset).map(|(key, _)| *key);
                            rows = shift.into_iter().skip(offset).collect();
                            if let Some(key) = rows.last().map(|(key, _)| *key) {
                                let older = page(Some(key), None, 2, false)?;
                                if let Some(next) =
                                    older.into_iter().find(|(candidate, _)| *candidate < key)
                                {
                                    rows.push(next);
                                }
                            }
                        } else {
                            layout.count = (layout.count + state.page).min(MAX_WINDOW);
                            rows = page(layout.ceiling, None, layout.count + 1, false)?;
                        }
                        seek_older = false;
                    }
                    if let Some(anchor) = layout.anchor
                        && rows
                            .get(layout.count)
                            .is_some_and(|(key, _)| *key >= anchor)
                        && !matches!(command, Some(Command::Next | Command::Previous))
                    {
                        layout.ceiling = Some(anchor);
                        rows = page(layout.ceiling, None, layout.count + 1, false)?;
                    }
                    let next_cached = rows.len() > layout.count;
                    rows.truncate(layout.count);
                    let previous_cached = if let Some(ceiling) = layout.ceiling {
                        !page(None, Some(ceiling), 1, false)?.is_empty()
                    } else {
                        false
                    };
                    let keys: Vec<_> = rows.iter().map(|(key, _)| *key).collect();
                    if layout.anchor.is_some_and(|key| !keys.contains(&key)) {
                        layout.anchor = None;
                    }
                    let events = rows.into_iter().map(|(_, event)| event).collect::<Vec<_>>();
                    let projection = read.posts(&events)?;
                    let FeedQuery {
                        filters,
                        network_filters,
                        has_private_members,
                        authority,
                        network,
                        next_expiration,
                        graph_inputs,
                    } = query;
                    let plan = Plan {
                        filters: network_filters,
                        local_filters: filters,
                        authority,
                        network,
                        route_related: !has_private_members,
                        missing: projection.missing,
                        related: graph_inputs.into_iter().chain(projection.related).collect(),
                        poll_votes: projection.poll_votes,
                        hints: projection.hints,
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
                            anchor: layout.anchor.map(|key| key.id.to_hex()),
                            previous_cached,
                            next_cached,
                            sync,
                            thread: None,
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
        } else if info.sync == WindowSync::Current
            && (state.plan.missing != plan.missing
                || state.plan.related != plan.related
                || state.plan.poll_votes != plan.poll_votes
                || state.plan.route_related != plan.route_related)
        {
            info.sync = WindowSync::Syncing;
        }
        state.layout = layout;
        state.seek_older = seek_older;
        state.keys = keys;
        state.history = history;
        state.history_lane = history_lane;
        state.history_complete = history_complete;
        state.sync = info.sync;
        state.reset_epoch = store.reset_epoch;
        state.visibility.moderation = self.moderation_revision.load(Ordering::Acquire);
        state.visibility.private_list = store.private_list_revision.load(Ordering::Acquire);
        state.visibility.cache = store.cache_epoch();
        state.visibility.expiration = expiration;
        state.request = request;
        if *state.plan != plan {
            state.plan = Arc::new(plan);
        }
        self.publish(state, posts, info);
        Ok(())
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
        Ok(())
    }

    fn publish(&self, state: &mut State, posts: Vec<PostView>, info: WindowInfo) {
        if posts == state.snapshot.posts && info == state.snapshot.info {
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

    pub(crate) fn network_plan(&self) -> Option<(u64, History, Plan, WindowHistoryLane)> {
        let state = self.state.lock().unwrap();
        state.as_ref().map(|state| {
            (
                state.request,
                state.history,
                (*state.plan).clone(),
                state.history_lane,
            )
        })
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
                    match self.project(&mut state, store, &operation, None) {
                        Ok(()) => {
                            self.install_state(state)?;
                        }
                        Err(_) => store.notify_views(),
                    }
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
                    sync: WindowSync::Syncing,
                    thread: None,
                },
                posts: Vec::new(),
            }),
            delta: None,
            layout: Layout {
                ceiling: None,
                anchor: None,
                count: page,
            },
            thread_layout: ThreadLayout::default(),
            keys: Vec::new(),
            plan: Arc::default(),
            page,
            request: 0,
            history: latest_history(),
            history_lane: WindowHistoryLane::Latest,
            history_complete: false,
            seek_older: false,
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
                        let changed = store.view_changed(&mut state.view_revision, |note| {
                            state.plan.observes(note, window.viewer)
                        })?;
                        if !changed {
                            window.install_state(state)?;
                        }
                        Ok(changed)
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
        retry = projected.is_err();
    }
}
