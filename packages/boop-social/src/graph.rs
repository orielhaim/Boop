use std::cmp::Ordering as Order;
use std::collections::{BTreeMap, BTreeSet, HashMap};
use std::sync::Arc;
use std::sync::atomic::Ordering;

use nostr::prelude::{Coordinate, Event, Filter, Kind, PublicKey};
use nostr_social_graph::ranking::{
    PageRankOptions, RankingLimits, calculate_page_rank, create_ranking_snapshot_with_policy,
};
use nostr_social_graph::{FollowListUpdate, NostrEvent, PropagationPolicy, SocialGraph};
use nostrdb::NoteKey;

use crate::host::parse_account;
use crate::presentation::ReadView;
use crate::runtime::Operation;
use crate::storage::{AccountStore, PublicStore, native_filter};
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

/// Keep signed reachability independent from influence. An indirect
/// connection reached only through muted or blocked intermediaries remains
/// a two-hop relationship, but carries no recommendation or engagement weight.
#[derive(Clone, Copy, Debug)]
pub(crate) enum Connection {
    Viewer,
    Direct { mutual: bool },
    Indirect { paths: u32, rank: f64 },
}

impl Connection {
    const DIRECT: Self = Self::Direct { mutual: false };
    const INDIRECT: Self = Self::Indirect {
        paths: 0,
        rank: 0.0,
    };

    pub(crate) fn distance(&self) -> u8 {
        match self {
            Self::Viewer => 0,
            Self::Direct { .. } => 1,
            Self::Indirect { .. } => 2,
        }
    }

    pub(crate) fn influence(&self) -> f64 {
        match self {
            Self::Viewer | Self::Direct { mutual: false } => 2.4,
            Self::Direct { mutual: true } => 2.4 + 0.55,
            Self::Indirect { paths: 0, .. } => 0.0,
            Self::Indirect { rank, .. } => 0.55 * (1.0 + rank),
        }
    }

    fn paths(&self) -> u32 {
        match self {
            Self::Indirect { paths, .. } => *paths,
            _ => 0,
        }
    }
}

pub(crate) type Neighborhood = HashMap<PublicKey, Connection>;

pub(crate) struct Discover {
    moderation_revision: Option<u64>,
    rotation: Option<i64>,
    allowed_frontier: Vec<PublicKey>,
    candidates: Vec<PublicKey>,
    pub(crate) authors: Vec<PublicKey>,
    pub(crate) neighborhood: Neighborhood,
    pub(crate) inputs: Vec<Filter>,
    pub(crate) next_expiration: Option<jiff::Timestamp>,
    frontier_truncated: bool,
    coverage_complete: bool,
}

impl Discover {
    fn suggest_people(
        &self,
        authors: Vec<PublicKey>,
        personalized: bool,
    ) -> impl Iterator<Item = PublicKey> + '_ {
        let mut seen = BTreeSet::new();
        authors
            .into_iter()
            .chain(
                self.candidates
                    .iter()
                    .copied()
                    .filter(move |_| personalized),
            )
            .filter(move |key| {
                !matches!(
                    self.neighborhood.get(key),
                    Some(Connection::Viewer | Connection::Direct { .. })
                ) && seen.insert(*key)
            })
            .take(24)
    }

    pub(crate) fn next_expiration(&self) -> Option<jiff::Timestamp> {
        self.next_expiration
    }
}

pub(crate) struct GraphCache {
    viewer: PublicKey,
    graph: SocialGraph,
    following: Vec<PublicKey>,
    observed_lists: usize,
    clipped_lists: usize,
    // The library interns IDs even after the last edge disappears. Count
    // additions since the last rebuild to bound retained IDs under churn.
    inserted_edges: usize,
    revision: Option<(u64, u64)>,
    graph_expiration: Option<jiff::Timestamp>,
    discover: Discover,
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

/// NostrDB selects and verifies the signed head. Only canonical public
/// follow edges enter the graph, never private tags or the event body.
fn apply_list(
    graph: &mut SocialGraph,
    event: &Event,
    keys: impl Iterator<Item = PublicKey>,
    clipped: bool,
) -> Option<FollowListUpdate> {
    let list = NostrEvent {
        created_at: event.created_at.as_secs(),
        content: String::new(),
        tags: keys.map(|key| vec!["p".to_owned(), key.to_hex()]).collect(),
        kind: u32::from(event.kind.as_u16()),
        pubkey: event.pubkey.to_hex(),
        id: event.id.to_hex(),
        sig: String::new(),
    };
    let update = graph.handle_event_with_diff(&list, true, f64::INFINITY);
    if clipped && update.is_some() {
        graph.mark_list_incomplete(&list.pubkey, list.kind);
    }
    update
}

struct RankedAuthor {
    key: PublicKey,
    paths: u32,
    rank: f64,
}

impl RankedAuthor {
    fn compare(&self, other: &Self) -> Order {
        other
            .rank
            .total_cmp(&self.rank)
            .then_with(|| other.paths.cmp(&self.paths))
            .then_with(|| self.key.cmp(&other.key))
    }
}

impl GraphCache {
    pub(crate) fn next_expiration(&self) -> Option<jiff::Timestamp> {
        self.graph_expiration
    }

    pub(crate) fn neighborhood(&self) -> Option<&Neighborhood> {
        self.revision.map(|_| &self.discover.neighborhood)
    }

    pub(crate) fn new(viewer: PublicKey) -> Self {
        Self {
            viewer,
            graph: SocialGraph::new(&viewer.to_hex()),
            following: Vec::new(),
            observed_lists: 0,
            clipped_lists: 0,
            inserted_edges: 0,
            revision: None,
            graph_expiration: None,
            discover: Discover {
                moderation_revision: None,
                rotation: None,
                allowed_frontier: Vec::new(),
                candidates: Vec::new(),
                authors: Vec::new(),
                neighborhood: Neighborhood::new(),
                inputs: Vec::new(),
                next_expiration: None,
                frontier_truncated: false,
                coverage_complete: false,
            },
        }
    }

    /// Capture the notification revision before opening the transaction.
    /// A concurrent commit must be observed by this read or the next. If a
    /// read is interrupted after draining, no partial graph can be reused.
    pub(crate) fn read<'a>(
        &mut self,
        public: &'a PublicStore,
        private: &'a rusqlite::Connection,
        epoch: u64,
        allow_loopback: bool,
        operation: &Operation,
    ) -> Result<(ReadView<'a>, u64), SocialError> {
        operation.check()?;
        let observed = public.graph_revision();
        let current = (epoch, observed);
        let now = time::now();
        let fresh = self.graph_expiration.is_none_or(|expires| now < expires);
        if self.revision == Some(current) && fresh {
            return Ok((
                ReadView::new(&public.db, private, self.viewer, allow_loopback)?,
                observed,
            ));
        }
        let previous = self.revision.take();
        let commits = public.take_graph_commits();
        let read = ReadView::new(&public.db, private, self.viewer, allow_loopback)?;
        let now = time::to_nostr(now);
        let incremental = match commits {
            Some(notes) if fresh && previous.is_some_and(|(cache, _)| cache == epoch) => {
                self.update_lists(&read, &notes, now, operation)?
            }
            _ => false,
        };
        if !incremental {
            *self = Self::new(self.viewer);
            self.discover
                .neighborhood
                .insert(self.viewer, Connection::Viewer);
            self.refresh_lists(&read, BTreeSet::from([self.viewer]), now, operation, true)?;
        }
        self.revision = Some(current);
        Ok((read, observed))
    }

    fn update_lists(
        &mut self,
        read: &ReadView<'_>,
        notes: &[NoteKey],
        now: nostr::prelude::Timestamp,
        operation: &Operation,
    ) -> Result<bool, SocialError> {
        let mut affected = BTreeSet::new();
        for &key in notes {
            let Ok(note) = read.db.get_note_by_key(&read.transaction, key) else {
                return Ok(false);
            };
            if !matches!(note.kind(), 3 | 5) {
                continue;
            }
            let Ok(author) = PublicKey::from_slice(note.pubkey()) else {
                return Ok(false);
            };
            if author == self.viewer || self.following.binary_search(&author).is_ok() {
                affected.insert(author);
            }
        }
        if affected.is_empty() {
            return Ok(true);
        }
        self.refresh_lists(read, affected, now, operation, false)
    }

    /// Read winning heads, never raw subscription arrivals. A deletion can
    /// target the current head and a late arrival can lose a timestamp tie.
    /// Return false when the current allocation must be reconstructed.
    fn refresh_lists(
        &mut self,
        read: &ReadView<'_>,
        mut affected: BTreeSet<PublicKey>,
        now: nostr::prelude::Timestamp,
        operation: &Operation,
        rebuilding: bool,
    ) -> Result<bool, SocialError> {
        if affected.remove(&self.viewer) {
            let root = Coordinate::new(Kind::ContactList, self.viewer);
            let lists = active_lists(read, std::slice::from_ref(&root), now)?;
            let previous = self.graph.get_list_revision(self.graph.get_root(), 3);
            let Some(event) = lists.get(&root) else {
                return Ok(previous.is_none());
            };
            if previous.is_none_or(|head| head.id != event.id.to_hex()) {
                let keys = public_keys(event);
                // Dropping a direct follow also removes its entire outgoing
                // list from our two-hop neighborhood. A pure addition only
                // needs its new contacts' lists alongside this commit batch.
                if self.following.iter().any(|key| !keys.contains(key)) {
                    return Ok(false);
                }
                let clipped = keys.len() > MAX_OBSERVED_FRONTIER;
                let following: Vec<_> = keys.into_iter().take(MAX_OBSERVED_FRONTIER).collect();
                let Some(update) =
                    apply_list(&mut self.graph, event, following.iter().copied(), clipped)
                else {
                    return Ok(rebuilding);
                };
                if update.removed != 0 || self.inserted_edges + update.added > MAX_AGGREGATE_EDGES {
                    return Ok(false);
                }
                self.inserted_edges += update.added;
                self.note_expiration(event, now);
                if update.added > 0 {
                    for &key in &following {
                        if self.following.binary_search(&key).is_err() {
                            self.discover.neighborhood.insert(key, Connection::DIRECT);
                            affected.insert(key);
                        }
                    }
                    self.discover.moderation_revision = None;
                }
                self.following = following;
            }
        }
        let affected = affected
            .into_iter()
            .map(|key| Coordinate::new(Kind::ContactList, key))
            .collect::<Vec<_>>();
        for batch in affected.chunks(GRAPH_BATCH) {
            operation.check()?;
            let lists = active_lists(read, batch, now)?;
            for coordinate in batch {
                let author = coordinate.public_key.to_hex();
                let previous = self.graph.get_list_revision(&author, 3);
                let Some(event) = lists.get(coordinate) else {
                    if previous.is_some() {
                        return Ok(false);
                    }
                    continue;
                };
                if previous
                    .as_ref()
                    .is_some_and(|head| head.id == event.id.to_hex())
                {
                    continue;
                }
                let remaining = MAX_AGGREGATE_EDGES - self.inserted_edges;
                if remaining == 0 {
                    if !rebuilding {
                        return Ok(false);
                    }
                    self.clipped_lists += 1;
                    self.discover.frontier_truncated = true;
                    return Ok(true);
                }
                let keys = public_keys(event);
                if !rebuilding && keys.len().min(MAX_EXPANSION_EDGES) > remaining {
                    return Ok(false);
                }
                let limit = MAX_EXPANSION_EDGES.min(remaining);
                let clipped = keys.len() > limit;
                let original = previous
                    .as_ref()
                    .map(|_| self.graph.get_followed_by_user(&author));
                let Some(update) = apply_list(
                    &mut self.graph,
                    event,
                    keys.iter().take(limit).copied(),
                    clipped,
                ) else {
                    if rebuilding {
                        continue;
                    }
                    return Ok(false);
                };
                if !update.replaced_existing {
                    self.observed_lists += 1;
                }
                if previous.is_some_and(|head| !head.complete) {
                    self.clipped_lists -= 1;
                }
                self.clipped_lists += usize::from(clipped);
                self.inserted_edges += update.added;
                self.note_expiration(event, now);
                if update.added == 0 && update.removed == 0 {
                    continue;
                }
                self.discover.moderation_revision = None;
                if update.removed != 0 {
                    for old in original.into_iter().flatten() {
                        if self.graph.get_raw_follow_distance(&old) > 2
                            && let Ok(key) = PublicKey::from_hex(&old)
                        {
                            self.discover.neighborhood.remove(&key);
                        }
                    }
                }
                for key in keys.into_iter().take(limit) {
                    self.discover
                        .neighborhood
                        .entry(key)
                        .or_insert(Connection::INDIRECT);
                }
            }
        }
        let root = self.graph.get_list_revision(self.graph.get_root(), 3);
        self.discover.frontier_truncated =
            self.clipped_lists > 0 || root.as_ref().is_some_and(|head| !head.complete);
        self.discover.coverage_complete = root.is_some()
            && !self.discover.frontier_truncated
            && self.observed_lists == self.following.len();
        Ok(true)
    }

    fn note_expiration(&mut self, event: &Event, now: nostr::prelude::Timestamp) {
        self.graph_expiration = self
            .graph_expiration
            .into_iter()
            .chain(time::expiration_cutoff(event.tags.expiration(), now))
            .min();
    }

    fn rank_discover(
        &mut self,
        moderation: &crate::moderation::Moderation,
        operation: &Operation,
    ) -> Result<(), SocialError> {
        let (allowed, hidden): (Vec<_>, Vec<_>) = self
            .following
            .iter()
            .copied()
            .partition(|key| moderation.author_allowed(*key));
        let blocked: Vec<_> = hidden.iter().map(|key| key.to_hex()).collect();
        // A muted contact is still a real follow. It must not delegate its
        // influence to recommendations or become a relay discovery input.
        let snapshot = create_ranking_snapshot_with_policy(
            &self.graph,
            RankingLimits {
                max_nodes: MAX_AGGREGATE_EDGES + 1,
                max_edges: MAX_AGGREGATE_EDGES,
            },
            PropagationPolicy::default(),
            &blocked,
        )
        .map_err(|_| SocialError::PublicStorage)?;
        operation.check()?;
        let ranks = calculate_page_rank(&snapshot, PageRankOptions::default())
            .map_err(|_| SocialError::PublicStorage)?;
        let mut paths = vec![0u32; snapshot.node_count()];
        for &direct in snapshot.outgoing(0).unwrap_or_default() {
            for &target in snapshot.outgoing(direct as usize).unwrap_or_default() {
                paths[target as usize] += 1;
            }
        }
        let mut strongest = Vec::with_capacity(MAX_DISCOVER * 2);
        for node in self.discover.neighborhood.values_mut() {
            *node = match node {
                Connection::Viewer => Connection::Viewer,
                Connection::Direct { .. } => Connection::DIRECT,
                Connection::Indirect { .. } => Connection::INDIRECT,
            };
        }
        for (index, key) in snapshot.keys().enumerate() {
            if index % 1024 == 0 {
                operation.check()?;
            }
            if index == 0 {
                continue;
            }
            let key = PublicKey::from_hex(key).map_err(|_| SocialError::PublicStorage)?;
            if !moderation.author_allowed(key) {
                continue;
            }
            let Some(node) = self.discover.neighborhood.get_mut(&key) else {
                continue;
            };
            if let Connection::Direct { mutual } = node {
                *mutual = snapshot
                    .outgoing(index)
                    .is_some_and(|targets| targets.contains(&0));
            } else if paths[index] != 0 {
                let rank = ranks.scores()[index];
                // Normalize by direct influence so accounts of different
                // sizes share the same bounded graph contribution.
                *node = Connection::Indirect {
                    paths: paths[index],
                    rank: rank / (ranks.stats.direct_seed + rank),
                };
                strongest.push(RankedAuthor {
                    key,
                    paths: paths[index],
                    rank,
                });
                // Keep working memory bounded even on the widest frontier.
                if strongest.len() == MAX_DISCOVER * 2 {
                    strongest.select_nth_unstable_by(MAX_DISCOVER, RankedAuthor::compare);
                    strongest.truncate(MAX_DISCOVER);
                }
            }
        }
        strongest.sort_unstable_by(RankedAuthor::compare);
        strongest.truncate(MAX_DISCOVER);
        self.discover.candidates = strongest
            .into_iter()
            .map(|candidate| candidate.key)
            .collect();
        self.discover.allowed_frontier = allowed;
        Ok(())
    }

    pub(crate) fn discover(
        &mut self,
        moderation_revision: u64,
        moderation: &crate::moderation::Moderation,
        operation: &Operation,
    ) -> Result<&Discover, SocialError> {
        if !moderation.ready() {
            return Err(SocialError::ModerationUnavailable);
        }
        if self.discover.moderation_revision != Some(moderation_revision) {
            self.rank_discover(moderation, operation)?;
            self.discover.moderation_revision = Some(moderation_revision);
            self.discover.rotation = None;
        }
        let following = &self.discover.allowed_frontier;
        let slices = following.len().div_ceil(MAX_FRONTIER);
        let rotation = time::now().as_second() / FRONTIER_WINDOW_SECONDS;
        if self.discover.rotation != Some(rotation) {
            let offset = (rotation as usize % slices.max(1)) * MAX_FRONTIER;
            let frontier = &following[offset..(offset + MAX_FRONTIER).min(following.len())];
            self.discover.inputs = vec![
                Filter::new().kind(Kind::ContactList).author(self.viewer),
                Filter::new().kind(Kind::MuteList).author(self.viewer),
            ];
            self.discover
                .inputs
                .extend(frontier.chunks(GRAPH_BATCH).map(|keys| {
                    Filter::new()
                        .kind(Kind::ContactList)
                        .authors(keys.iter().copied())
                }));
            self.discover.authors = frontier
                .iter()
                .copied()
                .chain(self.discover.candidates.iter().copied())
                .collect();
            self.discover.rotation = Some(rotation);
        }
        let rotation_expiration = (slices > 1)
            .then(|| jiff::Timestamp::from_second((rotation + 1) * FRONTIER_WINDOW_SECONDS).ok())
            .flatten();
        self.discover.next_expiration = self
            .graph_expiration
            .into_iter()
            .chain(rotation_expiration)
            .min();
        Ok(&self.discover)
    }

    fn complete_follows(&self, author: &str) -> bool {
        self.graph
            .get_list_revision(author, 3)
            .is_some_and(|head| head.complete)
    }

    // A complete cached head already passed withdrawal, expiry and NIP-01
    // selection. For clipped or unexpanded lists, consult the signed record.
    fn following(
        &self,
        read: &ReadView<'_>,
        author: PublicKey,
    ) -> Result<Option<Vec<String>>, SocialError> {
        let hex = author.to_hex();
        if self.complete_follows(&hex) {
            return Ok(Some(self.graph.get_followed_by_user(&hex)));
        }
        let coordinate = Coordinate::new(Kind::ContactList, author);
        let heads = active_lists(
            read,
            std::slice::from_ref(&coordinate),
            time::to_nostr(time::now()),
        )?;
        Ok(heads.get(&coordinate).map(|event| {
            public_keys(event)
                .into_iter()
                .map(|key| key.to_hex())
                .collect()
        }))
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
        let public_mutes = Coordinate::new(Kind::MuteList, viewer);
        let lists = active_lists(read, std::slice::from_ref(&public_mutes), now)?;
        let following = self.following(read, key)?;
        let followed_by = following
            .as_ref()
            .map(|authors| authors.iter().any(|author| author == root));
        let following_count = following
            .into_iter()
            .flatten()
            .filter(|author| excluded_authors.is_none_or(|excluded| !excluded.contains(author)))
            .count() as u32;
        let (followers, _) = self.followers(read, key, excluded_authors, operation)?;
        let followers_count = followers.len() as u32;
        let mutual_connections = followers
            .iter()
            .filter(|key| self.graph.is_following(root, key))
            .count() as u32;
        Ok(GraphRelationship {
            follows: self.graph.get_list_revision(root, 3).and_then(|head| {
                let follows = self.graph.is_following(root, &target);
                (head.complete || follows).then_some(follows)
            }),
            followed_by,
            publicly_muted: lists
                .get(&public_mutes)
                .map(|event| event.tags.public_keys().any(|muted| muted == key)),
            distance: self
                .discover
                .neighborhood
                .get(&key)
                .map(Connection::distance),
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
        let following = || -> Result<_, SocialError> {
            let authors = self.following(read, query.target)?;
            let incomplete = authors.is_none();
            let keys: BTreeSet<_> = authors
                .into_iter()
                .flatten()
                .filter(|key| {
                    query
                        .excluded_authors
                        .is_none_or(|excluded| !excluded.contains(key))
                })
                .collect();
            Ok((keys, incomplete))
        };
        let (result, limited) = match query.direction {
            GraphDirection::Following => following()?,
            GraphDirection::Shared if !self.discover.frontier_truncated => {
                let keys = self
                    .graph
                    .get_followers_by_user(&query.target.to_hex())
                    .into_iter()
                    .filter(|key| {
                        self.graph.is_following(self.graph.get_root(), key)
                            && query
                                .excluded_authors
                                .is_none_or(|excluded| !excluded.contains(key))
                    })
                    .collect();
                (keys, !self.discover.coverage_complete)
            }
            direction => {
                let (mut keys, mut limited) =
                    self.followers(read, query.target, query.excluded_authors, operation)?;
                if matches!(direction, GraphDirection::Shared) {
                    keys.retain(|key| self.graph.is_following(self.graph.get_root(), key));
                } else if matches!(direction, GraphDirection::Mutuals) {
                    let (outgoing, incomplete) = following()?;
                    keys.retain(|key| outgoing.contains(key));
                    limited |= incomplete;
                }
                (keys, limited)
            }
        };
        let observed_total = u32::try_from(result.len()).unwrap_or(u32::MAX);
        use std::ops::Bound::{Excluded, Unbounded};
        let start = query.after.map_or(Unbounded, Excluded);
        let mut public_keys = result
            .range::<str, _>((start, Unbounded))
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

    fn followers(
        &self,
        read: &ReadView<'_>,
        target: PublicKey,
        excluded_authors: Option<&BTreeSet<String>>,
        operation: &Operation,
    ) -> Result<(BTreeSet<String>, bool), SocialError> {
        let target_hex = target.to_hex();
        let now = time::to_nostr(time::now());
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
            .filter(|key| {
                let hex = key.to_hex();
                !self.complete_follows(&hex)
                    && excluded_authors.is_none_or(|excluded| !excluded.contains(&hex))
            })
            .collect();
        let mut followers: BTreeSet<String> = self
            .graph
            .get_followers_by_user(&target_hex)
            .into_iter()
            .collect();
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
                .filter(|event| event.tags.public_keys().any(|key| key == target))
            {
                followers.insert(event.pubkey.to_hex());
            }
        }
        if let Some(excluded) = excluded_authors {
            followers.retain(|key| !excluded.contains(key));
        }
        Ok((followers, followers_limited))
    }
}

pub(crate) fn read_graph<'a>(
    store: &'a mut AccountStore,
    viewer: PublicKey,
    allow_loopback: bool,
    operation: &Operation,
) -> Result<(ReadView<'a>, &'a GraphCache), SocialError> {
    let public = store.public.as_ref().ok_or(SocialError::PublicStorage)?;
    debug_assert_eq!(store.viewer, viewer);
    let (read, _) = store.graph.read(
        public,
        &store.private,
        store.cache_epoch(),
        allow_loopback,
        operation,
    )?;
    Ok((read, &store.graph))
}

impl AccountStore {
    /// Refreshes the cached graph before a consumer reads graph-derived policy.
    pub(crate) fn refresh_graph(&mut self, operation: &Operation) -> Result<(), SocialError> {
        let public = self.public.as_ref().ok_or(SocialError::PublicStorage)?;
        self.graph
            .read(public, &self.private, self.cache_epoch(), false, operation)?;
        Ok(())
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

    /// Eligible second-degree authors ranked by personalized PageRank in the verified neighborhood.
    pub async fn discover_candidates(
        self: Arc<Self>,
        cancellation: Arc<SocialCancellation>,
    ) -> Result<DiscoveryCandidates, SocialError> {
        self.run(cancellation, |session, operation, _| async move {
            session.ensure_blocks(&operation).await?;
            session
                .with_store(&operation, |store| {
                    let public = store.public.as_ref().ok_or(SocialError::PublicStorage)?;
                    store.graph.read(
                        public,
                        &store.private,
                        store.cache_epoch(),
                        session.options.allow_loopback_relay,
                        &operation,
                    )?;
                    let graph = store.graph.discover(
                        store.moderation_revision.load(Ordering::Acquire),
                        &store.moderation,
                        &operation,
                    )?;
                    Ok(DiscoveryCandidates {
                        candidates: graph
                            .candidates
                            .iter()
                            .map(|key| DiscoveryCandidate {
                                public_key: key.to_hex(),
                                distance: 2,
                                followed_by_connections: graph.neighborhood[key].paths(),
                            })
                            .collect(),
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
                    let (read, _) = store.graph.read(
                        public,
                        &store.private,
                        store.cache_epoch(),
                        session.options.allow_loopback_relay,
                        &operation,
                    )?;
                    let discover = store.graph.discover(
                        store.moderation_revision.load(Ordering::Acquire),
                        &store.moderation,
                        &operation,
                    )?;
                    let read = read
                        .with_state(&store.moderation, &store.lists)
                        .with_neighborhood(Some(&discover.neighborhood))
                        .with_discover_engagement(store.discover_engagement.borrow().level);
                    let query = crate::feed::Source::Discover.query(
                        &read,
                        viewer,
                        Some(discover),
                        &operation,
                    )?;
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
                    let frontier_truncated = discover.frontier_truncated;
                    let coverage_complete = discover.coverage_complete;
                    let coordinates = discover
                        .suggest_people(suggestions.authors, interests.enabled())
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
                                    .neighborhood
                                    .get(&coordinate.public_key)
                                    .map_or(0, Connection::paths),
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
mod tests;
