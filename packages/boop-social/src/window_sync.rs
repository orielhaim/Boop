use std::collections::{BTreeMap, HashMap};
use std::sync::{Arc, Weak};
use std::time::Duration;

use futures::{StreamExt, future::BoxFuture, stream};
use jiff::{SignedDuration, Timestamp};
use nostr::prelude::{Filter, PublicKey};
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
const HISTORY_CONCURRENCY: usize = 2;
const MAX_LIVE_ROUTES: usize = 2;
const MAX_LIVE_FILTERS: usize = 16;
const MAX_RELATED_BATCHES: usize = 6;
const EXACT_BATCH: usize = 4;
const CATCH_UP: Duration = Duration::from_secs(30);
const COVER_OVERLAP: SignedDuration = SignedDuration::from_mins(3);

type Routes = BTreeMap<String, Vec<Filter>>;
type Attempts = HashMap<(String, String), (Instant, bool)>;

struct HistorySync<'a> {
    session: &'a SocialSession,
    network: &'a Network,
    operation: &'a Operation,
    routes: &'a Routes,
    selected: bool,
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
    live_through: Option<Timestamp>,
    history_attempts: Attempts,
    catch_up: Option<(History, Attempts)>,
    related_attempts: Attempts,
    live: Option<(Routes, DropGuard, Instant)>,
    live_offset: usize,
    more_unattempted: bool,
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
    let replaced = state.cache_epoch.replace(cache_epoch) != Some(cache_epoch);
    let rotate_live = state
        .live
        .as_ref()
        .is_some_and(|(_, _, since)| since.elapsed() >= CATCH_UP);
    if rotate_live {
        state.live_offset = state.live_offset.wrapping_add(1);
    }
    let live_routes = live_batch(&routes.live, state.live_offset);
    if replaced
        || state.live.as_ref().is_none_or(|(existing, _, since)| {
            *existing != live_routes && since.elapsed() >= Duration::from_secs(2)
        })
    {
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
    state.prepare_history(requested, &routes.feed, replaced);

    let now = time::now();
    let selected = matches!(plan.network, FeedNetwork::Selected(_));
    let historical = !state.history_complete;
    // An older page can extend the cache, but only work covering the live range
    // can initialize or advance the live frontier.
    let latest_pending = historical && lane == sync::WindowHistoryLane::Latest;
    if (!latest_pending || state.live_through.is_some() || now - history.until >= COVER_OVERLAP)
        && (state.catch_up.is_some()
            || state
                .live_through
                .is_none_or(|through| now - through >= COVER_OVERLAP / 2))
    {
        state.catch_up.get_or_insert_with(|| {
            let since = state
                .live_through
                .or(latest_pending.then_some(history.until))
                .map_or_else(
                    || time::shift(now, -crate::window::INITIAL_HISTORY),
                    |through| time::shift(through, -COVER_OVERLAP),
                );
            (History { since, until: now }, Attempts::new())
        });
    }

    let history_work = operation.reserve(Duration::from_millis(300));
    let work = |range, lane| HistorySync {
        session,
        network,
        operation: &history_work,
        routes: &routes.feed,
        selected,
        history: range,
        lane,
    };
    let (page, catch_up, related) = tokio::join!(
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
    );
    state.feed = routes.feed;
    state.request = Some(requested);
    let mut incomplete = routes.unrouted || !related.complete;
    state.more_unattempted |= related.progressing;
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
        .map(|(key, filter)| async move {
            operation.check().ok()?;
            let started = Instant::now();
            let mut scope = Scope::new(filter, history).stable_window(lane);
            scope.relay_specific = selected;
            let result = read_history(session, network, &key.0, &scope, operation)
                .await
                .unwrap_or_default();
            Some((key, started, result))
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
        let (mut exact, broad): (Vec<_>, Vec<_>) = filters
            .into_iter()
            .filter_map(|filter| {
                let key = (url.clone(), filter.as_json());
                attempted
                    .get(&key)
                    .is_none_or(|(at, _)| *at <= now)
                    .then_some((key, filter))
            })
            .partition(|(_, filter)| filter.ids.is_some());
        exact.sort_by_key(|(key, _)| attempted.get(key).map(|(at, _)| *at));
        batches.extend(exact.chunks(EXACT_BATCH).map(<[_]>::to_vec));
        batches.extend(broad.into_iter().map(|work| vec![work]));
    }
    batches.sort_by_key(|batch| attempted.get(&batch[0].0).map(|(at, _)| *at));
    let reports = stream::iter(batches.into_iter().take(MAX_RELATED_BATCHES))
        .map(|batch| async move {
            operation.check().ok()?;
            let (keys, filters): (Vec<_>, Vec<_>) = batch.into_iter().unzip();
            let url = keys[0].0.as_str();
            let result = if filters[0].ids.is_some() {
                let state = with_peer(network, url, operation, |peer| {
                    let filters = &filters;
                    Box::pin(async move {
                        sync::exact_references(session, &peer, url, filters, operation).await
                    })
                })
                .await;
                ReadProgress {
                    complete: matches!(state, Ok(CoverageState::Complete)),
                    progressing: false,
                }
            } else if let Some(mut scope) =
                Scope::related(filters.into_iter().next().unwrap(), until)
            {
                scope.relay_specific = selected;
                read_history(session, network, url, &scope, operation)
                    .await
                    .unwrap_or_default()
            } else {
                ReadProgress::default()
            };
            Some((keys, result))
        })
        .buffer_unordered(HISTORY_CONCURRENCY)
        .collect::<Vec<_>>()
        .await;
    let mut progressing = false;
    let now = Instant::now();
    for (keys, result) in reports.into_iter().flatten() {
        progressing |= result.progressing;
        let retry = if result.progressing {
            now
        } else {
            now + CATCH_UP
        };
        attempted.extend(keys.into_iter().map(|key| (key, (retry, result.complete))));
    }
    ReadProgress {
        complete: attempted.len() == keys.len()
            && attempted.values().all(|(_, complete)| *complete),
        progressing: progressing || attempted.len() < keys.len(),
    }
}

async fn read_history(
    session: &SocialSession,
    network: &Network,
    url: &str,
    scope: &Scope,
    operation: &Operation,
) -> Result<ReadProgress, SocialError> {
    with_peer(network, url, operation, |peer| {
        Box::pin(async move {
            let (_, reports) = sync::history(session, &peer, url, scope, operation).await?;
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
