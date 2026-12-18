use crate::storage::PageAdmission;
use std::collections::{BTreeMap, BTreeSet, HashMap};
use std::sync::{Arc, Mutex, Weak};
use std::time::Duration;

use futures::{StreamExt, future::BoxFuture, stream};
use jiff::{SignedDuration, Timestamp};
use nostr::filter::MatchEventOptions;
use nostr::prelude::{Filter, Kind, PublicKey, Timestamp as NostrTimestamp};
use tokio::time::Instant;
use tokio_util::sync::CancellationToken;

use crate::feed::FeedNetwork;
use crate::presentation::{Target, resolution_filters};
use crate::recommend;
use crate::relay::{Network, RequestPriority};
use crate::routing::Routing;
use crate::runtime::Operation;
use crate::sync::{self, History, Scope};
use crate::time;
use crate::window::{Plan, WindowActivity};
use crate::{CoverageState, SocialError, SocialSession, SocialWindow, WindowSync};

const MAX_HISTORY_ROUTES: usize = 24;
const HISTORY_CONCURRENCY: usize = 2;
const MAX_SESSION_LIVE_ROUTES: usize = crate::relay::WINDOW_LIVE_LIMIT;
const MAX_LIVE_FILTERS: usize = 16;
const MAX_RELATED_BATCHES: usize = 6;
const MAX_ENGAGEMENT_BATCHES: usize = 8;
const CATCH_UP: Duration = Duration::from_secs(30);
const DISCOVERY_REFRESH: Duration = Duration::from_secs(15 * 60);
const DISCOVERY_SAMPLE_SIZE: usize = 128;
const DISCOVERY_STARTUP_PAGES: u8 = 3;
const DISCOVERY_LOOKUP_TARGETS: usize = 48;
const DISCOVERY_LOOKUP_LIMIT: usize = 32;
const DISCOVERY_LOOKUP_FILTERS: usize = 3;
const DISCOVERY_ACTIVITY_DAYS: u64 = 6;
const DISCOVERY_ACTIVITY_LOOKUP_LIMIT: usize = 48;
const DISCOVERY_ACTIVITY_BUDGET: Duration = Duration::from_secs(14);
const DISCOVERY_ACTIVITY_SAMPLE_BUDGET: Duration = Duration::from_secs(5);
const COVER_OVERLAP: SignedDuration = SignedDuration::from_mins(3);

type Routes = BTreeMap<String, Vec<Filter>>;
type Attempts = HashMap<(String, String), (Instant, bool)>;

struct NetworkDemand {
    owner: u64,
    activity: WindowActivity,
    visible: Vec<String>,
    page: PageAdmission,
}

#[derive(Clone, Copy)]
pub(crate) enum LivePurpose {
    Window,
    Notifications,
    Private,
}

struct HistorySync<'a> {
    session: &'a SocialSession,
    network: &'a Network,
    operation: &'a Operation,
    routes: &'a Routes,
    selected: bool,
    history: History,
    lane: sync::WindowHistoryLane,
    page: Option<PageAdmission>,
    hydrate_discover: bool,
}

#[derive(Default)]
struct RoutesForWindow {
    feed: Routes,
    discovery_posts: Routes,
    discovery: Routes,
    discovery_supplemental: Routes,
    related: Routes,
    engagement: Routes,
    references: BTreeMap<Target, Vec<String>>,
    polls: Routes,
    live: Routes,
    focused: Routes,
    unrouted: bool,
}

struct DiscoveryHistory {
    // Inclusive Nostr timestamp for the next public sample, or None at exhaustion.
    until: Option<u64>,
    startup_pages: u8,
    due: Instant,
}

#[derive(Default)]
pub(crate) struct LiveSubscriptions {
    state: Mutex<LiveSubscriptionState>,
}

#[derive(Default)]
struct LiveSubscriptionState {
    owners: HashMap<u64, (Routes, Routes)>,
    workers: HashMap<String, CancellationToken>,
    rotation: usize,
    last_rotation: Option<Instant>,
}

impl Network {
    fn update_live(
        self: &Arc<Self>,
        owner: u64,
        feed: Routes,
        focused: Routes,
        session: &Arc<SocialSession>,
    ) {
        let mut state = self.live_subscriptions.state.lock().unwrap();
        if self.policy.is_cancelled() {
            return;
        }
        if feed.is_empty() && focused.is_empty() {
            state.owners.remove(&owner);
        } else {
            state.owners.insert(owner, (feed, focused));
        }
        if state.owners.is_empty() {
            state.rotation = 0;
            state.last_rotation = Some(Instant::now());
        }

        let mut feed = BTreeMap::<String, BTreeMap<String, Filter>>::new();
        let mut focused = BTreeMap::<String, BTreeMap<String, Filter>>::new();
        for (feed_routes, focused_routes) in state.owners.values() {
            collect_live_filters(&mut feed, feed_routes);
            collect_live_filters(&mut focused, focused_routes);
        }
        for (url, filters) in &focused {
            if let Some(feed_filters) = feed.get_mut(url) {
                for key in filters.keys() {
                    feed_filters.remove(key);
                }
            }
        }
        feed.retain(|_, filters| !filters.is_empty());
        let mut feed = live_batches(feed);
        let mut focused = live_batches(focused);
        if let Some(last) = state.last_rotation {
            if last.elapsed() >= CATCH_UP {
                state.rotation = state.rotation.wrapping_add(1);
                state.last_rotation = Some(Instant::now());
            }
        } else {
            state.last_rotation = Some(Instant::now());
        }
        rotate(&mut focused, state.rotation);
        rotate(&mut feed, state.rotation);
        let reserve_feed = usize::from(!focused.is_empty() && !feed.is_empty());
        let focused_slots = focused.len().min(MAX_SESSION_LIVE_ROUTES - reserve_feed);
        let feed_slots = feed.len().min(MAX_SESSION_LIVE_ROUTES - focused_slots);
        let desired = focused
            .into_iter()
            .take(focused_slots)
            .chain(feed.into_iter().take(feed_slots))
            .collect::<HashMap<_, _>>();
        if desired.is_empty() {
            state.rotation = 0;
        }

        state.workers.retain(|key, stop| {
            if desired.contains_key(key) {
                true
            } else {
                stop.cancel();
                false
            }
        });
        for (key, (url, filters)) in desired {
            if state.workers.contains_key(&key) {
                continue;
            }
            let stop = self.policy.child_token();
            state.workers.insert(key, stop.clone());
            session.tasks.spawn_on(
                follow(
                    session.clone(),
                    self.clone(),
                    stop,
                    url,
                    filters,
                    LivePurpose::Window,
                ),
                &session.runtime,
            );
        }
    }
}

fn collect_live_filters(output: &mut BTreeMap<String, BTreeMap<String, Filter>>, routes: &Routes) {
    for (url, filters) in routes {
        for filter in filters {
            output
                .entry(url.clone())
                .or_default()
                .insert(filter.as_json(), filter.clone());
        }
    }
}

fn live_batches(
    routes: BTreeMap<String, BTreeMap<String, Filter>>,
) -> Vec<(String, (String, Vec<Filter>))> {
    routes
        .into_iter()
        .flat_map(|(url, filters)| {
            filters
                .into_values()
                .collect::<Vec<_>>()
                .chunks(MAX_LIVE_FILTERS)
                .map(|filters| {
                    let filters = filters.to_vec();
                    let key = serde_json::to_string(&(
                        url.as_str(),
                        filters.iter().map(Filter::as_json).collect::<Vec<_>>(),
                    ))
                    .expect("serializing a relay route cannot fail");
                    (key, (url.clone(), filters))
                })
                .collect::<Vec<_>>()
        })
        .collect()
}

fn rotate(routes: &mut [(String, (String, Vec<Filter>))], offset: usize) {
    if !routes.is_empty() {
        routes.rotate_left(offset % routes.len());
    }
}

pub(crate) async fn run(
    window: Weak<SocialWindow>,
    session: Arc<SocialSession>,
    network: Arc<Network>,
    stop: CancellationToken,
) {
    let Some(window_handle) = window.upgrade() else {
        return;
    };
    let Some(owner) = window_handle.network_owner() else {
        return;
    };
    let wake = window_handle.network_wake.clone();
    drop(window_handle);
    let mut network_changes = session.network_changes();
    let mut state = SyncState::default();
    let mut inbox = None;
    loop {
        if stop.is_cancelled() {
            break;
        }
        let Some(window_handle) = window.upgrade() else {
            break;
        };
        let Some((request, history, plan, lane)) = window_handle.network_plan() else {
            break;
        };
        let (activity, visible, activity_token) = window_handle.network_demand();
        if matches!(activity, WindowActivity::Visible | WindowActivity::Focused)
            && !plan.thread_live.is_empty()
        {
            inbox.get_or_insert_with(|| crate::private_events::subscribe(&session, &network));
        } else {
            inbox = None;
        }
        let page = window_handle.page_admission(request);
        drop(window_handle);
        if state.demand.as_ref() != Some(&(activity, visible.clone())) {
            state.demand = Some((activity, visible));
            state.demand_since = Some(Instant::now());
            state.stable_demand = None;
        }
        let visible = state
            .demand
            .as_ref()
            .map_or(&[][..], |(_, ids)| ids.as_slice());
        let engagement_visible =
            if activity != WindowActivity::Suspended && state.stable_demand == state.demand {
                visible.to_vec()
            } else {
                Vec::new()
            };
        let demand = NetworkDemand {
            owner,
            activity,
            visible: engagement_visible,
            page,
        };
        if activity == WindowActivity::Suspended || plan.network == FeedNetwork::Local {
            network.update_live(owner, Routes::new(), Routes::new(), &session);
            if let Some(window) = window.upgrade() {
                window
                    .network_result(
                        request,
                        &plan,
                        state.history_complete,
                        if activity == WindowActivity::Suspended {
                            WindowSync::Suspended
                        } else {
                            WindowSync::Local
                        },
                    )
                    .await;
            }
        } else {
            let _ = session
                .clone()
                .maintain_public_cache_if_needed(&activity_token)
                .await;
            let operation =
                Operation::background(&activity_token, Some(session.options.deadline()));
            let result = update(
                &session,
                &network,
                &operation,
                &plan,
                &demand,
                (request, history, lane),
                &mut state,
            )
            .await;
            if let Some(window) = window.upgrade()
                && !activity_token.is_cancelled()
            {
                match result {
                    Ok((complete, status)) => {
                        window
                            .network_result(request, &plan, complete, status)
                            .await
                    }
                    Err(_) => {
                        window
                            .network_result(request, &plan, false, WindowSync::Partial)
                            .await
                    }
                }
            }
        }
        tokio::select! {
            biased;
            () = stop.cancelled() => break,
            result = network_changes.changed() => {
                if result.is_err() { break; }
                state.repair_live = true;
            },
            () = wake.notified() => {},
            () = async {
                if activity != WindowActivity::Suspended {
                    if let Some(since) = state.demand_since {
                        tokio::time::sleep_until(since + Duration::from_millis(350)).await;
                    } else {
                        std::future::pending().await
                    }
                } else {
                    std::future::pending().await
                }
            } => {
                state.stable_demand = state.demand.clone();
                state.demand_since = None;
            },
            () = async {
                if activity == WindowActivity::Suspended || plan.network == FeedNetwork::Local { std::future::pending().await }
                else {
                    let interval = if state.more_unattempted { Duration::from_millis(100) } else { CATCH_UP };
                    tokio::time::sleep(interval).await
                }
            } => {}
        }
    }
    network.update_live(owner, Routes::new(), Routes::new(), &session);
}

#[derive(Default)]
struct SyncState {
    feed: Routes,
    request: Option<(u64, History, sync::WindowHistoryLane)>,
    cache_epoch: Option<u64>,
    history_complete: bool,
    live_through: Option<Timestamp>,
    repair_live: bool,
    history_attempts: Attempts,
    catch_up: Option<(History, Attempts)>,
    related_attempts: Attempts,
    engagement_attempts: Attempts,
    reference_attempts: BTreeMap<(Target, String), Instant>,
    poll_attempts: Attempts,
    discovery_attempts: Attempts,
    discovery_activity_due: BTreeMap<String, Instant>,
    discovery_history: BTreeMap<String, DiscoveryHistory>,
    discovery_supplemental_attempts: Attempts,
    more_unattempted: bool,
    demand: Option<(WindowActivity, Vec<String>)>,
    demand_since: Option<Instant>,
    stable_demand: Option<(WindowActivity, Vec<String>)>,
}

impl SyncState {
    fn prepare_history(
        &mut self,
        requested: (u64, History, sync::WindowHistoryLane),
        routes: &Routes,
        replaced: bool,
    ) {
        if replaced {
            self.related_attempts.clear();
            self.engagement_attempts.clear();
            self.reference_attempts.clear();
            self.poll_attempts.clear();
            self.discovery_attempts.clear();
            self.discovery_history.clear();
            self.discovery_supplemental_attempts.clear();
        }
        if replaced || self.feed != *routes {
            self.request = None;
            self.catch_up = None;
            self.live_through = None;
        }
        if self.request != Some(requested) {
            self.history_attempts.clear();
            self.history_complete = false;
        }
    }
}

async fn update(
    session: &Arc<SocialSession>,
    network: &Arc<Network>,
    operation: &Operation,
    plan: &Plan,
    demand: &NetworkDemand,
    requested: (u64, History, sync::WindowHistoryLane),
    state: &mut SyncState,
) -> Result<(bool, WindowSync), SocialError> {
    let (_, history, lane) = requested;
    let cache_epoch = session
        .with_store(operation, |store| Ok(store.cache_epoch()))
        .await?;
    let routes = route(
        session,
        network,
        operation,
        plan,
        demand.activity,
        &demand.visible,
    )
    .await?;
    operation.check()?;
    state.more_unattempted = false;
    if routes.feed.is_empty()
        && routes.discovery_posts.is_empty()
        && routes.discovery.is_empty()
        && routes.discovery_supplemental.is_empty()
        && routes.related.is_empty()
        && routes.engagement.is_empty()
        && routes.references.is_empty()
        && routes.polls.is_empty()
        && routes.focused.is_empty()
    {
        network.update_live(demand.owner, Routes::new(), Routes::new(), session);
        return Ok((false, WindowSync::Offline));
    }
    let replaced = state.cache_epoch.replace(cache_epoch) != Some(cache_epoch);
    if replaced {
        state.discovery_activity_due.clear();
    }
    let activity_sampled = sync_discovery_activity(
        session,
        network,
        operation,
        &routes.discovery_posts,
        &mut state.discovery_activity_due,
    )
    .await;
    // Retain the history pass's budget after the public candidate pass.
    let history_operation;
    let operation = if activity_sampled {
        history_operation =
            Operation::background(operation.policy_token(), Some(session.options.deadline()));
        &history_operation
    } else {
        operation
    };
    let (live, focused) = if demand.activity == WindowActivity::Preparing {
        (Routes::new(), Routes::new())
    } else {
        (routes.live.clone(), routes.focused.clone())
    };
    network.update_live(demand.owner, live, focused, session);
    let mut history_routes = routes.feed.clone();
    if lane == sync::WindowHistoryLane::Older && plan.network == FeedNetwork::Discovery {
        for (url, filters) in &routes.discovery_posts {
            for filter in filters {
                add(&mut history_routes, url, filter.clone());
            }
        }
    }
    let mut history_identity = routes.feed.clone();
    for (url, filters) in &routes.discovery_posts {
        for filter in filters {
            add(&mut history_identity, url, filter.clone());
        }
    }
    state.prepare_history(requested, &history_identity, replaced);

    let now = time::now();
    let selected = matches!(plan.network, FeedNetwork::Selected(_));
    let historical = !state.history_complete;
    // An older page can extend the cache, but only work covering the live range
    // can initialize or advance the live frontier.
    let latest_pending = historical && lane == sync::WindowHistoryLane::Latest;
    if state.catch_up.is_none()
        && (!latest_pending || state.live_through.is_some() || now - history.until >= COVER_OVERLAP)
        && (state.repair_live
            || state
                .live_through
                .is_none_or(|through| now - through >= COVER_OVERLAP / 2))
    {
        let since = state
            .live_through
            .or(latest_pending.then_some(history.until))
            .map_or_else(
                || time::shift(now, -crate::window::INITIAL_HISTORY),
                |through| time::shift(through, -COVER_OVERLAP),
            );
        state.catch_up = Some((History { since, until: now }, Attempts::new()));
        state.repair_live = false;
    }

    let history_work = operation.reserve(Duration::from_millis(300));
    let work = |range, lane| HistorySync {
        session,
        network,
        operation: &history_work,
        routes: if lane == sync::WindowHistoryLane::Older && plan.network == FeedNetwork::Discovery
        {
            &history_routes
        } else {
            &routes.feed
        },
        selected,
        history: range,
        lane,
        page: (lane == sync::WindowHistoryLane::Older).then(|| demand.page.clone()),
        hydrate_discover: lane == sync::WindowHistoryLane::Older
            && plan.network == FeedNetwork::Discovery,
    };
    let discovery_routes_present = !routes.discovery.is_empty();
    let (page, catch_up, related, _, references_pending, polls, discovery, _) = tokio::join!(
        async {
            if historical {
                Some(sync_history(work(history, lane), &mut state.history_attempts).await)
            } else {
                None
            }
        },
        async {
            if let Some((range, attempts)) = &mut state.catch_up {
                Some(sync_history(work(*range, sync::WindowHistoryLane::CatchUp), attempts).await)
            } else {
                None
            }
        },
        sync_related(
            session,
            network,
            operation,
            routes.related,
            selected,
            &mut state.related_attempts
        ),
        sync_engagement(
            session,
            network,
            operation,
            routes.engagement,
            cache_epoch,
            &mut state.engagement_attempts
        ),
        sync_references(
            session,
            network,
            operation,
            routes.references,
            cache_epoch,
            &mut state.reference_attempts
        ),
        sync_related(
            session,
            network,
            operation,
            routes.polls,
            selected,
            &mut state.poll_attempts
        ),
        sync_discovery(
            session,
            network,
            operation,
            routes.discovery,
            &mut state.discovery_attempts,
            Some(&mut state.discovery_history),
        ),
        sync_discovery(
            session,
            network,
            operation,
            routes.discovery_supplemental,
            &mut state.discovery_supplemental_attempts,
            None,
        ),
    );
    state.feed = history_identity;
    state.request = Some(requested);
    let discover = plan.network == FeedNetwork::Discovery;
    let mut incomplete = if discover {
        !discovery_routes_present || !discovery.complete || routes.unrouted
    } else {
        routes.unrouted || !related.complete || !polls.complete
    };
    state.more_unattempted |= related.progressing || polls.progressing || references_pending;
    state.more_unattempted |= discovery.progressing;
    if let Some(page) = page {
        state.history_complete = page.complete;
        state.more_unattempted |= page.progressing;
        if latest_pending && page.complete {
            state.live_through = Some(
                state
                    .live_through
                    .map_or(history.until, |through| through.max(history.until)),
            );
        }
    }
    if let Some(catch_up) = catch_up {
        state.more_unattempted |= catch_up.progressing;
        incomplete |= !catch_up.complete;
        if catch_up.complete {
            let (range, _) = state.catch_up.take().unwrap();
            state.more_unattempted |= state.repair_live;
            state.live_through = Some(
                state
                    .live_through
                    .map_or(range.until, |through| through.max(range.until)),
            );
        } else if !catch_up.progressing
            && let Some((range, attempts)) = &mut state.catch_up
        {
            // Retry unresolved gaps while extending the pass to new relay activity.
            if now > range.until {
                range.until = now;
                attempts.clear();
            }
        }
    }
    if session
        .with_store(operation, |store| Ok(store.cache_epoch()))
        .await?
        != cache_epoch
    {
        return Err(SocialError::CommitUnconfirmed);
    }
    let complete = state.history_complete;
    incomplete |= state.live_through.is_none();
    Ok((
        complete,
        if discovery.progressing {
            WindowSync::Syncing
        } else if incomplete || !complete {
            WindowSync::Partial
        } else {
            WindowSync::Current
        },
    ))
}

async fn route(
    session: &SocialSession,
    network: &Network,
    operation: &Operation,
    plan: &Plan,
    activity: WindowActivity,
    visible: &[String],
) -> Result<RoutesForWindow, SocialError> {
    let authors = plan
        .filters
        .iter()
        .filter_map(|filter| filter.authors.as_ref())
        .flatten()
        .copied()
        .chain(
            plan.authority
                .iter()
                .flat_map(|filter| filter.authors.iter().flatten())
                .copied(),
        )
        .chain(
            plan.missing
                .iter()
                .chain(&plan.related)
                .filter(|_| plan.route_related || plan.network == FeedNetwork::Discovery)
                .filter_map(|filter| filter.authors.as_ref())
                .flatten()
                .copied(),
        )
        .chain(
            plan.thread_live
                .iter()
                .filter_map(|filter| filter.authors.as_ref())
                .flatten()
                .copied(),
        )
        .chain(plan.thread_author)
        .chain(
            visible
                .iter()
                .filter_map(|id| plan.reference_demands.get(id))
                .flatten()
                .filter_map(|(target, _)| match target {
                    Target::Address(coordinate) => Some(coordinate.public_key),
                    _ => None,
                }),
        )
        .chain(
            visible
                .iter()
                .filter_map(|id| plan.engagement.get(id))
                .flatten()
                .filter_map(|filter| {
                    if plan.route_related {
                        filter.authors.as_ref()
                    } else {
                        None
                    }
                })
                .flatten()
                .copied(),
        )
        .collect::<std::collections::BTreeSet<_>>()
        .into_iter()
        .collect::<Vec<_>>();
    let allow_loopback = session.options.allow_loopback_relay;
    if !authors.is_empty() && !matches!(plan.network, FeedNetwork::Selected(_)) {
        let routes = session
            .discover_routes(network, &authors, operation, |routing| {
                let authors = &authors;
                async move {
                    let routes = window_routes(
                        routing,
                        plan,
                        authors,
                        allow_loopback,
                        false,
                        activity,
                        visible,
                    )
                    .await?;
                    Ok((!routes.feed.is_empty()
                        || !routes.related.is_empty()
                        || !routes.engagement.is_empty()
                        || !routes.references.is_empty()
                        || !routes.polls.is_empty()
                        || !routes.focused.is_empty())
                    .then_some(routes))
                }
            })
            .await?;
        if let Some(routes) = routes.filter(|routes| !routes.unrouted) {
            return Ok(routes);
        }
    }
    let routing = session
        .with_store(operation, |store| Routing::load(store, &authors))
        .await?;
    window_routes(
        routing,
        plan,
        &authors,
        allow_loopback,
        true,
        activity,
        visible,
    )
    .await
}

async fn window_routes(
    routing: Routing,
    plan: &Plan,
    authors: &[PublicKey],
    allow_loopback: bool,
    allow_discovery_fallback: bool,
    activity: WindowActivity,
    visible: &[String],
) -> Result<RoutesForWindow, SocialError> {
    let configured = routing.configured();
    let mut fallback: Vec<_> = configured
        .iter()
        .filter(|relay| relay.read)
        .take(4)
        .map(|relay| relay.url.clone())
        .collect();
    if allow_discovery_fallback && !routing.restricted() && fallback.is_empty() {
        fallback.extend(
            configured
                .iter()
                .filter(|relay| relay.discovery)
                .take(2)
                .map(|relay| relay.url.clone()),
        );
    }
    if let FeedNetwork::Selected(url) = &plan.network
        && routing.restricted()
        && !routing.read_enabled(url)
    {
        return Ok(RoutesForWindow {
            unrouted: true,
            ..RoutesForWindow::default()
        });
    }
    let permitted_hints = |hints: &[String]| {
        hints
            .iter()
            .filter(|url| !routing.restricted() || routing.read_enabled(url))
            .cloned()
            .collect::<Vec<_>>()
    };
    let plan_hints = permitted_hints(&plan.hints);
    let read = routing
        .read_routes(authors, &fallback, allow_loopback)
        .await?;
    let interaction = routing.interaction_routes(authors, allow_loopback).await?;
    let routed: std::collections::HashSet<_> = read.values().flatten().copied().collect();
    let required_filters = if plan.network == FeedNetwork::Discovery {
        plan.filters.iter().collect::<Vec<_>>()
    } else {
        plan.filters
            .iter()
            .chain(&plan.missing)
            .chain(&plan.related)
            .chain(plan.authority.iter())
            .filter(|_| plan.route_related || plan.authority.is_some())
            .collect()
    };
    let required_authors = required_filters
        .into_iter()
        .filter_map(|filter| filter.authors.as_ref())
        .flatten()
        .copied()
        .collect::<std::collections::BTreeSet<_>>();
    let mut unrouted = !matches!(plan.network, FeedNetwork::Selected(_))
        && required_authors
            .iter()
            .any(|author| !routed.contains(author));
    let mut feed = Routes::new();
    let mut discovery_posts = Routes::new();
    let mut discovery = Routes::new();
    let mut discovery_supplemental = Routes::new();
    if plan.network == FeedNetwork::Discovery {
        // This fixed sample is deliberately independent of ranked recommendations,
        // visible rows, and engagement/reference hints. It gives a new account a
        // bounded public sample from configured read relays.
        let now = time::now();
        let since = time::shift(now, -SignedDuration::from_hours(168));
        let since = time::shift(
            since,
            -SignedDuration::from_secs(
                since
                    .as_second()
                    .rem_euclid(DISCOVERY_REFRESH.as_secs() as i64),
            ),
        );
        let post_filter = crate::recommend::post_filter();
        let post_sample = post_filter
            .clone()
            .since(time::to_nostr(since))
            .limit(DISCOVERY_SAMPLE_SIZE);
        let community_sample = Filter::new()
            .kind(Kind::from(34550))
            .since(time::to_nostr(since))
            .limit(128);
        for url in routing.public_sample_relays(3) {
            add(&mut discovery_posts, url, post_filter.clone());
            add(&mut discovery, url, post_sample.clone());
            add(&mut discovery_supplemental, url, community_sample.clone());
        }
    }
    if plan.network != FeedNetwork::PublicReferences {
        for filter in &plan.filters {
            match &plan.network {
                FeedNetwork::Selected(url) => add(&mut feed, url, filter.clone()),
                _ if plan.thread_author.is_some() => {
                    let assigned = route_unscoped(
                        &mut feed,
                        filter,
                        plan.thread_author,
                        &plan_hints,
                        &fallback,
                        &interaction,
                        allow_loopback,
                    );
                    unrouted |= !assigned;
                }
                _ => route_filter(&mut feed, filter, &fallback, &read),
            }
        }
    }
    let mut related = Routes::new();
    let mut engagement = Routes::new();
    let mut references = BTreeMap::new();
    let mut polls = Routes::new();
    if let Some(authority) = &plan.authority {
        route_filter(&mut related, authority, &fallback, &read);
    }
    let fallback = match &plan.network {
        FeedNetwork::Selected(url) => vec![url.clone()],
        _ => fallback,
    };
    let derived = plan
        .missing
        .iter()
        .chain(if plan.network == FeedNetwork::PublicReferences {
            plan.filters.as_slice()
        } else {
            &[]
        })
        .chain(&plan.related);
    for filter in derived.filter(|_| plan.route_related || plan.network == FeedNetwork::Discovery) {
        let assigned = if let Some(authors) = &filter.authors
            && !matches!(plan.network, FeedNetwork::Selected(_))
        {
            route_filter(&mut related, filter, &fallback, &read);
            authors.iter().all(|author| routed.contains(author))
        } else if plan.thread_author.is_some() {
            route_unscoped(
                &mut related,
                filter,
                plan.thread_author,
                &plan_hints,
                &fallback,
                &interaction,
                allow_loopback,
            )
        } else {
            for url in fallback.iter().take(2) {
                add(&mut related, url, filter.clone());
            }
            !fallback.is_empty()
        };
        let hinted = filter.ids.is_some() && !plan_hints.is_empty();
        if hinted {
            for url in plan_hints.iter().take(2) {
                add(&mut related, url, filter.clone());
            }
        }
        unrouted |= !assigned && !hinted;
    }
    if activity != WindowActivity::Suspended && plan.route_related {
        for id in visible {
            if let Some(dependencies) = plan.reference_demands.get(id) {
                let provenance = plan.engagement_hints.get(id).map_or(&[][..], Vec::as_slice);
                for (target, hint) in dependencies {
                    let author = match target {
                        Target::Address(coordinate) => Some(coordinate.public_key),
                        _ => plan.engagement.get(id).and_then(|filters| {
                            filters
                                .iter()
                                .find_map(|filter| filter.authors.as_ref()?.first().copied())
                        }),
                    };
                    let urls = references.entry(target.clone()).or_insert_with(Vec::new);
                    let candidates = hint
                        .iter()
                        .cloned()
                        .chain(provenance.iter().cloned())
                        .collect::<Vec<_>>();
                    let declared = read
                        .iter()
                        .filter(|(_, authors)| {
                            author.is_some_and(|author| authors.contains(&author))
                        })
                        .map(|(url, _)| url.clone())
                        .collect::<Vec<_>>();
                    let hints = permitted_hints(
                        &candidates.into_iter().chain(declared).collect::<Vec<_>>(),
                    );
                    *urls = crate::routing::merge_interaction_routes(
                        urls,
                        &hints,
                        &[],
                        allow_loopback,
                        4,
                    );
                }
            }
            if let Some(filters) = plan.engagement.get(id) {
                let author = filters
                    .iter()
                    .find_map(|filter| filter.authors.as_ref()?.first().copied());
                for filter in filters {
                    if filter.authors.is_some() {
                        route_filter(&mut engagement, filter, &fallback, &read);
                    } else {
                        let hints = plan.engagement_hints.get(id).map_or(&[][..], Vec::as_slice);
                        route_unscoped(
                            &mut engagement,
                            filter,
                            author.or(plan.thread_author),
                            &permitted_hints(hints),
                            &fallback,
                            &interaction,
                            allow_loopback,
                        );
                    }
                }
            }
        }
        for filters in engagement.values_mut() {
            *filters = crate::engagement::batch(std::mem::take(filters));
        }
    }
    for scope in plan.poll_votes.iter().filter(|scope| {
        plan.route_related && visible.iter().any(|id| id == &scope.poll_id.to_hex())
    }) {
        let (urls, complete) = scope.routes(allow_loopback);
        unrouted |= !complete;
        for url in urls {
            if routing.restricted() && !routing.read_enabled(&url) {
                unrouted = true;
            } else {
                add(&mut polls, &url, scope.filter.clone());
            }
        }
    }
    let mut live = Routes::new();
    let mut focused = Routes::new();
    let now = time::to_nostr(time::now());
    if activity != WindowActivity::Suspended && plan.network == FeedNetwork::Discovery {
        let filter = crate::recommend::post_filter().limit(0);
        for url in discovery_posts.keys() {
            add(&mut live, url, filter.clone());
        }
    }
    // Related-event filters are one-shot historical work. Keeping them live
    // multiplies subscriptions as a window discovers replies, reactions, and
    // references. Focused thread and visible-engagement demand is coordinated
    // separately from this feed route set.
    if plan.thread_live.is_empty() {
        for (url, filters) in &feed {
            for filter in filters.iter().filter(|filter| {
                filter.ids.is_none() && filter.until.is_none_or(|until| until >= now)
            }) {
                let filter = filter.clone().limit(0);
                let items = live.entry(url.clone()).or_default();
                if !items.contains(&filter) {
                    items.push(filter);
                }
            }
        }
    }
    if activity != WindowActivity::Suspended {
        let routes = if activity == WindowActivity::Focused {
            &mut focused
        } else {
            &mut live
        };
        for (url, filters) in &feed {
            for filter in filters {
                if plan.thread_live.iter().any(|thread_filter| {
                    let mut thread_filter = thread_filter.clone();
                    thread_filter.limit = None;
                    thread_filter == *filter
                }) {
                    add(routes, url, filter.clone().limit(0));
                }
            }
        }
    }
    for urls in references.values_mut() {
        *urls = crate::routing::merge_interaction_routes(urls, &[], &fallback, allow_loopback, 4);
    }
    references.retain(|_, urls| !urls.is_empty());
    Ok(RoutesForWindow {
        feed,
        discovery_posts,
        discovery,
        discovery_supplemental,
        related,
        engagement,
        references,
        polls,
        live,
        focused,
        unrouted,
    })
}

fn route_unscoped(
    out: &mut Routes,
    filter: &Filter,
    preferred_author: Option<PublicKey>,
    hints: &[String],
    fallback: &[String],
    authors_by_relay: &BTreeMap<String, Vec<PublicKey>>,
    allow_loopback: bool,
) -> bool {
    let declared = preferred_author
        .into_iter()
        .flat_map(|author| {
            authors_by_relay
                .iter()
                .filter(move |(_, authors)| authors.contains(&author))
                .map(|(url, _)| url.clone())
        })
        .collect::<Vec<_>>();
    let routes =
        crate::routing::merge_interaction_routes(&declared, hints, fallback, allow_loopback, 4);
    for url in &routes {
        add(out, url, filter.clone());
    }
    !routes.is_empty()
}

fn route_filter(
    out: &mut Routes,
    filter: &Filter,
    fallback: &[String],
    authors_by_relay: &BTreeMap<String, Vec<PublicKey>>,
) {
    if let Some(authors) = &filter.authors {
        for (url, routed) in authors_by_relay {
            let authors: std::collections::BTreeSet<_> = routed
                .iter()
                .copied()
                .filter(|key| authors.contains(key))
                .collect();
            for authors in authors
                .into_iter()
                .collect::<Vec<_>>()
                .chunks(sync::AUTHORS_PER_FILTER)
            {
                let mut filter = filter.clone();
                filter.authors = Some(authors.iter().copied().collect());
                add(out, url, filter);
            }
        }
    } else {
        for url in fallback {
            add(out, url, filter.clone());
        }
    }
}

fn add(routes: &mut Routes, url: &str, filter: Filter) {
    let items = routes.entry(url.to_owned()).or_default();
    if !items.contains(&filter) {
        items.push(filter);
    }
}

#[derive(Default)]
struct ReadProgress {
    complete: bool,
    progressing: bool,
}

async fn sync_history(work: HistorySync<'_>, attempts: &mut Attempts) -> ReadProgress {
    let HistorySync {
        session,
        network,
        operation,
        routes,
        selected,
        history,
        lane,
        page,
        hydrate_discover,
    } = work;
    let mut scopes: Vec<_> = routes
        .iter()
        .flat_map(|(url, filters)| {
            filters
                .iter()
                .map(move |filter| ((url.clone(), filter.as_json()), filter.clone()))
        })
        .collect();
    let total = scopes.len();
    scopes.retain(|(key, _)| !attempts.get(key).is_some_and(|(_, complete)| *complete));
    scopes.sort_by_key(|(key, _)| attempts.get(key).map(|(last, _)| *last));
    let reports = stream::iter(scopes.into_iter().take(MAX_HISTORY_ROUTES))
        .map(|(key, filter)| {
            let page = page.clone();
            async move {
                operation.check().ok()?;
                let started = Instant::now();
                let mut scope = Scope::new(filter, history).stable_window(lane);
                scope.relay_specific = selected || page.is_some();
                scope.page = page;
                let result = read_history(
                    session,
                    network,
                    &key.0,
                    &scope,
                    operation,
                    hydrate_discover,
                )
                .await
                .unwrap_or_default();
                Some((key, started, result))
            }
        })
        .buffer_unordered(HISTORY_CONCURRENCY)
        .collect::<Vec<_>>()
        .await;
    let mut progressing = false;
    for (key, started, result) in reports.into_iter().flatten() {
        progressing |= result.progressing;
        attempts.insert(key, (started, result.complete));
    }
    ReadProgress {
        complete: attempts.values().filter(|(_, complete)| *complete).count() == total,
        progressing: progressing || attempts.len() < total,
    }
}

async fn sync_related(
    session: &SocialSession,
    network: &Network,
    operation: &Operation,
    routes: Routes,
    selected: bool,
    attempted: &mut Attempts,
) -> ReadProgress {
    let now = Instant::now();
    let until = time::now();
    let keys: std::collections::HashSet<_> = routes
        .iter()
        .flat_map(|(url, filters)| {
            filters
                .iter()
                .map(move |filter| (url.clone(), filter.as_json()))
        })
        .collect();
    attempted.retain(|key, _| keys.contains(key));
    let mut batches = Vec::new();
    for (url, filters) in routes {
        batches.extend(filters.into_iter().filter_map(|filter| {
            let key = (url.clone(), filter.as_json());
            attempted
                .get(&key)
                .is_none_or(|(at, _)| *at <= now)
                .then_some((key, filter))
        }));
    }
    batches.sort_by_key(|(key, _)| attempted.get(key).map(|(at, _)| *at));
    let reports = stream::iter(batches.into_iter().take(MAX_RELATED_BATCHES))
        .map(|(key, filter)| async move {
            operation.check().ok()?;
            let url = key.0.as_str();
            let result = if let Some(mut scope) = Scope::related(filter, until) {
                scope.relay_specific = selected;
                read_history(session, network, url, &scope, operation, false)
                    .await
                    .unwrap_or_default()
            } else {
                ReadProgress::default()
            };
            Some((key, result))
        })
        .buffer_unordered(HISTORY_CONCURRENCY)
        .collect::<Vec<_>>()
        .await;
    let mut progressing = false;
    let now = Instant::now();
    for (key, result) in reports.into_iter().flatten() {
        progressing |= result.progressing;
        let retry = if result.progressing {
            now
        } else {
            now + CATCH_UP
        };
        attempted.insert(key, (retry, result.complete));
    }
    ReadProgress {
        complete: attempted.len() == keys.len()
            && attempted.values().all(|(_, complete)| *complete),
        progressing: progressing || attempted.len() < keys.len(),
    }
}

async fn sync_discovery(
    session: &SocialSession,
    network: &Network,
    operation: &Operation,
    mut routes: Routes,
    attempted: &mut Attempts,
    mut history: Option<&mut BTreeMap<String, DiscoveryHistory>>,
) -> ReadProgress {
    let now = Instant::now();
    let hydrate_profiles = history.is_some();
    let profile_relays: Vec<_> = routes.keys().cloned().collect();
    if let Some(history) = history.as_deref_mut() {
        history.retain(|url, _| routes.contains_key(url));
        for (url, scan) in history.iter() {
            if let Some(until) = scan.until
                && scan.due <= now
            {
                add(
                    &mut routes,
                    url,
                    crate::recommend::post_filter()
                        .until(NostrTimestamp::from(until))
                        .limit(DISCOVERY_SAMPLE_SIZE),
                );
            }
        }
    }
    let keys: std::collections::HashSet<_> = routes
        .iter()
        .flat_map(|(url, filters)| {
            filters
                .iter()
                .map(move |filter| (url.clone(), filter.as_json()))
        })
        .collect();
    attempted.retain(|key, _| keys.contains(key));
    let mut due = Vec::new();
    for (url, filters) in routes {
        due.extend(filters.into_iter().filter_map(|filter| {
            let key = (url.clone(), filter.as_json());
            attempted
                .get(&key)
                .is_none_or(|(retry, _)| *retry <= now)
                .then_some((key, filter))
        }));
    }
    due.sort_by_key(|(key, _)| attempted.get(key).map(|(retry, _)| *retry));
    let reports = stream::iter(due.into_iter().take(MAX_RELATED_BATCHES))
        .map(|(key, filter)| async move {
            operation.check().ok()?;
            let since = filter.since;
            let until = filter.until;
            let relay_url = key.0.clone();
            let read_url = relay_url.clone();
            let result = with_peer(network, &relay_url, operation, |peer| {
                Box::pin(async move {
                    let mut authors = BTreeSet::new();
                    let mut targets = Vec::new();
                    let mut seen = BTreeSet::new();
                    let mut oldest = None;
                    let coverage = sync::read_matching_observed(
                        session,
                        &peer,
                        &read_url,
                        &[filter],
                        operation,
                        |event| {
                            oldest =
                                Some(oldest.map_or(event.created_at, |prior: NostrTimestamp| {
                                    prior.min(event.created_at)
                                }));
                            // Only observe the fixed public sample. Ranked rows and
                            // private feedback never enter these requests.
                            if hydrate_profiles && crate::recommend::candidate(event) {
                                if authors.len() < sync::AUTHORS_PER_FILTER {
                                    authors.insert(event.pubkey);
                                }
                                for target in Target::aliases(event) {
                                    if targets.len() < DISCOVERY_SAMPLE_SIZE
                                        && seen.insert(target.clone())
                                    {
                                        targets.push(target);
                                    }
                                }
                            }
                        },
                    )
                    .await;
                    Ok((coverage?, authors, targets, oldest))
                })
            })
            .await;
            Some((key, since, until, result))
        })
        .buffer_unordered(HISTORY_CONCURRENCY)
        .collect::<Vec<_>>()
        .await;
    let now = Instant::now();
    let mut profile_authors = BTreeSet::new();
    let mut lookups = Routes::new();
    let mut archive_progress = Vec::new();
    for (key, since, until, result) in reports.into_iter().flatten() {
        let complete = if let Ok((coverage, authors, targets, oldest)) = result {
            profile_authors.extend(authors);
            let count = targets.len();
            let sample = count.min(DISCOVERY_LOOKUP_TARGETS);
            for index in 0..sample {
                // Spread checks across the sample, including its older end.
                let target =
                    &targets[index * count.saturating_sub(1) / sample.saturating_sub(1).max(1)];
                for filter in crate::presentation::reference_filters(
                    [target],
                    &[('e', &[1, 7, 1111]), ('a', &[7, 1111])],
                ) {
                    add(&mut lookups, &key.0, filter.limit(DISCOVERY_LOOKUP_LIMIT));
                }
            }
            let complete = coverage == CoverageState::Complete;
            let truncated = coverage == CoverageState::LimitTruncated && oldest.is_some();
            if hydrate_profiles && (complete || truncated) {
                let boundary = if truncated { oldest } else { since };
                archive_progress.push((
                    key.0.clone(),
                    until.is_some(),
                    boundary.and_then(|timestamp| timestamp.as_secs().checked_sub(1)),
                ));
            }
            complete || (hydrate_profiles && truncated)
        } else {
            false
        };
        attempted.insert(
            key,
            (
                now + if complete {
                    DISCOVERY_REFRESH
                } else {
                    CATCH_UP
                },
                complete,
            ),
        );
    }
    let mut hydration_failed = BTreeSet::new();
    if !profile_authors.is_empty() {
        // A relay can spend the whole sample deadline streaming posts. Give its
        // authors a separate short lookup under the same window cancellation.
        let hydration_operation =
            Operation::background(operation.policy_token(), Some(Duration::from_secs(5)));
        let hydration = &hydration_operation;
        let profiles = Filter::new()
            .kind(Kind::Metadata)
            .limit(profile_authors.len() * 2)
            .authors(profile_authors);
        for url in profile_relays {
            lookups.entry(url).or_default().insert(0, profiles.clone());
        }
        let coverage = stream::iter(lookups)
            .map(|(url, filters)| async move {
                let read_url = url.clone();
                let result = with_peer(network, &url, hydration, |peer| {
                    Box::pin(async move {
                        let (profiles, engagement) = filters.split_at(1);
                        // Keep each packet bounded and avoid blocking engagement
                        // behind profile lookups or an earlier slow packet.
                        let batches = engagement
                            .chunks(DISCOVERY_LOOKUP_FILTERS)
                            .map(<[Filter]>::to_vec)
                            .map(|batch| (batch, true))
                            .chain(std::iter::once((profiles.to_vec(), false)))
                            .collect::<Vec<_>>();
                        let peer = &peer;
                        let read_url = read_url.as_str();
                        let complete = stream::iter(batches)
                            .map(|(batch, verifies_engagement)| async move {
                                let result =
                                    sync::read_matching(session, peer, read_url, &batch, hydration)
                                        .await;
                                !verifies_engagement
                                    || matches!(
                                        result,
                                        Ok(CoverageState::Complete | CoverageState::LimitTruncated)
                                    )
                            })
                            .buffer_unordered(3)
                            .fold(true, |complete, result| async move { complete && result })
                            .await;
                        Ok(complete)
                    })
                })
                .await;
                (url, result)
            })
            .buffer_unordered(HISTORY_CONCURRENCY)
            .collect::<Vec<_>>()
            .await;
        for (url, result) in coverage {
            if !matches!(result, Ok(true)) {
                hydration_failed.insert(url.clone());
                for ((relay, _), attempt) in attempted.iter_mut() {
                    if relay == &url {
                        *attempt = (now + CATCH_UP, false);
                    }
                }
            }
        }
    }
    let mut progressing = false;
    if let Some(history) = history {
        let now = Instant::now();
        for (url, historical, until) in archive_progress {
            if historical {
                if hydration_failed.contains(&url) {
                    continue;
                }
                if let Some(scan) = history.get_mut(&url) {
                    scan.until = until;
                    scan.startup_pages = scan.startup_pages.saturating_sub(1);
                    scan.due = if scan.startup_pages == 0 {
                        now + CATCH_UP
                    } else {
                        now
                    };
                    progressing |= until.is_some() && scan.startup_pages > 0;
                }
            } else if let std::collections::btree_map::Entry::Vacant(scan) = history.entry(url) {
                scan.insert(DiscoveryHistory {
                    until,
                    startup_pages: DISCOVERY_STARTUP_PAGES,
                    due: now,
                });
                progressing |= until.is_some();
            }
        }
    }
    ReadProgress {
        complete: attempted.len() == keys.len()
            && attempted.values().all(|(_, complete)| *complete),
        progressing,
    }
}

async fn sync_discovery_activity(
    session: &SocialSession,
    network: &Network,
    operation: &Operation,
    relays: &Routes,
    due: &mut BTreeMap<String, Instant>,
) -> bool {
    let now = Instant::now();
    due.retain(|url, _| relays.contains_key(url));
    let ready = relays
        .keys()
        .filter(|url| due.get(*url).is_none_or(|next| *next <= now))
        .cloned()
        .collect::<Vec<_>>();
    if ready.is_empty() {
        return false;
    }
    let sample_until = time::to_nostr(time::now()).as_secs();
    let activity_operation =
        Operation::background(operation.policy_token(), Some(DISCOVERY_ACTIVITY_BUDGET));
    let operation = &activity_operation;
    let reports = stream::iter(ready)
        .map(|url| async move {
            let read_url = url.as_str();
            let result = with_peer(network, &url, operation, |peer| {
                Box::pin(async move {
                    let peer = &peer;
                    let sampling = &operation.limited_to(DISCOVERY_ACTIVITY_SAMPLE_BUDGET);
                    // Separate days give established discussions a chance despite a busy
                    // recent stream. The requests only depend on public relay events.
                    let mut pages = stream::iter(0..DISCOVERY_ACTIVITY_DAYS)
                        .map(|day| async move {
                            let filter = recommend::activity_filter()
                                .since(NostrTimestamp::from(
                                    sample_until.saturating_sub((day + 1) * 86_400),
                                ))
                                .until(NostrTimestamp::from(
                                    sample_until.saturating_sub(day * 86_400),
                                ))
                                .limit(DISCOVERY_SAMPLE_SIZE);
                            sync::req_matching(
                                peer,
                                &[filter],
                                DISCOVERY_SAMPLE_SIZE,
                                sampling,
                                MatchEventOptions::default(),
                            )
                            .await
                        })
                        .buffer_unordered(2);
                    let mut activity = Vec::new();
                    let mut covered = false;
                    while let Some(page) = pages.next().await {
                        covered |= matches!(
                            page.state,
                            CoverageState::Complete | CoverageState::LimitTruncated
                        );
                        activity
                            .extend(page.events.iter().filter_map(recommend::activity_reference));
                    }
                    let candidates = recommend::activity_targets(activity);
                    let mut posts = Vec::new();
                    for filter in resolution_filters(&candidates) {
                        let limit = filter.ids.as_ref().map_or(1, |ids| ids.len());
                        let response = sync::req_matching(
                            peer,
                            &[filter.limit(limit)],
                            limit,
                            operation,
                            MatchEventOptions::default(),
                        )
                        .await;
                        posts.extend(response.events.into_iter().filter(recommend::candidate));
                    }
                    posts.sort_by_key(|post| {
                        Target::aliases(post)
                            .filter_map(|alias| {
                                candidates.iter().position(|target| *target == alias)
                            })
                            .min()
                    });
                    let mut seen = BTreeSet::new();
                    posts.retain(|post| seen.insert(post.id));
                    posts.truncate(recommend::ACTIVITY_TARGET_LIMIT);
                    let lookups: Vec<_> = posts
                        .iter()
                        .map(|post| {
                            let aliases: Vec<_> = Target::aliases(post).collect();
                            let filters = crate::presentation::reference_filters(
                                &aliases,
                                &[('e', &[7]), ('e', &[1, 1111]), ('a', &[7]), ('a', &[1111])],
                            )
                            .into_iter()
                            .map(|filter| {
                                filter
                                    .since(post.created_at)
                                    .limit(DISCOVERY_ACTIVITY_LOOKUP_LIMIT)
                            })
                            .collect::<Vec<_>>();
                            (post.clone(), filters)
                        })
                        .collect();
                    let mut reads = stream::iter(lookups)
                        .map(|(post, filters)| async move {
                            // Addressable posts can need two packets. Keep the
                            // like and reply budgets independent of each other.
                            let mut events = Vec::new();
                            for packet in filters.chunks(2) {
                                let response = sync::req_matching(
                                    peer,
                                    packet,
                                    packet.len() * DISCOVERY_ACTIVITY_LOOKUP_LIMIT,
                                    operation,
                                    MatchEventOptions::default(),
                                )
                                .await;
                                events.extend(response.events);
                            }
                            let Some(evidence) = recommend::supporting_activity(&post, events)
                            else {
                                return Ok(false);
                            };
                            session.commit_from(post, Some(read_url), operation).await?;
                            for event in evidence {
                                session
                                    .commit_from(event, Some(read_url), operation)
                                    .await?;
                            }
                            Ok::<_, SocialError>(true)
                        })
                        .buffer_unordered(3);
                    let mut committed = false;
                    while let Some(result) = reads.next().await {
                        committed |= matches!(result, Ok(true));
                    }
                    if !posts.is_empty() {
                        let authors: BTreeSet<_> = posts.iter().map(|post| post.pubkey).collect();
                        let profiles = Filter::new()
                            .kind(Kind::Metadata)
                            .limit(authors.len())
                            .authors(authors);
                        let _ =
                            sync::read_matching(session, peer, read_url, &[profiles], operation)
                                .await;
                    }
                    Ok(covered && (committed || posts.is_empty()))
                })
            })
            .await;
            (url, result)
        })
        .buffer_unordered(HISTORY_CONCURRENCY)
        .collect::<Vec<_>>()
        .await;
    for (url, result) in reports {
        due.insert(
            url,
            now + if matches!(result, Ok(true)) {
                DISCOVERY_REFRESH
            } else {
                CATCH_UP
            },
        );
    }
    true
}

async fn sync_references(
    session: &SocialSession,
    network: &Network,
    operation: &Operation,
    routes: BTreeMap<Target, Vec<String>>,
    cache_epoch: u64,
    attempted: &mut BTreeMap<(Target, String), Instant>,
) -> bool {
    let now = Instant::now();
    attempted.retain(|(target, url), _| routes.get(target).is_some_and(|urls| urls.contains(url)));
    let mut due = Vec::new();
    let mut remaining = 0;
    for (target, urls) in routes {
        let mut candidates = urls.iter().filter(|url| {
            attempted
                .get(&(target.clone(), (*url).clone()))
                .is_none_or(|retry| *retry <= now)
        });
        if let Some(url) = candidates.next() {
            remaining += 1 + candidates.count();
            due.push((target, url.clone(), urls));
        }
    }
    due.sort_by_key(|(target, url, _)| attempted.get(&(target.clone(), url.clone())).copied());
    let completed = stream::iter(due.into_iter().take(MAX_RELATED_BATCHES))
        .map(|(target, url, urls)| async move {
            let filter = resolution_filters([&target]).into_iter().next()?.limit(1);
            let key = format!("reference:{cache_epoch}:{}", filter.as_json());
            let gate = session.history_gate(key.clone());
            let _guard = operation
                .wait(async { Ok(gate.lock_owned().await) })
                .await
                .ok()?;
            let resolved = session
                .with_store(operation, |store| {
                    if store.cache_epoch() != cache_epoch {
                        return Err(SocialError::CommitUnconfirmed);
                    }
                    Ok(store.read_view()?.resolve(&target)?.is_some())
                })
                .await
                .ok()?;
            if resolved {
                return Some((target, urls));
            }
            let sample = format!("{key}:{url}");
            if !session.read_sample_cached(&sample, Instant::now()) {
                let result = with_peer(network, &url, operation, |peer| {
                    let url = &url;
                    Box::pin(async move {
                        sync::read_matching(session, &peer, url, &[filter], operation).await
                    })
                })
                .await;
                if matches!(result, Ok(CoverageState::Complete)) {
                    session.remember_read_sample(sample, Instant::now() + CATCH_UP);
                }
            }
            Some((target, vec![url]))
        })
        .buffer_unordered(HISTORY_CONCURRENCY)
        .collect::<Vec<_>>()
        .await;
    let before = remaining;
    for (target, urls) in completed.into_iter().flatten() {
        for url in urls {
            if attempted
                .insert((target.clone(), url), now + CATCH_UP)
                .is_none_or(|retry| retry <= now)
            {
                remaining -= 1;
            }
        }
    }
    remaining > 0 && remaining < before
}

async fn sync_engagement(
    session: &SocialSession,
    network: &Network,
    operation: &Operation,
    routes: Routes,
    cache_epoch: u64,
    attempted: &mut Attempts,
) -> ReadProgress {
    const FILTER_LIMIT: usize = 32;
    const FILTERS_PER_REQUEST: usize = 4;
    const SAMPLE_TTL: Duration = Duration::from_secs(60);

    let now = Instant::now();
    let keys: std::collections::HashSet<_> = routes
        .iter()
        .flat_map(|(url, filters)| {
            filters
                .iter()
                .map(move |filter| (url.clone(), filter.as_json()))
        })
        .collect();
    attempted.retain(|key, _| keys.contains(key));
    let mut batches = Vec::new();
    for (url, filters) in routes {
        let mut filters = filters
            .into_iter()
            .filter_map(|filter| {
                let key = (url.clone(), filter.as_json());
                attempted
                    .get(&key)
                    .is_none_or(|(at, _)| *at <= now)
                    .then_some((key, filter))
            })
            .collect::<Vec<_>>();
        filters.sort_by_key(|(_, filter)| filter.as_json());
        for batch in filters.chunks(FILTERS_PER_REQUEST) {
            let (keys, mut filters): (Vec<_>, Vec<_>) = batch.iter().cloned().unzip();
            for filter in &mut filters {
                filter.limit = Some(filter.limit.unwrap_or(FILTER_LIMIT).min(FILTER_LIMIT));
            }
            let cache_key = serde_json::to_string(&(
                &keys[0].0,
                filters.iter().map(Filter::as_json).collect::<Vec<_>>(),
                session.generation,
                cache_epoch,
            ))
            .expect("serializing an engagement sample cannot fail");
            let url = keys[0].0.clone();
            batches.push((keys, url, filters, cache_key));
        }
    }
    batches.sort_by_key(|(keys, _, _, _)| attempted.get(&keys[0]).map(|(at, _)| *at));
    let reports = stream::iter(batches.into_iter().take(MAX_ENGAGEMENT_BATCHES))
        .map(|(keys, url, filters, cache_key)| async move {
            operation.check().ok()?;
            let gate = session.history_gate(format!("engagement:{cache_key}"));
            let _gate = operation
                .wait(async { Ok(gate.lock_owned().await) })
                .await
                .ok()?;
            if session.read_sample_cached(&cache_key, Instant::now()) {
                return Some((keys, true));
            }
            let query_url = url.clone();
            let result = with_peer(network, &url, operation, move |peer| {
                Box::pin(async move {
                    sync::read_matching(session, &peer, &query_url, &filters, operation).await
                })
            })
            .await;
            let fulfilled = matches!(
                result,
                Ok(CoverageState::Complete | CoverageState::LimitTruncated)
            );
            if fulfilled {
                session.remember_read_sample(cache_key, Instant::now() + SAMPLE_TTL);
            }
            Some((keys, fulfilled))
        })
        .buffer_unordered(HISTORY_CONCURRENCY)
        .collect::<Vec<_>>()
        .await;
    let now = Instant::now();
    for (keys, complete) in reports.into_iter().flatten() {
        let retry = now + if complete { SAMPLE_TTL } else { CATCH_UP };
        attempted.extend(keys.into_iter().map(|key| (key, (retry, complete))));
    }
    ReadProgress {
        complete: attempted.values().all(|(_, complete)| *complete),
        progressing: false,
    }
}

async fn read_history(
    session: &SocialSession,
    network: &Network,
    url: &str,
    scope: &Scope,
    operation: &Operation,
    hydrate_discover: bool,
) -> Result<ReadProgress, SocialError> {
    let gate = session.history_gate(scope.dedup_key(url));
    let _gate = operation
        .wait(async { Ok(gate.lock_owned().await) })
        .await?;
    if scope.page.is_some()
        && session
            .with_store(operation, |store| {
                sync::admit_history_checkpoint(store, url, scope, operation)
            })
            .await?
    {
        return Ok(ReadProgress {
            complete: true,
            progressing: false,
        });
    }
    with_peer(network, url, operation, |peer| {
        Box::pin(async move {
            let mut candidates = BTreeMap::new();
            let (_, reports) =
                sync::history_observed(session, &peer, url, scope, operation, |event| {
                    // A deterministic reservoir of public response IDs spreads the lookup
                    // budget over a page without using local behavioral preferences.
                    if hydrate_discover
                        && (candidates.len() < 24
                            || candidates
                                .last_key_value()
                                .is_some_and(|(id, _)| event.id < *id))
                        && crate::recommend::candidate(event)
                    {
                        candidates.insert(event.id, Target::aliases(event).collect::<Vec<_>>());
                        if candidates.len() > 24 {
                            candidates.pop_last();
                        }
                    }
                })
                .await?;
            if !candidates.is_empty() {
                let hydration = operation.limited_to(Duration::from_secs(4));
                let hydration = &hydration;
                let peer = &peer;
                let filters = crate::presentation::reference_filters(
                    candidates.values().flatten(),
                    &[
                        ('e', &[1, 7, 1111, 6, 16]),
                        ('a', &[7, 1111, 16]),
                        ('q', &[1, 1111]),
                    ],
                );
                stream::iter(filters)
                    .map(|filter| async move {
                        let _ =
                            sync::read_matching(session, peer, url, &[filter.limit(96)], hydration)
                                .await;
                    })
                    .buffer_unordered(2)
                    .collect::<Vec<_>>()
                    .await;
            }
            let until = time::to_nostr(scope.range.until).as_secs();
            Ok(reports
                .last()
                .map_or_else(ReadProgress::default, |last| ReadProgress {
                    complete: last.state == CoverageState::Complete
                        && last.until == until
                        && last.complete_through == Some(until),
                    progressing: match last.state {
                        CoverageState::Complete => last.until < until,
                        CoverageState::LimitTruncated => {
                            last.until < until || last.since < last.until
                        }
                        _ => false,
                    },
                }))
        })
    })
    .await
}

async fn with_peer<'a, T>(
    network: &Network,
    url: &str,
    operation: &Operation,
    action: impl FnOnce(Arc<crate::relay::Peer>) -> BoxFuture<'a, Result<T, SocialError>>,
) -> Result<T, SocialError> {
    let _permit = network.slot(RequestPriority::Normal, operation).await?;
    let setup = operation.limited_to(Duration::from_secs(2));
    let peer = network.peer(url, &setup).await?;
    peer.connect(&setup).await?;
    action(peer).await
}

pub(crate) async fn follow(
    session: Arc<SocialSession>,
    network: Arc<Network>,
    stop: CancellationToken,
    url: String,
    filters: Vec<Filter>,
    purpose: LivePurpose,
) {
    let operation = Operation::background(&stop, None);
    let mut since = time::now();
    let mut delay = Duration::from_secs(1);
    let mut last_gap: Option<Instant> = None;
    while !stop.is_cancelled() {
        let mut connected = false;
        let result = async {
            let _permit = match purpose {
                LivePurpose::Window => Some(network.window_live_slot(&operation).await?),
                LivePurpose::Notifications => {
                    Some(network.notification_live_slot(&operation).await?)
                }
                LivePurpose::Private => None, // Bounded by the account inbox supervisor.
            };
            let setup = operation.limited_to(Duration::from_secs(4));
            let peer = network.peer(&url, &setup).await?;
            peer.connect(&setup).await?;
            connected = true;
            let inbox = matches!(purpose, LivePurpose::Private).then(|| {
                crate::private_events::Inbox::new(session.clone(), peer.clone(), url.clone(), &stop)
            });
            sync::live_filters(
                &session, &peer, &url, &filters, &mut since, &operation, inbox,
            )
            .await
        }
        .await;
        if matches!(result, Err(SocialError::Cancelled | SocialError::Retired)) {
            break;
        }
        if result.is_ok() {
            delay = Duration::from_secs(1);
            continue;
        }
        if connected
            && matches!(purpose, LivePurpose::Window)
            && last_gap.is_none_or(|at| at.elapsed() >= CATCH_UP)
            && !stop.is_cancelled()
        {
            last_gap = Some(Instant::now());
            session.notify_network_change();
        }
        tokio::select! {
            () = stop.cancelled() => break,
            () = tokio::time::sleep(delay) => {}
        }
        delay = (delay * 2).min(CATCH_UP);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use sync::WindowHistoryLane::{Latest, Older};

    #[test]
    fn older_page_keeps_live_catch_up_until_routes_or_cache_change() {
        let history = |since, until| History {
            since: time::from_seconds(since).unwrap(),
            until: time::from_seconds(until).unwrap(),
        };
        let routes = Routes::from([("wss://relay.example".into(), vec![Filter::new()])]);
        let live = history(95, 125);
        let mut state = SyncState {
            feed: routes.clone(),
            request: Some((1, history(50, 100), Latest)),
            history_complete: true,
            live_through: time::from_seconds(100),
            catch_up: Some((live, Attempts::new())),
            ..SyncState::default()
        };
        let older = (2, history(0, 50), Older);
        state.prepare_history(older, &routes, false);
        assert!(!state.history_complete);
        assert_eq!(state.live_through, time::from_seconds(100));
        assert!(
            state
                .catch_up
                .as_ref()
                .is_some_and(|(range, _)| *range == live)
        );
        state.prepare_history(older, &routes, true);
        assert!(state.live_through.is_none() && state.catch_up.is_none());
    }
}
