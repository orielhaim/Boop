use std::borrow::Cow;
use std::cmp::Reverse;
use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet, VecDeque};
use std::ops::ControlFlow;
use std::sync::{Arc, LazyLock};
use std::time::Duration;

use futures::{StreamExt, stream};
use nostr::filter::MatchEventOptions;
use nostr::prelude::{Coordinate, Event, EventId, Filter, Kind, Metadata, Nip19, PublicKey};
use regex::Regex;

use crate::content;
use crate::host::parse_account;
use crate::presentation::{
    POST_KINDS, PostView, ProfileSummary, ReadView, Target, post_kind, profile, reference_filters,
    reply_references, resolution_filters,
};
use crate::relay::{self, Network, RequestPriority};
use crate::runtime::Operation;
use crate::storage::{AccountStore, event_from_note, native_filter, public_error};
use crate::{ContentTarget, CoverageState, SocialCancellation, SocialError, SocialSession};
use crate::{routing, sync};

const MAX_RESULTS: u32 = 40;
const MAX_RELAYS: usize = 3;
const MAX_NATIVE_RESULTS: usize = 128;
const RECENT_POST_SCAN: usize = 512;
const RECENT_PROFILE_SCAN: usize = 256;
const REMOTE_BUDGET: Duration = Duration::from_secs(4);
static WORD: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"[\p{L}\p{M}\p{N}_]+").expect("Unicode word pattern"));

#[derive(Clone, Copy, Debug, PartialEq, Eq, uniffi::Enum, serde::Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum SearchScope {
    All,
    Posts,
    Profiles,
}

#[derive(Clone, Debug, uniffi::Enum)]
pub enum SearchQuery {
    Text { text: String, scope: SearchScope },
    Hashtag { hashtag: String },
    Identifier { identifier: String },
    Reference { target: ContentTarget },
}

#[derive(Clone, Debug, uniffi::Record)]
pub struct SearchRequest {
    pub query: SearchQuery,
    pub limit: u32,
    /// Supply configured read relays only after explicit user consent to send this query.
    pub remote_relays: Vec<String>,
}

#[derive(Clone, Debug, PartialEq, Eq, uniffi::Record, serde::Serialize)]
pub struct SearchObservation {
    /// True when this event matched the local search before relay queries started.
    pub matched_locally: bool,
    pub remote_relays: Vec<String>,
}

#[derive(Clone, Debug, PartialEq, Eq, uniffi::Enum, serde::Serialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum SearchHit {
    Post {
        post: Box<PostView>,
        source: SearchObservation,
    },
    Profile {
        profile: Box<ProfileSummary>,
        source: SearchObservation,
    },
}

#[derive(Clone, Debug, Default, PartialEq, Eq, uniffi::Record, serde::Serialize)]
pub struct LocalSearchCoverage {
    pub native_text_limited: bool,
    pub native_profiles_limited: bool,
    pub recent_posts_limited: bool,
    pub recent_profiles_limited: bool,
    pub result_limit_reached: bool,
}

#[derive(Clone, Debug, PartialEq, Eq, uniffi::Record, serde::Serialize)]
pub struct SearchRelayCoverage {
    pub relay_url: String,
    pub state: CoverageState,
    pub committed: u32,
    pub invalid_or_irrelevant: u32,
}

#[derive(Clone, Debug, PartialEq, Eq, uniffi::Record, serde::Serialize)]
pub struct SearchResult {
    pub hits: Vec<SearchHit>,
    pub local_coverage: LocalSearchCoverage,
    pub relay_coverage: Vec<SearchRelayCoverage>,
}

enum Query {
    Text {
        terms: Terms,
        scope: SearchScope,
    },
    Hashtag(String),
    Exact {
        author: Option<PublicKey>,
        target: Option<Target>,
    },
}

struct Terms {
    original: String,
    normalized: Vec<String>,
}

impl Query {
    fn parse(query: SearchQuery) -> Result<Self, SocialError> {
        let invalid = SocialError::InvalidConfiguration;
        match query {
            SearchQuery::Text { text, scope } => {
                let original = query_text(&text, 2048)?;
                if scope != SearchScope::Profiles
                    && original.starts_with(content::HASHTAG_MARKERS)
                    && let Some(hashtag) = content::normalize_hashtag(original)
                {
                    return Ok(Self::Hashtag(hashtag));
                }
                if scope == SearchScope::All
                    && (original.starts_with("nostr:")
                        || original.contains(':')
                        || original.len() >= 60)
                    && let Ok(identifier) = Self::parse(SearchQuery::Identifier {
                        identifier: original.to_owned(),
                    })
                {
                    return Ok(identifier);
                }
                if original.len() > 256 {
                    return Err(invalid);
                }
                let folded = fold(original);
                if content::contains_secret_identifier(&folded) {
                    return Err(invalid);
                }
                let normalized: Vec<_> = WORD
                    .find_iter(&folded)
                    .map(|part| part.as_str().to_owned())
                    .collect();
                if !(1..=8).contains(&normalized.len())
                    || normalized
                        .iter()
                        .any(|word| word.is_empty() || word.len() > 64)
                {
                    return Err(invalid);
                }
                Ok(Self::Text {
                    terms: Terms {
                        original: original.to_owned(),
                        normalized,
                    },
                    scope,
                })
            }
            SearchQuery::Hashtag { hashtag } => Ok(Self::Hashtag(
                content::normalize_hashtag(&hashtag).ok_or(invalid)?,
            )),
            SearchQuery::Identifier { identifier } => {
                let text = query_text(&identifier, 2048)?;
                let (author, target) = match content::reference(text) {
                    Some(Nip19::Pubkey(key)) => (Some(key), None),
                    Some(Nip19::Profile(profile)) => (Some(profile.public_key), None),
                    Some(Nip19::EventId(id)) => (None, Some(Target::Event(id))),
                    Some(Nip19::Event(event)) => (None, Some(Target::Event(event.event_id))),
                    Some(Nip19::Coordinate(address)) => (
                        None,
                        Some(Target::parse(&ContentTarget::Address {
                            coordinate: address.coordinate.to_string(),
                        })?),
                    ),
                    _ => {
                        if let Ok(id) = EventId::from_hex(text) {
                            (PublicKey::from_hex(text).ok(), Some(Target::Event(id)))
                        } else {
                            (
                                None,
                                Some(Target::parse(&ContentTarget::Address {
                                    coordinate: text.to_owned(),
                                })?),
                            )
                        }
                    }
                };
                let author = author.filter(|key| key.xonly().is_ok());
                if author.is_none() && target.is_none() {
                    return Err(invalid);
                }
                Ok(Self::Exact { author, target })
            }
            SearchQuery::Reference { target } => Ok(Self::Exact {
                author: None,
                target: Some(Target::parse(&target)?),
            }),
        }
    }

    fn filters(&self, limit: usize) -> Vec<Filter> {
        match self {
            Self::Text { terms, scope } => {
                let mut filters = Vec::with_capacity(2);
                if *scope != SearchScope::Profiles {
                    filters.push(posts_filter().search(terms.original.clone()).limit(limit));
                }
                if *scope != SearchScope::Posts {
                    filters.push(
                        Filter::new()
                            .kind(Kind::Metadata)
                            .search(terms.original.clone())
                            .limit(limit),
                    );
                }
                filters
            }
            Self::Hashtag(hashtag) => vec![posts_filter().hashtag(hashtag.clone()).limit(limit)],
            Self::Exact { author, target } => {
                let mut filters = Vec::new();
                if let Some(author) = author {
                    filters.push(
                        Filter::new()
                            .kind(Kind::Metadata)
                            .author(*author)
                            .limit(limit),
                    );
                }
                if let Some(target) = target {
                    filters.extend(
                        resolution_filters([target])
                            .into_iter()
                            .map(|filter| filter.limit(limit)),
                    );
                    filters.extend(
                        reference_filters([target], &[('I', &[1111])])
                            .into_iter()
                            .map(|filter| filter.limit(limit)),
                    );
                }
                filters
            }
        }
    }

    fn score(&self, event: &Event) -> Option<u8> {
        match self {
            Self::Text { terms, scope }
                if event.kind == Kind::Metadata && *scope != SearchScope::Posts =>
            {
                let metadata = Metadata::from_json(&event.content).ok()?;
                let name = metadata.name.as_deref().and_then(|text| terms.score(text));
                let display = metadata
                    .display_name
                    .as_deref()
                    .and_then(|text| terms.score(text));
                let nip05 = metadata.nip05.as_deref().and_then(|text| terms.score(text));
                [name, display, nip05].into_iter().flatten().max()
            }
            Self::Text { terms, scope }
                if *scope != SearchScope::Profiles && post_kind(event.kind) =>
            {
                if matches!(event.kind, Kind::Repost | Kind::GenericRepost) {
                    return None;
                }
                let headings = event
                    .tags
                    .iter()
                    .filter_map(|tag| match tag.as_slice() {
                        [name, text, ..] if matches!(name.as_str(), "title" | "summary") => {
                            terms.score(text)
                        }
                        _ => None,
                    })
                    .map(|score| score + 1)
                    .max();
                headings.max(terms.score(&event.content))
            }
            Self::Hashtag(hashtag) if post_kind(event.kind) => event
                .tags
                .iter()
                .any(|tag| {
                    matches!(tag.as_slice(), [name, value, ..] if name == "t"
                    && content::normalize_hashtag(value).is_some_and(|value| value == *hashtag))
                })
                .then_some(1),
            Self::Exact { author, target } => {
                let is_profile = event.kind == Kind::Metadata && Some(event.pubkey) == *author;
                let exact = target.as_ref().is_some_and(|target| {
                    target.matches(event)
                        || matches!(target, Target::External(_))
                            && reply_references(event)
                                .root
                                .is_some_and(|root| root.target == *target)
                });
                (is_profile || exact && (post_kind(event.kind) || event.kind == Kind::Metadata))
                    .then_some(5)
            }
            _ => None,
        }
    }
}

impl Terms {
    fn score(&self, text: &str) -> Option<u8> {
        let normalized = fold(text);
        let mut window = VecDeque::with_capacity(self.normalized.len());
        let mut exact = 0_u16;
        let mut prefix = 0_u16;
        let all = (1_u16 << self.normalized.len()) - 1;
        let mut whole_field = false;
        for (index, word) in WORD.find_iter(&normalized).enumerate() {
            let word = word.as_str();
            if whole_field {
                return Some(3);
            }
            for (index, term) in self.normalized.iter().enumerate() {
                if word == term {
                    exact |= 1 << index;
                }
                if word.starts_with(term) {
                    prefix |= 1 << index;
                }
            }
            if window.len() == self.normalized.len() {
                window.pop_front();
            }
            window.push_back(word);
            if window.len() == self.normalized.len()
                && window
                    .iter()
                    .copied()
                    .eq(self.normalized.iter().map(String::as_str))
            {
                if index + 1 != window.len() {
                    return Some(3);
                }
                whole_field = true;
            }
        }
        if whole_field {
            Some(4)
        } else if exact == all {
            Some(2)
        } else {
            (prefix == all).then_some(1)
        }
    }
}

fn fold(text: &str) -> Cow<'_, str> {
    if text.is_ascii() {
        if text.bytes().any(|byte| byte.is_ascii_uppercase()) {
            return Cow::Owned(text.to_ascii_lowercase());
        }
        return Cow::Borrowed(text);
    }
    Cow::Owned(crate::content::unicode_fold(text).chars().filter(|character| !matches!(character,
        '\u{0591}'..='\u{05bd}' | '\u{05bf}' | '\u{05c1}'..='\u{05c2}' | '\u{05c4}'..='\u{05c5}' | '\u{05c7}'))
        .collect())
}

fn query_text(text: &str, max_bytes: usize) -> Result<&str, SocialError> {
    let text = text.trim();
    if text.is_empty()
        || text.len() > max_bytes
        || text.chars().any(char::is_control)
        || content::contains_secret_identifier(text)
    {
        return Err(SocialError::InvalidConfiguration);
    }
    Ok(text)
}

fn posts_filter() -> Filter {
    Filter::new().kinds(POST_KINDS.iter().copied().map(Kind::from))
}

#[derive(Default)]
struct Candidates {
    events: BTreeMap<EventId, Event>,
    coverage: LocalSearchCoverage,
}

impl Candidates {
    fn extend(&mut self, query: &Query, events: impl IntoIterator<Item = Event>) {
        self.events.extend(events.into_iter().filter_map(|event| {
            query.score(&event)?;
            Some((event.id, event))
        }));
    }
}

fn read_view(
    store: &AccountStore,
    viewer: PublicKey,
    allow_loopback: bool,
) -> Result<ReadView<'_>, SocialError> {
    if !store.moderation.ready() {
        return Err(SocialError::ModerationUnavailable);
    }
    Ok(
        ReadView::new(&store.public()?.db, &store.private, viewer, allow_loopback)?
            .with_state(&store.moderation, &store.lists)
            .with_neighborhood(store.graph.neighborhood()),
    )
}

fn local_candidates(
    read: &ReadView<'_>,
    query: &Query,
    operation: &Operation,
) -> Result<Candidates, SocialError> {
    let mut local = Candidates::default();
    match query {
        Query::Text { terms, scope } => {
            if *scope != SearchScope::Profiles {
                let indexed = Filter::new()
                    .kinds([Kind::TextNote, Kind::LongFormTextNote])
                    .search(terms.normalized.join(" "));
                let (events, limited) = read.read_related(&[indexed], MAX_NATIVE_RESULTS)?;
                local.coverage.native_text_limited = limited || events.len() == MAX_NATIVE_RESULTS;
                local.extend(query, events);
                let (events, limited) = scan(
                    read,
                    &posts_filter(),
                    RECENT_POST_SCAN,
                    operation,
                    |event| query.score(event).is_some(),
                )?;
                local.coverage.recent_posts_limited = limited;
                local.extend(query, events);
            }
            if *scope != SearchScope::Posts {
                let users = read
                    .db
                    .search_profile(
                        &read.transaction,
                        &terms.normalized[0],
                        MAX_NATIVE_RESULTS as u32,
                    )
                    .map_err(public_error)?;
                local.coverage.native_profiles_limited = users.len() > MAX_NATIVE_RESULTS;
                let mut users = users
                    .into_iter()
                    .take(MAX_NATIVE_RESULTS)
                    .filter_map(|key| PublicKey::from_slice(key).ok())
                    .collect::<BTreeSet<_>>();
                let (events, limited) = scan(
                    read,
                    &Filter::new().kind(Kind::Metadata),
                    RECENT_PROFILE_SCAN,
                    operation,
                    |event| query.score(event).is_some(),
                )?;
                local.coverage.recent_profiles_limited = limited;
                users.extend(events.into_iter().map(|event| event.pubkey));
                let coordinates: Vec<_> = users
                    .into_iter()
                    .map(|key| Coordinate::new(Kind::Metadata, key))
                    .collect();
                local.extend(query, read.latest_many(&coordinates)?.into_values());
            }
        }
        Query::Hashtag(_) => {
            let filters = query.filters(RECENT_POST_SCAN + 1);
            let (events, limited) = read.read_related(&filters, RECENT_POST_SCAN)?;
            local.coverage.recent_posts_limited = limited;
            local.extend(query, events);
            let (events, limited) = scan(
                read,
                &posts_filter(),
                RECENT_POST_SCAN,
                operation,
                |event| query.score(event).is_some(),
            )?;
            local.coverage.recent_posts_limited |= limited;
            local.extend(query, events);
        }
        Query::Exact { author, target } => {
            if let Some(author) = author {
                local.extend(
                    query,
                    read.latest(&Coordinate::new(Kind::Metadata, *author))?,
                );
            }
            if let Some(target) = target {
                if matches!(target, Target::External(_)) {
                    let (events, limited) =
                        read.read_related(&query.filters(RECENT_POST_SCAN + 1), RECENT_POST_SCAN)?;
                    local.coverage.recent_posts_limited = limited;
                    local.extend(query, events);
                } else {
                    local.extend(query, read.resolve(target)?);
                }
            }
        }
    }
    operation.check()?;
    Ok(local)
}

fn scan(
    read: &ReadView<'_>,
    filter: &Filter,
    limit: usize,
    operation: &Operation,
    matching: impl Fn(&Event) -> bool,
) -> Result<(Vec<Event>, bool), SocialError> {
    let filter = native_filter(filter)?;
    read.db
        .try_fold(
            &read.transaction,
            &[filter],
            Ok((Vec::new(), 0, false)),
            |accumulated, note| {
                let (mut found, scanned, _) = accumulated.expect("scan stops on error");
                if scanned == limit {
                    return ControlFlow::Break(Ok((found, scanned, true)));
                }
                if scanned.is_multiple_of(32)
                    && let Err(error) = operation.check()
                {
                    return ControlFlow::Break(Err(error));
                }
                match event_from_note(&note) {
                    Ok(event) if matching(&event) => found.push(event),
                    Ok(_) | Err(SocialError::InvalidEvent) => {}
                    Err(error) => return ControlFlow::Break(Err(error)),
                }
                ControlFlow::Continue(Ok((found, scanned + 1, false)))
            },
        )
        .map_err(public_error)?
        .map(|(found, _, limited)| (found, limited))
}

#[uniffi::export]
impl SocialSession {
    pub async fn search(
        self: Arc<Self>,
        request: SearchRequest,
        cancellation: Arc<SocialCancellation>,
    ) -> Result<SearchResult, SocialError> {
        if cancellation.is_cancelled() {
            return Err(SocialError::Cancelled);
        }
        if !(1..=MAX_RESULTS).contains(&request.limit) || request.remote_relays.len() > MAX_RELAYS {
            return Err(SocialError::InvalidConfiguration);
        }
        let query = Query::parse(request.query)?;
        let viewer = parse_account(&self.account)?;
        self.view_access()?;
        let mut relay_urls = BTreeSet::new();
        for url in request.remote_relays {
            if content::contains_secret_identifier(&url) {
                return Err(SocialError::InvalidConfiguration);
            }
            relay_urls.insert(relay::canonical_url(
                &url,
                self.options.allow_loopback_relay,
            )?);
        }

        let active = SocialCancellation::new();
        if let Some(previous) = self.active_search.lock().unwrap().replace(active.clone()) {
            previous.cancel();
        }
        let query_action = self.clone().run(
            active.clone(),
            move |session, operation, network| async move {
                execute(
                    session,
                    viewer,
                    query,
                    request.limit as usize,
                    relay_urls,
                    operation,
                    network,
                )
                .await
            },
        );
        let result = tokio::select! {
            biased;
            () = cancellation.cancelled() => {
                active.cancel();
                Err(SocialError::Cancelled)
            }
            result = query_action => result,
        };
        let mut slot = self.active_search.lock().unwrap();
        if slot
            .as_ref()
            .is_some_and(|current| Arc::ptr_eq(current, &active))
        {
            slot.take();
        }
        result
    }
}

async fn execute(
    session: Arc<SocialSession>,
    viewer: PublicKey,
    query: Query,
    limit: usize,
    relay_urls: BTreeSet<String>,
    operation: Operation,
    network: Arc<Network>,
) -> Result<SearchResult, SocialError> {
    session.ensure_blocks(&operation).await?;
    let loopback = session.options.allow_loopback_relay;
    if relay_urls.is_empty() {
        return session
            .with_store(&operation, |store| {
                store.refresh_graph(&operation)?;
                let read = read_view(store, viewer, loopback)?;
                let local = local_candidates(&read, &query, &operation)?;
                let matched_locally = local.events.keys().copied().collect();
                project(
                    &read,
                    &query,
                    local,
                    Source {
                        matched_locally,
                        remote: HashMap::new(),
                    },
                    viewer,
                    limit,
                    Vec::new(),
                )
            })
            .await;
    }
    let (epoch, mut local) = session
        .with_store(&operation, |store| {
            let configured = routing::relays(&store.private)?;
            if relay_urls.iter().any(|url| {
                !configured
                    .iter()
                    .any(|relay| relay.read && relay.url == *url)
            }) {
                return Err(SocialError::Unauthorized);
            }
            let read = read_view(store, viewer, loopback)?;
            Ok((
                store.cache_epoch(),
                local_candidates(&read, &query, &operation)?,
            ))
        })
        .await?;
    let matched_locally: BTreeSet<_> = local.events.keys().copied().collect();
    let remote_deadline = operation
        .reserve(session.options.deadline() / 4)
        .limited_to(REMOTE_BUDGET);
    let filters = Arc::new(query.filters((2 * limit).clamp(12, 64)));
    let mut pending = stream::iter(
        relay_urls
            .into_iter()
            .map(|url| {
                fetch(
                    network.clone(),
                    remote_deadline.clone(),
                    url,
                    filters.clone(),
                )
            })
            .collect::<Vec<_>>(),
    )
    .buffer_unordered(MAX_RELAYS);
    let mut remote = HashMap::<EventId, BTreeSet<String>>::new();
    let mut coverage = Vec::new();
    let remote_result = async {
        while let Some((url, response)) = pending.next().await {
            operation.check_cancelled()?;
            let mut report = SearchRelayCoverage {
                relay_url: url.clone(),
                state: CoverageState::Unavailable,
                committed: 0,
                invalid_or_irrelevant: 0,
            };
            if matches!(
                &response,
                Err(SocialError::Deadline | SocialError::Cancelled)
            ) {
                report.state = CoverageState::Interrupted;
            }
            if let Ok(response) = response {
                report.state = response.state;
                report.invalid_or_irrelevant = response.invalid;
                for event in response.events {
                    if query.score(&event).is_none() {
                        report.invalid_or_irrelevant += 1;
                        if report.state == CoverageState::Complete {
                            report.state = CoverageState::Partial;
                        }
                        continue;
                    }
                    match session
                        .commit_from(event.clone(), Some(&url), &remote_deadline)
                        .await
                    {
                        Ok(_) => {
                            remote.entry(event.id).or_default().insert(url.clone());
                            local.events.insert(event.id, event);
                            report.committed += 1;
                        }
                        Err(_) => {
                            operation.check_cancelled()?;
                            report.state = CoverageState::Uncommitted;
                            break;
                        }
                    }
                }
            }
            coverage.push(report);
        }
        coverage.sort_unstable_by(|a, b| a.relay_url.cmp(&b.relay_url));
        Ok::<(), SocialError>(())
    }
    .await;
    remote_result?;
    session.ensure_blocks(&operation).await?;
    session
        .with_store(&operation, |store| {
            store.refresh_graph(&operation)?;
            let read = read_view(store, viewer, loopback)?;
            if store.cache_epoch() != epoch {
                local = local_candidates(&read, &query, &operation)?;
                for id in remote.keys() {
                    if let Some(event) = read.event(*id)? {
                        local.events.insert(*id, event);
                    }
                }
                for report in &mut coverage {
                    report.state = CoverageState::Interrupted;
                }
            }
            project(
                &read,
                &query,
                local,
                Source {
                    matched_locally,
                    remote,
                },
                viewer,
                limit,
                coverage,
            )
        })
        .await
}

async fn fetch(
    network: Arc<Network>,
    operation: Operation,
    url: String,
    filters: Arc<Vec<Filter>>,
) -> (String, Result<sync::Response, SocialError>) {
    let result = async {
        let _slot = network
            .slot(RequestPriority::Interactive, &operation)
            .await?;
        let peer = network.peer(&url, &operation).await?;
        peer.connect(&operation).await?;
        let max = filters.iter().filter_map(|filter| filter.limit).sum();
        Ok::<_, SocialError>(
            sync::req_matching(
                &peer,
                &filters,
                max,
                &operation,
                MatchEventOptions::default().nip50(false),
            )
            .await,
        )
    }
    .await;
    (url, result)
}

struct Source {
    matched_locally: BTreeSet<EventId>,
    remote: HashMap<EventId, BTreeSet<String>>,
}

impl Source {
    fn observation(&self, id: EventId) -> SearchObservation {
        SearchObservation {
            matched_locally: self.matched_locally.contains(&id),
            remote_relays: self
                .remote
                .get(&id)
                .into_iter()
                .flatten()
                .cloned()
                .collect(),
        }
    }
}

fn project(
    read: &ReadView<'_>,
    query: &Query,
    mut candidates: Candidates,
    source: Source,
    viewer: PublicKey,
    limit: usize,
    coverage: Vec<SearchRelayCoverage>,
) -> Result<SearchResult, SocialError> {
    let coordinates: Vec<_> = candidates
        .events
        .values()
        .filter_map(Event::coordinate)
        .collect::<BTreeSet<_>>()
        .into_iter()
        .collect();
    let current = read.latest_many(&coordinates)?;
    let checked: Vec<_> = candidates.events.values().collect();
    let withdrawn = read.withdrawals(&checked)?;
    let follows: HashSet<_> = match read.latest(&Coordinate::new(Kind::ContactList, viewer))? {
        Some(event) if !event.is_expired() && read.withdrawals(&[&event])?.is_empty() => {
            event.tags.public_keys().collect()
        }
        _ => HashSet::new(),
    };
    let mut sorted: Vec<_> = candidates
        .events
        .into_values()
        .filter_map(|event| {
            if !read.permits_post(&event)
                || event.is_expired()
                || withdrawn.contains(&event.id)
                || event
                    .coordinate()
                    .as_ref()
                    .and_then(|key| current.get(key))
                    .is_some_and(|head| head.id != event.id)
            {
                return None;
            }
            let score = query.score(&event)?;
            Some((
                (
                    Reverse(score),
                    Reverse(event.pubkey == viewer || follows.contains(&event.pubkey)),
                    read.social_distance(event.pubkey).unwrap_or(u8::MAX),
                    Reverse(event.created_at),
                    event.id,
                ),
                event,
            ))
        })
        .collect();
    sorted.sort_unstable_by_key(|(rank, _)| *rank);
    candidates.coverage.result_limit_reached = sorted.len() > limit;
    sorted.truncate(limit);
    let posts: Vec<_> = sorted
        .iter()
        .map(|(_, event)| event)
        .filter(|event| post_kind(event.kind))
        .cloned()
        .collect();
    let mut posts: HashMap<_, _> = read
        .posts(&posts)?
        .posts
        .into_iter()
        .map(|post| (post.id.clone(), post))
        .collect();
    let hits = sorted
        .into_iter()
        .filter_map(|(_, event)| {
            let source = source.observation(event.id);
            if event.kind == Kind::Metadata {
                Some(SearchHit::Profile {
                    profile: Box::new(profile(event.pubkey, Some(&event))),
                    source,
                })
            } else {
                let post = posts.remove(&event.id.to_hex())?;
                post.visibility.visible().then_some(SearchHit::Post {
                    post: Box::new(post),
                    source,
                })
            }
        })
        .collect();
    Ok(SearchResult {
        hits,
        local_coverage: candidates.coverage,
        relay_coverage: coverage,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use nostr::prelude::{EventBuilder, FinalizeEvent, Keys, Tag};

    #[test]
    fn both_hashtag_query_forms_share_unicode_normalization() {
        for query in [
            SearchQuery::Text {
                text: "＃ＳＴＲＡＳＳＥ".into(),
                scope: SearchScope::Posts,
            },
            SearchQuery::Hashtag {
                hashtag: "Straße".into(),
            },
        ] {
            let parsed = Query::parse(query).unwrap();
            assert!(matches!(&parsed, Query::Hashtag(hashtag) if hashtag == "strasse"));
            let event = EventBuilder::new(Kind::TextNote, "")
                .tag(Tag::parse(["t", "Straße"]).unwrap())
                .finalize(&Keys::generate())
                .unwrap();
            assert_eq!(parsed.score(&event), Some(1));
        }
        assert!(
            Query::parse(SearchQuery::Hashtag {
                hashtag: "##topic".into(),
            })
            .is_err()
        );
        for (text, scope) in [
            ("topic", SearchScope::Posts),
            ("＃topic", SearchScope::Profiles),
        ] {
            assert!(matches!(
                Query::parse(SearchQuery::Text {
                    text: text.into(),
                    scope
                }),
                Ok(Query::Text { .. })
            ));
        }
    }
}
