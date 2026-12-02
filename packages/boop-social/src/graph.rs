use std::cmp::Reverse;
use std::collections::{BTreeMap, BTreeSet};
use std::sync::Arc;
use std::sync::atomic::Ordering;

use nostr::prelude::{Coordinate, Event, Filter, Kind, PublicKey};
use nostr_social_graph::{NostrEvent, SocialGraph};

use crate::host::parse_account;
use crate::presentation::ReadView;
use crate::runtime::Operation;
use crate::storage::{AccountStore, native_filter};
use crate::{SocialCancellation, SocialError, SocialSession, time};

// Network discovery rotates through at most 48 direct follows per ten-minute window.
const MAX_FRONTIER: usize = 48;
const MAX_OBSERVED_FRONTIER: usize = 8192;
// Bound each observed account's expansion and the total graph copied from the public cache.
const MAX_EXPANSION_EDGES: usize = 1024;
const MAX_AGGREGATE_EDGES: usize = 65_536;
const FRONTIER_WINDOW_SECONDS: i64 = 600;
const MAX_DISCOVER: usize = 96;
const MAX_REVERSE_EVENTS: usize = 256;
const GRAPH_BATCH: usize = 12;

#[derive(Clone, Debug, PartialEq, Eq, uniffi::Record, serde::Serialize)]
pub struct GraphRelationship {
    pub public_key: String,
    pub follows: Option<bool>,
    pub followed_by: Option<bool>,
    pub publicly_muted: Option<bool>,
    pub distance: Option<u8>,
    pub mutual_connections: u32,
    pub following_count: u32,
    pub followers_count: u32,
    /// True when the graph expansion budget clipped locally observed relationships.
    pub frontier_truncated: bool,
    /// False when local contact lists are missing or expansion was clipped.
    pub distance_coverage_complete: bool,
}

#[derive(Clone, Debug, PartialEq, Eq, uniffi::Record)]
pub struct DiscoveryCandidate {
    pub public_key: String,
    pub distance: u8,
    pub followed_by_connections: u32,
}

#[derive(serde::Serialize)]
pub(crate) struct BrowsingCandidate {
    profile: crate::ProfileSummary,
    distance: Option<u8>,
    followed_by_connections: u32,
}

#[derive(serde::Serialize)]
pub(crate) struct BrowsingCandidates {
    candidates: Vec<BrowsingCandidate>,
    topics: Vec<crate::recommend::Topic>,
    communities: Vec<crate::recommend::Community>,
    frontier_truncated: bool,
    coverage_complete: bool,
}

#[derive(Clone, Debug, PartialEq, Eq, uniffi::Record)]
pub struct DiscoveryCandidates {
    pub candidates: Vec<DiscoveryCandidate>,
    /// True when the graph expansion budget clipped locally observed relationships.
    pub frontier_truncated: bool,
    /// True only when each bounded direct-follow list head is locally observed in full.
    pub coverage_complete: bool,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, uniffi::Enum)]
pub enum GraphDirection {
    Following,
    Followers,
    Mutuals,
    Shared,
}

#[derive(Clone, Debug, PartialEq, Eq, uniffi::Record, serde::Serialize)]
pub struct GraphConnections {
    pub public_keys: Vec<String>,
    pub observed_total: u32,
    pub limited: bool,
    pub next_cursor: Option<String>,
}

pub(crate) struct Discover {
    cache_key: Option<DiscoverCacheKey>,
    candidates: Vec<DiscoveryCandidate>,
    pub(crate) authors: Vec<PublicKey>,
    pub(crate) distances: BTreeMap<PublicKey, u8>,
    pub(crate) relationship_strength: BTreeMap<PublicKey, f64>,
    pub(crate) inputs: Vec<Filter>,
    pub(crate) next_expiration: Option<jiff::Timestamp>,
    frontier_truncated: bool,
    coverage_complete: bool,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
struct DiscoverCacheKey {
    graph_revision: (u64, u64),
    moderation_revision: u64,
    rotation: i64,
    graph_expiration: Option<jiff::Timestamp>,
}

impl Discover {
    pub(crate) fn next_expiration(&self) -> Option<jiff::Timestamp> {
        self.next_expiration
    }
}

pub(crate) struct GraphCache {
    graph: SocialGraph,
    revision: Option<(u64, u64)>,
    graph_expiration: Option<jiff::Timestamp>,
    discover: Discover,
}

struct ConnectionSets {
    following: BTreeSet<String>,
    followers: BTreeSet<String>,
    shared: BTreeSet<String>,
    mutuals: BTreeSet<String>,
    following_limited: bool,
    followers_limited: bool,
}

struct ConnectionQuery<'a> {
    target: PublicKey,
    direction: GraphDirection,
    limit: usize,
    after: Option<&'a str>,
    excluded_authors: Option<&'a BTreeSet<String>>,
}

fn active_lists(
    read: &ReadView<'_>,
    coordinates: &[Coordinate],
    now: nostr::prelude::Timestamp,
) -> Result<BTreeMap<Coordinate, Event>, SocialError> {
    let mut events = read.latest_many(coordinates)?;
    events.retain(|_, event| !event.is_expired_at(now));
    let withdrawn = read.withdrawals(&events.values().collect::<Vec<_>>())?;
    events.retain(|_, event| !withdrawn.contains(&event.id));
    Ok(events)
}

fn public_keys(event: &Event) -> BTreeSet<PublicKey> {
    event
        .tags
        .public_keys()
        .filter(|key| *key != event.pubkey && key.xonly().is_ok())
        .collect()
}

fn add_list(graph: &mut SocialGraph, event: &Event, keys: impl IntoIterator<Item = PublicKey>) {
    // NostrDB owns signed bytes and NIP-01 heads. The graph only needs verified public edges.
    graph.handle_event(
        &NostrEvent {
            created_at: event.created_at.as_secs(),
            content: String::new(),
            tags: keys
                .into_iter()
                .map(|key| vec!["p".to_owned(), key.to_hex()])
                .collect(),
            kind: u32::from(event.kind.as_u16()),
            pubkey: event.pubkey.to_hex(),
            id: event.id.to_hex(),
            sig: String::new(),
        },
        true,
        f64::INFINITY,
    );
}

fn add_bounded_list(graph: &mut SocialGraph, event: &Event, limit: usize) -> (usize, bool) {
    let keys = public_keys(event);
    add_list(graph, event, keys.iter().take(limit).copied());
    (keys.len().min(limit), keys.len() > limit)
}

fn candidate_order(
    mut candidates: Vec<DiscoveryCandidate>,
    mut allowed: impl FnMut(&str) -> bool,
) -> Vec<DiscoveryCandidate> {
    candidates.retain(|candidate| allowed(&candidate.public_key));
    candidates.sort_unstable_by(|left, right| {
        Reverse(left.followed_by_connections)
            .cmp(&Reverse(right.followed_by_connections))
            .then_with(|| left.public_key.cmp(&right.public_key))
    });
    candidates.truncate(MAX_DISCOVER);
    candidates
}

impl GraphCache {
    fn direct_followees(&self) -> Vec<PublicKey> {
        let mut following: Vec<_> = self
            .graph
            .get_followed_by_user(self.graph.get_root())
            .iter()
            .filter_map(|key| PublicKey::from_hex(key).ok())
            .collect();
        following.sort_unstable();
        following
    }

    pub(crate) fn next_expiration(&self) -> Option<jiff::Timestamp> {
        self.graph_expiration
    }

    pub(crate) fn distances(&self) -> Option<&BTreeMap<PublicKey, u8>> {
        self.revision.map(|_| &self.discover.distances)
    }

    pub(crate) fn new(account: &str) -> Self {
        Self {
            graph: SocialGraph::new(account),
            revision: None,
            graph_expiration: None,
            discover: Discover {
                cache_key: None,
                candidates: Vec::new(),
                authors: Vec::new(),
                distances: BTreeMap::new(),
                relationship_strength: BTreeMap::new(),
                inputs: Vec::new(),
                next_expiration: None,
                frontier_truncated: false,
                coverage_complete: false,
            },
        }
    }

    pub(crate) fn refresh(
        &mut self,
        read: &ReadView<'_>,
        revision: (u64, u64),
        viewer: PublicKey,
        operation: &Operation,
    ) -> Result<(), SocialError> {
        let wall_clock = time::now();
        if self.revision == Some(revision)
            && self
                .graph_expiration
                .is_none_or(|expires| wall_clock < expires)
        {
            return Ok(());
        }
        operation.check()?;
        let now = time::to_nostr(wall_clock);
        let follow = Coordinate::new(Kind::ContactList, viewer);
        let mute = Coordinate::new(Kind::MuteList, viewer);
        let root_lists = active_lists(read, &[follow.clone(), mute.clone()], now)?;
        self.graph = SocialGraph::new(&viewer.to_hex());
        let mut remaining = MAX_AGGREGATE_EDGES;
        let mut truncated = false;
        let mut coverage_complete = root_lists.contains_key(&follow);
        let mut graph_expiration = root_lists
            .values()
            .filter_map(|event| time::expiration_cutoff(event.tags.expiration(), now))
            .min();

        // Mute-list entries are policy, not social edges. Keep them in the
        // moderation snapshot, but never let them affect follow distance or
        // the direct-follow frontier used by Discover.
        if let Some(event) = root_lists.get(&follow) {
            let (count, clipped) = add_bounded_list(&mut self.graph, event, MAX_OBSERVED_FRONTIER);
            remaining -= count;
            truncated = clipped;
        }

        let following = self.direct_followees();
        let mut observed_authors = 0;
        for batch in following.chunks(GRAPH_BATCH) {
            if remaining == 0 {
                truncated = true;
                break;
            }
            operation.check()?;
            let coordinates: Vec<_> = batch
                .iter()
                .map(|key| Coordinate::new(Kind::ContactList, *key))
                .collect();
            let lists = active_lists(read, &coordinates, now)?;
            for event in lists.values() {
                if remaining == 0 {
                    truncated = true;
                    break;
                }
                observed_authors += 1;
                graph_expiration = graph_expiration
                    .into_iter()
                    .chain(time::expiration_cutoff(event.tags.expiration(), now))
                    .min();
                let limit = remaining.min(MAX_EXPANSION_EDGES);
                let (count, clipped) = add_bounded_list(&mut self.graph, event, limit);
                remaining = remaining.saturating_sub(count);
                truncated |= clipped;
            }
        }
        coverage_complete &= observed_authors == following.len();
        coverage_complete &= !truncated;
        self.discover.coverage_complete = coverage_complete;
        self.discover.frontier_truncated = truncated;
        self.discover.distances = (0..=2)
            .flat_map(|distance| {
                self.graph
                    .get_users_by_follow_distance(u32::from(distance))
                    .into_iter()
                    .filter_map(move |key| {
                        PublicKey::from_hex(&key).ok().map(|key| (key, distance))
                    })
            })
            .collect();
        self.graph_expiration = graph_expiration;
        self.discover.next_expiration = graph_expiration;
        self.revision = Some(revision);
        Ok(())
    }

    fn rank_discover(&self, moderation: &crate::moderation::Moderation) -> Vec<DiscoveryCandidate> {
        let candidates: Vec<_> = self
            .graph
            .get_users_by_follow_distance(2)
            .into_iter()
            .map(|public_key| DiscoveryCandidate {
                followed_by_connections: self.graph.get_followers_by_user(&public_key).len() as u32,
                public_key,
                distance: 2,
            })
            .collect();
        candidate_order(candidates, |key| {
            PublicKey::from_hex(key)
                .ok()
                .is_some_and(|author| moderation.discovery_allowed(author))
        })
    }

    pub(crate) fn discover(
        &mut self,
        read: &ReadView<'_>,
        revision: (u64, u64),
        viewer: PublicKey,
        moderation_revision: u64,
        moderation: &crate::moderation::Moderation,
        operation: &Operation,
    ) -> Result<&Discover, SocialError> {
        self.refresh(read, revision, viewer, operation)?;
        if !moderation.ready() {
            return Err(SocialError::ModerationUnavailable);
        }
        let wall_clock = time::now();
        let rotation = wall_clock.as_second() / FRONTIER_WINDOW_SECONDS;
        let key = DiscoverCacheKey {
            graph_revision: revision,
            moderation_revision,
            rotation,
            graph_expiration: self.graph_expiration,
        };
        if self.discover.cache_key == Some(key) {
            return Ok(&self.discover);
        }
        let following = self.direct_followees();
        let slices = following.len().div_ceil(MAX_FRONTIER);
        let offset = (rotation as usize % slices.max(1)) * MAX_FRONTIER;
        let frontier = &following[offset..(offset + MAX_FRONTIER).min(following.len())];
        self.discover.inputs = vec![
            Filter::new().kind(Kind::ContactList).author(viewer),
            Filter::new().kind(Kind::MuteList).author(viewer),
        ];
        self.discover
            .inputs
            .extend(frontier.chunks(GRAPH_BATCH).map(|keys| {
                Filter::new()
                    .kind(Kind::ContactList)
                    .authors(keys.iter().copied())
            }));
        self.discover.candidates = self.rank_discover(moderation);
        let followers: BTreeSet<_> = self
            .graph
            .get_followers_by_user(&viewer.to_hex())
            .into_iter()
            .collect();
        self.discover.relationship_strength = following
            .iter()
            .filter(|author| followers.contains(&author.to_hex()))
            .map(|author| (*author, 0.55))
            .chain(self.discover.candidates.iter().filter_map(|candidate| {
                let author = PublicKey::from_hex(&candidate.public_key).ok()?;
                let paths = f64::from(candidate.followed_by_connections.saturating_sub(1));
                Some((author, 0.55 * paths / (2.0 + paths)))
            }))
            .collect();
        let mut authors: BTreeSet<_> = frontier
            .iter()
            .copied()
            .filter(|author| moderation.discovery_allowed(*author))
            .collect();
        authors.extend(
            self.discover
                .candidates
                .iter()
                .filter_map(|candidate| PublicKey::from_hex(&candidate.public_key).ok()),
        );
        self.discover.authors = authors.into_iter().collect();
        let graph_expiration = self.graph_expiration;
        let rotation_expiration = (slices > 1)
            .then(|| jiff::Timestamp::from_second((rotation + 1) * FRONTIER_WINDOW_SECONDS).ok())
            .flatten();
        self.discover.next_expiration = graph_expiration
            .into_iter()
            .chain(rotation_expiration)
            .min();
        self.discover.cache_key = Some(key);
        Ok(&self.discover)
    }

    pub(crate) fn relationship(
        &self,
        read: &ReadView<'_>,
        key: PublicKey,
        viewer: PublicKey,
        excluded_authors: Option<&BTreeSet<String>>,
        operation: &Operation,
    ) -> Result<GraphRelationship, SocialError> {
        let target = key.to_hex();
        let root = self.graph.get_root();
        let now = time::to_nostr(time::now());
        let their_follows = Coordinate::new(Kind::ContactList, key);
        let public_mutes = Coordinate::new(Kind::MuteList, viewer);
        let lists = active_lists(read, &[their_follows.clone(), public_mutes.clone()], now)?;
        let followed_by = lists
            .get(&their_follows)
            .map(|event| event.tags.public_keys().any(|key| key == viewer));
        let connections = self.connection_sets(read, key, excluded_authors, operation)?;
        let following_count = u32::try_from(connections.following.len()).unwrap_or(u32::MAX);
        let followers_count = u32::try_from(connections.followers.len()).unwrap_or(u32::MAX);
        let mutual_connections = u32::try_from(connections.shared.len()).unwrap_or(u32::MAX);
        Ok(GraphRelationship {
            follows: self
                .graph
                .get_list_revision(root, 3)
                .map(|_| self.graph.is_following(root, &target)),
            followed_by,
            publicly_muted: lists
                .get(&public_mutes)
                .map(|event| event.tags.public_keys().any(|muted| muted == key)),
            distance: self.discover.distances.get(&key).copied(),
            mutual_connections,
            following_count,
            followers_count,
            frontier_truncated: self.discover.frontier_truncated,
            distance_coverage_complete: self.discover.coverage_complete,
            public_key: target,
        })
    }

    fn connections(
        &self,
        read: &ReadView<'_>,
        query: ConnectionQuery<'_>,
        operation: &Operation,
    ) -> Result<GraphConnections, SocialError> {
        let sets = self.connection_sets(read, query.target, query.excluded_authors, operation)?;
        let (result, limited) = match query.direction {
            GraphDirection::Following => (&sets.following, sets.following_limited),
            GraphDirection::Followers => (&sets.followers, sets.followers_limited),
            GraphDirection::Shared => (&sets.shared, sets.followers_limited),
            GraphDirection::Mutuals => (
                &sets.mutuals,
                sets.following_limited || sets.followers_limited,
            ),
        };
        let observed_total = u32::try_from(result.len()).unwrap_or(u32::MAX);
        let mut public_keys = result
            .iter()
            .filter(|key| query.after.is_none_or(|after| key.as_str() > after))
            .take(query.limit + 1)
            .cloned()
            .collect::<Vec<_>>();
        let next_cursor = if public_keys.len() > query.limit {
            public_keys.pop();
            public_keys.last().cloned()
        } else {
            None
        };
        Ok(GraphConnections {
            public_keys,
            observed_total,
            limited: limited || next_cursor.is_some(),
            next_cursor,
        })
    }

    fn connection_sets(
        &self,
        read: &ReadView<'_>,
        target: PublicKey,
        excluded_authors: Option<&BTreeSet<String>>,
        operation: &Operation,
    ) -> Result<ConnectionSets, SocialError> {
        let target_hex = target.to_hex();
        let root = self.graph.get_root();
        let now = time::to_nostr(time::now());
        let following_events =
            active_lists(read, &[Coordinate::new(Kind::ContactList, target)], now)?;
        let following_limited = following_events.is_empty();
        let mut following: BTreeSet<String> = following_events
            .values()
            .next()
            .map(|event| {
                public_keys(event)
                    .into_iter()
                    .map(|key| key.to_hex())
                    .collect()
            })
            .unwrap_or_default();

        let filter = native_filter(&Filter::new().kind(Kind::ContactList).pubkey(target))?;
        let candidates = read
            .db
            .query(
                &read.transaction,
                &[filter],
                (MAX_REVERSE_EVENTS + 1) as i32,
            )
            .map_err(crate::storage::public_error)?;
        let followers_limited = candidates.len() > MAX_REVERSE_EVENTS;
        let candidate_keys: BTreeSet<_> = candidates
            .into_iter()
            .take(MAX_REVERSE_EVENTS)
            .filter_map(|row| PublicKey::from_slice(row.note.pubkey()).ok())
            .filter(|key| *key != target)
            .collect();
        let mut followers: BTreeSet<String> = self
            .graph
            .get_followers_by_user(&target_hex)
            .into_iter()
            .collect();
        let mut inverse = SocialGraph::new(&target_hex);
        // A historical list can contain #p after its author's replacement removed the edge.
        for chunk in candidate_keys
            .into_iter()
            .collect::<Vec<_>>()
            .chunks(GRAPH_BATCH)
        {
            operation.check()?;
            let coords: Vec<_> = chunk
                .iter()
                .map(|key| Coordinate::new(Kind::ContactList, *key))
                .collect();
            for event in active_lists(read, &coords, now)?
                .values()
                .filter(|event| public_keys(event).contains(&target))
            {
                add_list(&mut inverse, event, [target]);
            }
        }
        followers.extend(inverse.get_followers_by_user(&target_hex));
        if let Some(excluded) = excluded_authors {
            following.retain(|key| !excluded.contains(key));
            followers.retain(|key| !excluded.contains(key));
        }
        let shared = followers
            .iter()
            .filter(|key| self.graph.is_following(root, key))
            .cloned()
            .collect();
        let mutuals = following.intersection(&followers).cloned().collect();
        Ok(ConnectionSets {
            following,
            followers,
            shared,
            mutuals,
            following_limited,
            followers_limited,
        })
    }
}

pub(crate) fn read_graph<'a>(
    store: &'a mut AccountStore,
    viewer: PublicKey,
    allow_loopback: bool,
    operation: &Operation,
) -> Result<(ReadView<'a>, &'a GraphCache), SocialError> {
    let public = store.public.as_ref().ok_or(SocialError::PublicStorage)?;
    // A write that races this snapshot must leave a newer revision for the next reader.
    let revision = (store.cache_epoch(), public.graph_revision());
    let read = ReadView::new(&public.db, &store.private, viewer, allow_loopback)?;
    store.graph.refresh(&read, revision, viewer, operation)?;
    Ok((read, &store.graph))
}

impl AccountStore {
    /// Refreshes the cached graph before a consumer reads graph-derived policy.
    pub(crate) fn refresh_graph(&mut self, operation: &Operation) -> Result<(), SocialError> {
        let viewer = self.viewer;
        let public = self.public.as_ref().ok_or(SocialError::PublicStorage)?;
        let revision = (self.cache_epoch(), public.graph_revision());
        let read = ReadView::new(&public.db, &self.private, viewer, false)?;
        self.graph.refresh(&read, revision, viewer, operation)
    }
}

#[uniffi::export]
impl SocialSession {
    /// Known relationships from signed lists in the account's public cache.
    pub async fn graph_relationship(
        self: Arc<Self>,
        public_key: String,
        cancellation: Arc<SocialCancellation>,
    ) -> Result<GraphRelationship, SocialError> {
        let target = parse_account(&public_key)?;
        self.run(cancellation, move |session, operation, _| async move {
            let viewer = parse_account(&session.account)?;
            session
                .with_store(&operation, |store| {
                    let (read, graph) = read_graph(
                        store,
                        viewer,
                        session.options.allow_loopback_relay,
                        &operation,
                    )?;
                    graph.relationship(&read, target, viewer, None, &operation)
                })
                .await
        })
        .await
    }

    /// Enumerates locally observed edges. A relay's complete graph is never implied.
    pub async fn graph_connections(
        self: Arc<Self>,
        public_key: String,
        direction: GraphDirection,
        limit: u32,
        after: Option<String>,
        cancellation: Arc<SocialCancellation>,
    ) -> Result<GraphConnections, SocialError> {
        let target = parse_account(&public_key)?;
        if !(1..=128).contains(&limit) {
            return Err(SocialError::InvalidConfiguration);
        }
        if let Some(after) = &after {
            parse_account(after)?;
        }
        self.run(cancellation, move |session, operation, _| async move {
            let viewer = parse_account(&session.account)?;
            session
                .with_store(&operation, |store| {
                    let (read, graph) = read_graph(
                        store,
                        viewer,
                        session.options.allow_loopback_relay,
                        &operation,
                    )?;
                    graph.connections(
                        &read,
                        ConnectionQuery {
                            target,
                            direction,
                            limit: limit as usize,
                            after: after.as_deref(),
                            excluded_authors: None,
                        },
                        &operation,
                    )
                })
                .await
        })
        .await
    }

    /// Second-degree authors ranked by the number of the viewer's follows who follow each author.
    pub async fn discover_candidates(
        self: Arc<Self>,
        cancellation: Arc<SocialCancellation>,
    ) -> Result<DiscoveryCandidates, SocialError> {
        self.run(cancellation, |session, operation, _| async move {
            session.ensure_blocks(&operation).await?;
            let viewer = parse_account(&session.account)?;
            session
                .with_store(&operation, |store| {
                    let public = store.public.as_ref().ok_or(SocialError::PublicStorage)?;
                    let revision = (store.cache_epoch(), public.graph_revision());
                    let read = ReadView::new(
                        &public.db,
                        &store.private,
                        viewer,
                        session.options.allow_loopback_relay,
                    )?
                    .with_state(&store.moderation, &store.lists);
                    let graph = store.graph.discover(
                        &read,
                        revision,
                        viewer,
                        store.moderation_revision.load(Ordering::Acquire),
                        &store.moderation,
                        &operation,
                    )?;
                    Ok(DiscoveryCandidates {
                        candidates: graph.candidates.clone(),
                        frontier_truncated: graph.frontier_truncated,
                        coverage_complete: graph.coverage_complete,
                    })
                })
                .await
        })
        .await
    }
}

impl SocialSession {
    pub(crate) async fn browse_connections(
        self: Arc<Self>,
        public_key: String,
        direction: GraphDirection,
        after: Option<String>,
        cancellation: Arc<SocialCancellation>,
    ) -> Result<GraphConnections, SocialError> {
        let target = parse_account(&public_key)?;
        if let Some(after) = &after {
            parse_account(after)?;
        }
        self.run(cancellation, move |session, operation, _| async move {
            session.ensure_blocks(&operation).await?;
            let viewer = parse_account(&session.account)?;
            session
                .with_store(&operation, |store| {
                    let excluded = store
                        .moderation
                        .hidden_authors()
                        .ok_or(SocialError::ModerationUnavailable)?;
                    let (read, graph) = read_graph(
                        store,
                        viewer,
                        session.options.allow_loopback_relay,
                        &operation,
                    )?;
                    graph.connections(
                        &read,
                        ConnectionQuery {
                            target,
                            direction,
                            limit: 100,
                            after: after.as_deref(),
                            excluded_authors: Some(&excluded),
                        },
                        &operation,
                    )
                })
                .await
        })
        .await
    }

    pub(crate) async fn browsing_candidates(
        self: Arc<Self>,
        cancellation: Arc<SocialCancellation>,
    ) -> Result<BrowsingCandidates, SocialError> {
        self.run(cancellation, |session, operation, _| async move {
            session.ensure_blocks(&operation).await?;
            let viewer = parse_account(&session.account)?;
            session
                .with_store(&operation, |store| {
                    let public = store.public.as_ref().ok_or(SocialError::PublicStorage)?;
                    let revision = (store.cache_epoch(), public.graph_revision());
                    let read = ReadView::new(
                        &public.db,
                        &store.private,
                        viewer,
                        session.options.allow_loopback_relay,
                    )?
                    .with_state(&store.moderation, &store.lists);
                    let discover = store.graph.discover(
                        &read,
                        revision,
                        viewer,
                        store.moderation_revision.load(Ordering::Acquire),
                        &store.moderation,
                        &operation,
                    )?;
                    let read = read
                        .with_distances(Some(&discover.distances))
                        .with_relationship_strength(&discover.relationship_strength)
                        .with_discover_engagement(store.discover_engagement.borrow().level);
                    let query =
                        crate::feed::Source::Discover.query(&read, viewer, Some(discover))?;
                    let interests = crate::personalization::Personalization::load(
                        &store.private,
                        store
                            .personalization_revision
                            .load(std::sync::atomic::Ordering::Acquire),
                    )?;
                    let rows = query.page_excluding(
                        &read,
                        &operation,
                        crate::feed::PageSelection::DiscoverSample,
                        crate::recommend::SAMPLE_LIMIT,
                        interests.hidden_ids(),
                    )?;
                    let ranked = crate::recommend::rank(&read, rows, &interests, 48, &operation)?;
                    let suggestions = crate::recommend::suggestions(&read, &ranked)?;
                    let mut authors = suggestions.authors;
                    for key in discover.authors.iter().filter(|_| interests.enabled()) {
                        if authors.len() == 24 {
                            break;
                        }
                        if !authors.contains(key) {
                            authors.push(*key);
                        }
                    }
                    let frontier_truncated = discover.frontier_truncated;
                    let coverage_complete = discover.coverage_complete;
                    let coordinates = authors
                        .into_iter()
                        .filter(|author| {
                            *author != viewer
                                && (!interests.enabled()
                                    || read.social_distance(*author) != Some(1))
                        })
                        .map(|author| Coordinate::new(Kind::Metadata, author))
                        .collect::<Vec<_>>();
                    let profiles = active_lists(
                        &read,
                        &coordinates,
                        crate::time::to_nostr(crate::time::now()),
                    )?;
                    Ok(BrowsingCandidates {
                        candidates: coordinates
                            .into_iter()
                            .map(|coordinate| BrowsingCandidate {
                                profile: crate::presentation::profile(
                                    coordinate.public_key,
                                    profiles.get(&coordinate),
                                ),
                                distance: read.social_distance(coordinate.public_key),
                                followed_by_connections: discover
                                    .candidates
                                    .iter()
                                    .find(|candidate| {
                                        coordinate.public_key.to_hex() == candidate.public_key
                                    })
                                    .map_or(0, |candidate| candidate.followed_by_connections),
                            })
                            .collect(),
                        topics: suggestions.topics,
                        communities: suggestions.communities,
                        frontier_truncated,
                        coverage_complete,
                    })
                })
                .await
        })
        .await
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use nostr::prelude::{EventBuilder, FinalizeEvent, Keys, Tag};

    #[test]
    fn graph_list_edge_limit_reports_truncated_observation() {
        let author = Keys::generate();
        let first = Keys::generate();
        let second = Keys::generate();
        let event = EventBuilder::new(Kind::ContactList, "")
            .tag(Tag::public_key(first.public_key()))
            .tag(Tag::public_key(second.public_key()))
            .finalize(&author)
            .unwrap();
        let mut graph = SocialGraph::new(&author.public_key().to_hex());

        let (added, truncated) = add_bounded_list(&mut graph, &event, 1);

        assert_eq!(added, 1);
        assert!(truncated);
    }

    #[test]
    fn public_mutes_do_not_remove_graph_evidence() {
        let viewer = Keys::generate();
        let followed: Vec<_> = (0..100).map(|_| Keys::generate()).collect();
        let muted = followed[0].public_key();
        let mut graph = GraphCache::new(&viewer.public_key().to_hex());
        for event in [
            EventBuilder::new(Kind::ContactList, "")
                .tags(
                    followed
                        .iter()
                        .map(|keys| Tag::public_key(keys.public_key())),
                )
                .finalize(&viewer)
                .unwrap(),
            EventBuilder::new(Kind::MuteList, "")
                .tag(Tag::public_key(muted))
                .finalize(&viewer)
                .unwrap(),
        ] {
            add_bounded_list(&mut graph.graph, &event, MAX_OBSERVED_FRONTIER);
        }
        let authors = graph.direct_followees();
        assert_eq!(authors.len(), followed.len());
        assert!(authors.contains(&muted));
    }

    #[test]
    fn muted_candidates_are_removed_before_sorting_and_limiting() {
        let keys: Vec<_> = (0..MAX_DISCOVER + 1)
            .map(|_| Keys::generate().public_key())
            .collect();
        let muted = keys[0];
        let candidates = keys
            .iter()
            .enumerate()
            .map(|(index, key)| DiscoveryCandidate {
                public_key: key.to_hex(),
                distance: 2,
                followed_by_connections: if index == 0 { 100 } else { 10 },
            })
            .collect();

        let selected = candidate_order(candidates, |author| author != muted.to_hex());

        assert_eq!(selected.len(), MAX_DISCOVER);
        assert!(
            selected
                .iter()
                .all(|candidate| candidate.public_key != muted.to_hex())
        );
        assert!(
            selected
                .iter()
                .any(|candidate| candidate.public_key == keys[MAX_DISCOVER].to_hex())
        );
    }
}
