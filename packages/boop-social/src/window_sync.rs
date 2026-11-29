use std::collections::{BTreeMap, HashMap};
use std::sync::{Arc, Weak};
use std::time::Duration;

use futures::future::{BoxFuture, join_all};
use jiff::{SignedDuration, Timestamp};
use nostr::prelude::{Filter, Kind, PublicKey};
use tokio::time::Instant;
use tokio_util::sync::{CancellationToken, DropGuard};

use crate::feed::FeedNetwork;
use crate::relay::{Network, RequestPriority};
use crate::routing::Routing;
use crate::runtime::Operation;
use crate::sync::{self, History, Scope};
use crate::time;
use crate::window::Plan;
use crate::{CoverageState, SocialError, SocialSession, SocialWindow, WindowSync};

const MAX_HISTORY_ROUTES: usize = 24;
const MAX_LIVE_ROUTES: usize = 2;
const MAX_LIVE_FILTERS: usize = 16;
const MAX_RELATED_BATCHES: usize = 6;
const RELATED_BATCH: usize = 4;
const CATCH_UP: Duration = Duration::from_secs(30);
const COVER_OVERLAP: SignedDuration = SignedDuration::from_mins(3);

type Routes = BTreeMap<String, Vec<Filter>>;
type Attempts = HashMap<(String, String), (Instant, bool)>;

struct HistorySync<'a> {
    session: &'a SocialSession,
    network: &'a Network,
    operation: &'a Operation,
    routes: &'a Routes,
    plan: &'a Plan,
    history: History,
    lane: sync::WindowHistoryLane,
}

struct RoutesForWindow {
    feed: Routes,
    related: Routes,
    live: Routes,
    unrouted: bool,
}

pub(crate) async fn run(
    window: Weak<SocialWindow>,
    session: Arc<SocialSession>,
    network: Arc<Network>,
    stop: CancellationToken,
) {
    let Some(wake) = window.upgrade().map(|window| window.network_wake.clone()) else {
        return;
    };
    let mut state = SyncState::default();
    loop {
        if stop.is_cancelled() {
            break;
        }
        let Some((request, history, plan, lane)) =
            window.upgrade().and_then(|window| window.network_plan())
        else {
            break;
        };
        let operation = Operation::background(&stop, Some(session.options.deadline()));
        if plan.network == FeedNetwork::Local {
            state.live = None;
        } else {
            let result = update(
                &session,
                &network,
                &stop,
                &operation,
                &plan,
                (request, history, lane),
                &mut state,
            )
            .await;
            if let Some(window) = window.upgrade() {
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
            () = wake.notified() => {},
            () = async {
                if plan.network == FeedNetwork::Local { std::future::pending().await }
                else {
                    let interval = if state.more_unattempted { Duration::from_millis(100) } else { CATCH_UP };
                    tokio::time::sleep(interval).await
                }
            } => {}
        }
    }
}

#[derive(Default)]
struct SyncState {
    feed: Routes,
    request: Option<(u64, History, sync::WindowHistoryLane)>,
    cache_epoch: Option<u64>,
    history_complete: bool,
    latest_through: Option<Timestamp>,
    history_attempts: Attempts,
    catch_up: Option<(History, Attempts)>,
    related_attempts: Attempts,
    live: Option<(Routes, DropGuard, Instant)>,
    live_offset: usize,
    more_unattempted: bool,
}

async fn update(
    session: &Arc<SocialSession>,
    network: &Arc<Network>,
    stop: &CancellationToken,
    operation: &Operation,
    plan: &Plan,
    requested: (u64, History, sync::WindowHistoryLane),
    state: &mut SyncState,
) -> Result<(bool, WindowSync), SocialError> {
    let (_, history, lane) = requested;
    let cache_epoch = session
        .with_store(operation, |store| Ok(store.cache_epoch()))
        .await?;
    let routes = route(session, network, operation, plan).await?;
    state.more_unattempted = false;
    if routes.feed.is_empty() && routes.related.is_empty() {
        state.live = None;
        return Ok((false, WindowSync::Offline));
    }
    let rotate_live = state
        .live
        .as_ref()
        .is_some_and(|(_, _, since)| since.elapsed() >= CATCH_UP);
    if rotate_live {
        state.live_offset = state.live_offset.wrapping_add(1);
    }
    let live_routes = live_batch(&routes.live, state.live_offset);
    if state.live.as_ref().is_none_or(|(existing, _, since)| {
        *existing != live_routes && since.elapsed() >= Duration::from_secs(2)
    }) {
        state.live = None;
        let live_stop = stop.child_token();
        for (url, filters) in &live_routes {
            session.tasks.spawn_on(
                follow(
                    session.clone(),
                    network.clone(),
                    live_stop.clone(),
                    url.clone(),
                    filters.clone(),
                ),
                &session.runtime,
            );
        }
        state.live = Some((live_routes, live_stop.drop_guard(), Instant::now()));
    } else if rotate_live && let Some((_, _, since)) = &mut state.live {
        *since = Instant::now();
    }
    if state.cache_epoch.replace(cache_epoch) != Some(cache_epoch) {
        state.request = None;
        state.related_attempts.clear();
    }
    let new_history = state.request != Some(requested) || state.feed != routes.feed;
    if new_history {
        state.history_attempts.clear();
        state.history_complete = false;
        state.catch_up = None;
        state.latest_through = None;
    }
    let historical = !state.history_complete;
    let now = time::now();
    let mut incomplete = routes.unrouted;
    if historical
        || state.catch_up.is_some()
        || state
            .latest_through
            .is_none_or(|time| now - time >= COVER_OVERLAP / 2)
    {
        let (fetch, attempts) = if historical {
            (history, &mut state.history_attempts)
        } else {
            let (fetch, attempts) = state.catch_up.get_or_insert_with(|| {
                let through = state.latest_through.unwrap_or(history.until);
                (
                    History {
                        since: time::shift(through, -COVER_OVERLAP),
                        until: now,
                    },
                    Attempts::new(),
                )
            });
            (*fetch, attempts)
        };
        let work = operation.reserve(Duration::from_millis(300));
        let lane = if !historical {
            sync::WindowHistoryLane::CatchUp
        } else {
            lane
        };
        let range_complete = sync_history(
            HistorySync {
                session,
                network,
                operation: &work,
                routes: &routes.feed,
                plan,
                history: fetch,
                lane,
            },
            attempts,
        )
        .await;
        state.more_unattempted = attempts.len() < routes.feed.values().map(Vec::len).sum();
        if historical {
            state.feed = routes.feed;
            state.request = Some(requested);
            state.history_complete = range_complete;
        }
        if range_complete {
            state.latest_through = Some(fetch.until);
            if !historical {
                state.catch_up = None;
            }
        }
        incomplete |= !range_complete;
    }
    let related_count = routes.related.values().map(Vec::len).sum::<usize>();
    incomplete |= !sync_related(
        session,
        network,
        operation,
        routes.related,
        &mut state.related_attempts,
    )
    .await;
    state.more_unattempted |= state.related_attempts.len() < related_count;
    if session
        .with_store(operation, |store| Ok(store.cache_epoch()))
        .await?
        != cache_epoch
    {
        return Err(SocialError::CommitUnconfirmed);
    }
    let complete = state.history_complete;
    Ok((
        complete,
        if incomplete || !complete {
            WindowSync::Partial
        } else {
            WindowSync::Current
        },
    ))
}

fn live_batch(routes: &Routes, offset: usize) -> Routes {
    let batches = routes
        .iter()
        .flat_map(|(url, filters)| {
            filters
                .chunks(MAX_LIVE_FILTERS)
                .map(move |filters| (url, filters))
        })
        .collect::<Vec<_>>();
    let mut selected = BTreeMap::new();
    if batches.is_empty() {
        return selected;
    }
    for &(url, filters) in batches
        .iter()
        .cycle()
        .skip(offset % batches.len())
        .take(batches.len())
    {
        selected
            .entry(url.clone())
            .or_insert_with(|| filters.to_vec());
        if selected.len() >= MAX_LIVE_ROUTES {
            break;
        }
    }
    selected
}

async fn route(
    session: &SocialSession,
    network: &Network,
    operation: &Operation,
    plan: &Plan,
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
                .filter(|_| plan.route_related)
                .filter_map(|filter| filter.authors.as_ref())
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
                    let routes =
                        window_routes(routing, plan, authors, allow_loopback, false).await?;
                    Ok((!routes.feed.is_empty() || !routes.related.is_empty()).then_some(routes))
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
    window_routes(routing, plan, &authors, allow_loopback, true).await
}

async fn window_routes(
    routing: Routing,
    plan: &Plan,
    authors: &[PublicKey],
    allow_loopback: bool,
    allow_discovery_fallback: bool,
) -> Result<RoutesForWindow, SocialError> {
    let configured = routing.configured();
    let mut fallback: Vec<_> = configured
        .iter()
        .filter(|relay| relay.read)
        .take(4)
        .map(|relay| relay.url.clone())
        .collect();
    if allow_discovery_fallback && fallback.is_empty() {
        fallback.extend(
            configured
                .iter()
                .filter(|relay| relay.discovery)
                .take(2)
                .map(|relay| relay.url.clone()),
        );
    }
    let read = routing
        .read_routes(authors, &fallback, allow_loopback)
        .await?;
    let routed: std::collections::HashSet<_> = read.values().flatten().copied().collect();
    let mut unrouted = !matches!(plan.network, FeedNetwork::Selected(_))
        && authors.iter().any(|author| !routed.contains(author));
    let mut feed = Routes::new();
    if plan.network != FeedNetwork::PublicReferences {
        for filter in &plan.filters {
            match &plan.network {
                FeedNetwork::Selected(url) => add(&mut feed, url, filter.clone()),
                _ => route_filter(&mut feed, filter, &fallback, &read),
            }
        }
    }
    let mut related = Routes::new();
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
    for filter in derived.filter(|_| plan.route_related) {
        let assigned = if let Some(authors) = &filter.authors
            && !matches!(plan.network, FeedNetwork::Selected(_))
        {
            route_filter(&mut related, filter, &fallback, &read);
            authors.iter().all(|author| routed.contains(author))
        } else {
            for url in fallback.iter().take(2) {
                add(&mut related, url, filter.clone());
            }
            !fallback.is_empty()
        };
        let hinted = filter.ids.is_some() && !plan.hints.is_empty();
        if hinted {
            for url in plan.hints.iter().take(2) {
                add(&mut related, url, filter.clone());
            }
        }
        unrouted |= !assigned && !hinted;
    }
    for scope in plan.poll_votes.iter().filter(|_| plan.route_related) {
        let (urls, complete) = scope.routes(allow_loopback);
        unrouted |= !complete;
        for url in urls {
            add(&mut related, &url, scope.filter.clone());
        }
    }
    let mut live = Routes::new();
    let now = time::to_nostr(time::now());
    for (url, filters) in feed.iter().chain(&related) {
        for filter in filters
            .iter()
            .filter(|filter| filter.ids.is_none() && filter.until.is_none_or(|until| until >= now))
        {
            let is_feed = feed
                .get(url)
                .is_some_and(|filters| filters.contains(filter));
            let filter = if is_feed {
                filter.clone().limit(0)
            } else {
                filter.clone().limit(16)
            };
            let items = live.entry(url.clone()).or_default();
            if !items.contains(&filter) {
                items.push(filter);
            }
        }
    }
    Ok(RoutesForWindow {
        feed,
        related,
        live,
        unrouted,
    })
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

async fn sync_history(work: HistorySync<'_>, attempts: &mut Attempts) -> bool {
    let HistorySync {
        session,
        network,
        operation,
        routes,
        plan,
        history,
        lane,
    } = work;
    let selected = matches!(plan.network, FeedNetwork::Selected(_));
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
    let reports = join_all(scopes.into_iter().take(MAX_HISTORY_ROUTES).map(
        |(key, filter)| async move {
            let mut scope = Scope::new(filter, history);
            scope.relay_specific = selected;
            scope = scope.stable_window(lane);
            let url = &key.0;
            let result = read_history(session, network, url, &scope, operation).await;
            (key, result.unwrap_or(false))
        },
    ))
    .await;
    let now = Instant::now();
    attempts.extend(
        reports
            .into_iter()
            .map(|(key, complete)| (key, (now, complete))),
    );
    attempts.values().filter(|(_, complete)| *complete).count() == total
}

async fn sync_related(
    session: &SocialSession,
    network: &Network,
    operation: &Operation,
    routes: Routes,
    attempted: &mut Attempts,
) -> bool {
    let now = Instant::now();
    let expected = routes.values().map(Vec::len).sum::<usize>();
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
    for (url, filters) in &routes {
        let mut available: Vec<_> = filters
            .iter()
            .filter_map(|filter| {
                let key = (url.clone(), filter.as_json());
                attempted
                    .get(&key)
                    .is_none_or(|(at, _)| now.duration_since(*at) >= CATCH_UP)
                    .then_some((key, filter.clone()))
            })
            .collect();
        available.sort_by_key(|(key, _)| attempted.get(key).map(|(at, _)| *at));
        let (votes, generic): (Vec<_>, Vec<_>) = available
            .into_iter()
            .partition(|(_, filter)| is_vote_scope(filter));
        let (exact, broad): (Vec<_>, Vec<_>) = generic
            .into_iter()
            .partition(|(_, filter)| filter.ids.is_some());
        batches.extend(
            exact
                .chunks(RELATED_BATCH)
                .chain(broad.chunks(RELATED_BATCH))
                .map(|batch| (url.clone(), batch.to_vec())),
        );
        batches.extend(votes.into_iter().map(|work| (url.clone(), vec![work])));
    }
    batches.sort_by_key(|(_, batch)| attempted.get(&batch[0].0).map(|(at, _)| *at));
    let reports = join_all(batches.into_iter().take(MAX_RELATED_BATCHES).map(
        |(url, batch)| async move {
            let (keys, filters): (Vec<_>, Vec<_>) = batch.into_iter().unzip();
            let url = url.as_str();
            let complete = if let [filter] = filters.as_slice()
                && is_vote_scope(filter)
            {
                let now = time::now();
                let since = filter
                    .since
                    .and_then(|time| time::from_seconds(time.as_secs()));
                let until = filter
                    .until
                    .and_then(|end| time::from_seconds(end.as_secs()))
                    .map_or(now, |end| end.min(now));
                if let Some(since) = since.filter(|since| *since <= until) {
                    let scope = Scope::new(filter.clone(), History { since, until })
                        .stable_window(sync::WindowHistoryLane::Latest);
                    read_history(session, network, url, &scope, operation)
                        .await
                        .unwrap_or(false)
                } else {
                    false
                }
            } else {
                let result = with_peer(network, url, operation, |peer| {
                    Box::pin(async move {
                        sync::related(session, &peer, url, &filters, operation).await
                    })
                })
                .await;
                matches!(result, Ok(CoverageState::Complete))
            };
            (keys, complete)
        },
    ))
    .await;
    for (keys, complete) in reports {
        attempted.extend(keys.into_iter().map(|key| (key, (now, complete))));
    }
    routes
        .into_iter()
        .flat_map(|(url, filters)| {
            filters
                .into_iter()
                .map(move |filter| (url.clone(), filter.as_json()))
        })
        .filter(|key| attempted.get(key).is_some_and(|(_, complete)| *complete))
        .count()
        == expected
}

fn is_vote_scope(filter: &Filter) -> bool {
    filter
        .kinds
        .as_ref()
        .is_some_and(|kinds| kinds.len() == 1 && kinds.contains(&Kind::PollResponse))
}

async fn read_history(
    session: &SocialSession,
    network: &Network,
    url: &str,
    scope: &Scope,
    operation: &Operation,
) -> Result<bool, SocialError> {
    with_peer(network, url, operation, |peer| {
        Box::pin(async move {
            let (_, reports) = sync::history(session, &peer, url, scope, operation).await?;
            Ok(reports.last().is_some_and(|last| {
                last.state == CoverageState::Complete
                    && last.until == time::to_nostr(scope.range.until).as_secs()
                    && last.complete_through == Some(last.until)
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
) {
    let operation = Operation::background(&stop, None);
    let mut since = time::now();
    let mut delay = Duration::from_secs(1);
    while !stop.is_cancelled() {
        let result = async {
            let _permit = network.live_slot(&operation).await?;
            let setup = operation.limited_to(Duration::from_secs(4));
            let peer = network.peer(&url, &setup).await?;
            peer.connect(&setup).await?;
            let lease = operation.limited_to(Duration::from_secs(10));
            sync::live_filters(&session, &peer, &url, &filters, &mut since, &lease).await
        }
        .await;
        if matches!(result, Err(SocialError::Cancelled | SocialError::Retired)) {
            break;
        }
        if result.is_ok() {
            delay = Duration::from_secs(1);
            continue;
        }
        tokio::select! {
            () = stop.cancelled() => break,
            () = tokio::time::sleep(delay) => {}
        }
        delay = (delay * 2).min(CATCH_UP);
    }
}
