use std::cmp::Reverse;
use std::collections::{BTreeMap, BTreeSet};
use std::sync::Arc;

use nostr::prelude::{Coordinate, Event, EventId, Filter, Kind, PublicKey};
use nostr_social_graph::{NostrEvent, SocialGraph};

use crate::host::parse_account;
use crate::presentation::{ReadView, native_filter};
use crate::runtime::Operation;
use crate::storage::AccountStore;
use crate::{SocialCancellation, SocialError, SocialSession, time};

const MAX_FRONTIER: usize = 48;
const MAX_EXPANSION_EDGES: usize = 1024;
const FRONTIER_WINDOW_SECONDS: i64 = 600;
const MAX_DISCOVER: usize = 96;
const MAX_REVERSE_EVENTS: usize = 256;
const MAX_LIST_REVISIONS: usize = 64;
const GRAPH_BATCH: usize = 12;

#[derive(Clone, Debug, PartialEq, Eq, uniffi::Record)]
pub struct GraphRelationship {
    pub public_key: String,
    pub follows: Option<bool>,
    pub followed_by: Option<bool>,
    pub publicly_muted: Option<bool>,
    pub distance: Option<u8>,
    pub mutual_connections: u32,
    /// True when the local second-degree traversal exceeded its configured frontier budget.
    pub frontier_truncated: bool,
}

#[derive(Clone, Debug, PartialEq, Eq, uniffi::Record)]
pub struct DiscoveryCandidate {
    pub public_key: String,
    pub distance: u8,
    pub followed_by_connections: u32,
}

#[derive(Clone, Debug, PartialEq, Eq, uniffi::Record)]
pub struct DiscoveryCandidates {
    pub candidates: Vec<DiscoveryCandidate>,
    /// True when second-degree traversal exceeded the local frontier budget.
    pub frontier_truncated: bool,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, uniffi::Enum)]
pub enum GraphDirection {
    Following,
    Followers,
    Mutuals,
}

#[derive(Clone, Debug, PartialEq, Eq, uniffi::Record)]
pub struct GraphConnections {
    pub public_keys: Vec<String>,
    pub limited: bool,
    pub next_cursor: Option<String>,
}

pub(crate) struct Discover {
    candidates: Vec<DiscoveryCandidate>,
    pub(crate) authors: Vec<PublicKey>,
    pub(crate) distances: BTreeMap<PublicKey, u8>,
    pub(crate) inputs: Vec<Filter>,
    pub(crate) next_expiration: Option<jiff::Timestamp>,
    frontier_truncated: bool,
}

impl Discover {
    pub(crate) fn next_expiration(&self) -> Option<jiff::Timestamp> {
        self.next_expiration
    }
}

pub(crate) struct GraphCache {
    graph: SocialGraph,
    revision: Option<(u64, u64)>,
    heads: BTreeMap<Coordinate, EventId>,
    changes_since_rebuild: usize,
    discover: Discover,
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

impl GraphCache {
    pub(crate) fn next_expiration(&self) -> Option<jiff::Timestamp> {
        self.discover.next_expiration()
    }

    pub(crate) fn distances(&self) -> Option<&BTreeMap<PublicKey, u8>> {
        self.revision.map(|_| &self.discover.distances)
    }

    pub(crate) fn new(account: &str) -> Self {
        Self {
            graph: SocialGraph::new(account),
            revision: None,
            heads: BTreeMap::new(),
            changes_since_rebuild: 0,
            discover: Discover {
                candidates: Vec::new(),
                authors: Vec::new(),
                distances: BTreeMap::new(),
                inputs: Vec::new(),
                next_expiration: None,
                frontier_truncated: false,
            },
        }
    }

    fn refresh(
        &mut self,
        read: &ReadView<'_>,
        revision: (u64, u64),
        viewer: PublicKey,
        operation: &Operation,
    ) -> Result<(), SocialError> {
        let wall_clock = time::now();
        if self.revision == Some(revision)
            && self
                .discover
                .next_expiration
                .is_none_or(|expires| wall_clock < expires)
        {
            return Ok(());
        }
        operation.check()?;
        let now = time::to_nostr(wall_clock);
        let follow = Coordinate::new(Kind::ContactList, viewer);
        let mute = Coordinate::new(Kind::MuteList, viewer);
        let mut lists = active_lists(read, &[follow.clone(), mute.clone()], now)?;
        let mutes = lists.get(&mute).map(public_keys).unwrap_or_default();
        let all_frontier: Vec<_> = lists
            .get(&follow)
            .into_iter()
            .flat_map(public_keys)
            .filter(|key| !mutes.contains(key))
            .collect();
        let slices = all_frontier.len().div_ceil(MAX_FRONTIER);
        let rotation = wall_clock.as_second() / FRONTIER_WINDOW_SECONDS;
        let offset = (rotation as usize % slices.max(1)) * MAX_FRONTIER;
        self.discover.frontier_truncated = slices > 1;
        let frontier: Vec<_> = all_frontier
            .into_iter()
            .skip(offset)
            .take(MAX_FRONTIER)
            .collect();
        for batch in frontier.chunks(GRAPH_BATCH) {
            operation.check()?;
            let coords: Vec<_> = batch
                .iter()
                .map(|key| Coordinate::new(Kind::ContactList, *key))
                .collect();
            lists.extend(active_lists(read, &coords, now)?);
        }
        let heads: BTreeMap<_, _> = lists
            .iter()
            .map(|(address, event)| (address.clone(), event.id))
            .collect();
        self.discover.frontier_truncated |= lists.values().any(|event| {
            event.pubkey != viewer
                && event
                    .tags
                    .public_keys()
                    .take(MAX_EXPANSION_EDGES + 1)
                    .count()
                    > MAX_EXPANSION_EDGES
        });
        let changed: Vec<_> = lists
            .iter()
            .filter_map(|(address, event)| {
                (self.heads.get(address) != Some(&event.id)).then_some(event)
            })
            .collect();
        let rebuild = self
            .revision
            .is_none_or(|previous| previous.0 != revision.0)
            || self
                .heads
                .keys()
                .any(|address| !heads.contains_key(address))
            || self.heads.get(&mute) != heads.get(&mute)
            || self.changes_since_rebuild + changed.len() >= MAX_LIST_REVISIONS;
        if rebuild {
            self.graph = SocialGraph::new(self.graph.get_root());
            for event in lists
                .values()
                .filter(|event| event.kind == Kind::ContactList)
            {
                let limit = if event.pubkey == viewer {
                    usize::MAX
                } else {
                    MAX_EXPANSION_EDGES
                };
                add_list(
                    &mut self.graph,
                    event,
                    public_keys(event).into_iter().take(limit),
                );
            }
            if let Some(event) = lists.get(&mute) {
                add_list(&mut self.graph, event, public_keys(event));
            }
            self.changes_since_rebuild = 0;
        } else {
            for event in &changed {
                let limit = if event.pubkey == viewer {
                    usize::MAX
                } else {
                    MAX_EXPANSION_EDGES
                };
                add_list(
                    &mut self.graph,
                    event,
                    public_keys(event).into_iter().take(limit),
                );
            }
            self.changes_since_rebuild += changed.len();
        }
        if rebuild || !changed.is_empty() {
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
            self.discover.candidates = self.rank_discover();
            self.discover.authors = self
                .discover
                .candidates
                .iter()
                .filter_map(|candidate| PublicKey::from_hex(&candidate.public_key).ok())
                .collect();
        }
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
        // A replacement or NIP-09 withdrawal can invalidate any projected edge.
        let next_rotation = (slices > 1)
            .then(|| jiff::Timestamp::from_second((rotation + 1) * FRONTIER_WINDOW_SECONDS).ok())
            .flatten();
        self.discover.next_expiration = lists
            .values()
            .filter_map(|event| time::expiration_cutoff(event.tags.expiration(), now))
            .chain(next_rotation)
            .min();
        self.heads = heads;
        self.revision = Some(revision);
        Ok(())
    }

    fn rank_discover(&self) -> Vec<DiscoveryCandidate> {
        let root = self.graph.get_root();
        let mutes: BTreeSet<_> = self.graph.get_muted_by_user(root).into_iter().collect();
        let mut candidates: Vec<_> = self
            .graph
            .get_users_by_follow_distance(2)
            .into_iter()
            .filter(|key| !mutes.contains(key))
            .map(|public_key| DiscoveryCandidate {
                followed_by_connections: self.graph.get_followers_by_user(&public_key).len() as u32,
                public_key,
                distance: 2,
            })
            .collect();
        candidates.sort_unstable_by(|left, right| {
            Reverse(left.followed_by_connections)
                .cmp(&Reverse(right.followed_by_connections))
                .then_with(|| left.public_key.cmp(&right.public_key))
        });
        candidates.truncate(MAX_DISCOVER);
        candidates
    }

    pub(crate) fn discover(
        &mut self,
        read: &ReadView<'_>,
        revision: (u64, u64),
        viewer: PublicKey,
        operation: &Operation,
    ) -> Result<&Discover, SocialError> {
        self.refresh(read, revision, viewer, operation)?;
        Ok(&self.discover)
    }

    pub(crate) fn relationship(
        &self,
        read: &ReadView<'_>,
        key: PublicKey,
        viewer: PublicKey,
    ) -> Result<GraphRelationship, SocialError> {
        let target = key.to_hex();
        let root = self.graph.get_root();
        let now = time::to_nostr(time::now());
        let followed_by = active_lists(read, &[Coordinate::new(Kind::ContactList, key)], now)?
            .values()
            .next()
            .map(|event| event.tags.public_keys().any(|key| key == viewer));
        let mutual_connections = self
            .graph
            .get_followers_by_user(&target)
            .into_iter()
            .filter(|key| self.graph.is_following(root, key))
            .count() as u32;
        Ok(GraphRelationship {
            follows: self
                .graph
                .get_list_revision(root, 3)
                .map(|_| self.graph.is_following(root, &target)),
            followed_by,
            publicly_muted: self
                .graph
                .get_list_revision(root, 10000)
                .map(|_| self.graph.get_muted_by_user(root).contains(&target)),
            distance: self.discover.distances.get(&key).copied(),
            mutual_connections,
            frontier_truncated: self.discover.frontier_truncated,
            public_key: target,
        })
    }

    fn connections(
        &self,
        read: &ReadView<'_>,
        target: PublicKey,
        direction: GraphDirection,
        limit: usize,
        after: Option<&str>,
        operation: &Operation,
    ) -> Result<GraphConnections, SocialError> {
        let target_hex = target.to_hex();
        let now = time::to_nostr(time::now());
        let following = || -> Result<Option<BTreeSet<String>>, SocialError> {
            Ok(
                active_lists(read, &[Coordinate::new(Kind::ContactList, target)], now)?
                    .values()
                    .next()
                    .map(|event| {
                        public_keys(event)
                            .into_iter()
                            .map(|key| key.to_hex())
                            .collect()
                    }),
            )
        };
        let mut limited;
        let mut result = if direction == GraphDirection::Following {
            let following = following()?;
            limited = following.is_none();
            following.unwrap_or_default()
        } else {
            let filter = native_filter(&Filter::new().kind(Kind::ContactList).pubkey(target))?;
            let candidates = read
                .db
                .query(
                    &read.transaction,
                    &[filter],
                    (MAX_REVERSE_EVENTS + 1) as i32,
                )
                .map_err(crate::storage::public_error)?;
            limited = candidates.len() > MAX_REVERSE_EVENTS;
            let candidate_keys: BTreeSet<_> = candidates
                .into_iter()
                .take(MAX_REVERSE_EVENTS)
                .filter_map(|row| PublicKey::from_slice(row.note.pubkey()).ok())
                .filter(|key| *key != target)
                .collect();
            let mut results: BTreeSet<_> = self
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
            results.extend(inverse.get_followers_by_user(&target_hex));
            results
        };
        if direction == GraphDirection::Mutuals {
            let outgoing = following()?;
            limited |= outgoing.is_none();
            result.retain(|key| {
                outgoing
                    .as_ref()
                    .is_some_and(|outgoing| outgoing.contains(key))
            });
        }
        let mut public_keys = result
            .into_iter()
            .filter(|key| after.is_none_or(|after| key.as_str() > after))
            .take(limit + 1)
            .collect::<Vec<_>>();
        let next_cursor = if public_keys.len() > limit {
            public_keys.pop();
            public_keys.last().cloned()
        } else {
            None
        };
        Ok(GraphConnections {
            public_keys,
            limited: limited || next_cursor.is_some(),
            next_cursor,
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
                    graph.relationship(&read, target, viewer)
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
                        target,
                        direction,
                        limit as usize,
                        after.as_deref(),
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
            let viewer = parse_account(&session.account)?;
            session
                .with_store(&operation, |store| {
                    let (_, graph) = read_graph(
                        store,
                        viewer,
                        session.options.allow_loopback_relay,
                        &operation,
                    )?;
                    Ok(DiscoveryCandidates {
                        candidates: graph.discover.candidates.clone(),
                        frontier_truncated: graph.discover.frontier_truncated,
                    })
                })
                .await
        })
        .await
    }
}
