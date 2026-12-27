use std::collections::{BTreeMap, BTreeSet};
use std::ops::ControlFlow;

use nostr::prelude::{
    Coordinate, Event, EventId, Filter, Kind, MatchEventOptions, PublicKey, Tag, Timestamp,
};
use nostrdb::Note;

use crate::host::parse_account;
use crate::presentation::{
    POST_KINDS, ReadView, Target, reaction_label, reaction_target, resolution_filters,
};
use crate::protocol;
use crate::recommend;
use crate::runtime::Operation;
use crate::storage::{event_from_note, native_filter, public_error};
use crate::{SocialError, relay};

const LOCAL_AUTHORS: usize = 12;
const REFERENCE_BATCH: usize = 48;

#[derive(Clone, Debug, uniffi::Enum, serde::Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum FeedSource {
    Following,
    Liked,
    Profile { public_key: String },
    Discover,
    FollowSet { coordinate: String },
    Hashtag { hashtag: String },
    Community { coordinate: String },
    Bookmarks { identifier: Option<String> },
    PrivateBookmarks { identifier: Option<String> },
    Relay { url: String },
}

pub(crate) enum Source {
    Following,
    Liked,
    Profile(PublicKey),
    Discover,
    FollowSet(Coordinate),
    Hashtag(String),
    Community(Coordinate),
    Bookmarks(Coordinate),
    PrivateBookmarks(Coordinate),
    Relay(String),
}

pub(crate) struct FeedQuery {
    pub(crate) filters: Vec<Filter>,
    pub(crate) network_filters: Vec<Filter>,
    pub(crate) revalidate_cached_rows: bool,
    top_level_only: bool,
    pub(crate) has_private_members: bool,
    pub(crate) authority: Option<Filter>,
    pub(crate) graph_inputs: Vec<Filter>,
    pub(crate) network: FeedNetwork,
    pub(crate) next_expiration: Option<jiff::Timestamp>,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) enum FeedNetwork {
    Configured,
    Selected(String),
    Local,
    PublicReferences,
    Discovery,
}

impl Source {
    pub(crate) fn parse(
        source: FeedSource,
        viewer: PublicKey,
        loopback: bool,
    ) -> Result<Self, SocialError> {
        let bookmark_coordinate = |identifier: Option<String>| {
            let kind = Kind::from(if identifier.is_some() { 30003 } else { 10003 });
            let identifier = identifier.unwrap_or_default();
            if identifier.len() > 180
                || identifier.contains('\0')
                || crate::content::contains_secret_identifier(&identifier)
            {
                return Err(SocialError::InvalidConfiguration);
            }
            Ok(Coordinate::new(kind, viewer).identifier(identifier))
        };
        Ok(match source {
            FeedSource::Following => Self::Following,
            FeedSource::Liked => Self::Liked,
            FeedSource::Profile { public_key } => Self::Profile(parse_account(&public_key)?),
            FeedSource::Discover => Self::Discover,
            FeedSource::FollowSet { coordinate } => {
                let address = Coordinate::parse(&coordinate)
                    .map_err(|_| SocialError::InvalidConfiguration)?;
                if address.kind.as_u16() != 30000
                    || address.identifier.len() > 180
                    || crate::content::contains_secret_identifier(&address.identifier)
                {
                    return Err(SocialError::InvalidConfiguration);
                }
                address
                    .public_key
                    .xonly()
                    .map_err(|_| SocialError::InvalidAccount)?;
                Self::FollowSet(address)
            }
            FeedSource::Hashtag { hashtag } => Self::Hashtag(
                crate::content::normalize_hashtag(&hashtag)
                    .ok_or(SocialError::InvalidConfiguration)?,
            ),
            FeedSource::Community { coordinate } => Self::Community(
                crate::recommend::community_coordinate(&coordinate)
                    .ok_or(SocialError::InvalidConfiguration)?,
            ),
            FeedSource::Bookmarks { identifier } => {
                Self::Bookmarks(bookmark_coordinate(identifier)?)
            }
            FeedSource::PrivateBookmarks { identifier } => {
                Self::PrivateBookmarks(bookmark_coordinate(identifier)?)
            }
            FeedSource::Relay { url } => {
                if crate::content::contains_secret_identifier(&url) {
                    return Err(SocialError::UnsafeRelay);
                }
                let url = relay::canonical_url(&url, loopback)?;
                if url.len() > 232 {
                    return Err(SocialError::UnsafeRelay);
                }
                Self::Relay(url)
            }
        })
    }

    pub(crate) fn query(
        &self,
        read: &ReadView<'_>,
        viewer: PublicKey,
        discover: Option<&crate::graph::Discover>,
        operation: &Operation,
    ) -> Result<FeedQuery, SocialError> {
        let base = || Filter::new().kinds(POST_KINDS.iter().copied().map(Kind::from));
        let mut authority = None;
        let mut graph_inputs = Vec::new();
        let mut network = FeedNetwork::Configured;
        let mut next_expiration = None;
        let mut network_filters = None;
        let mut has_private_members = false;
        let now = crate::time::to_nostr(crate::time::now());
        let mut list = |address: &Coordinate, private| -> Result<Option<Event>, SocialError> {
            let event = if private {
                read.private_list_head(address)?
            } else {
                read.latest(address)?
            }
            .filter(|event| !event.is_expired_at(now));
            if let Some(event) = event.as_ref()
                && read.withdrawals(&[event])?.contains(&event.id)
            {
                return Ok(None);
            }
            next_expiration = event
                .as_ref()
                .and_then(|event| crate::time::expiration_cutoff(event.tags.expiration(), now));
            Ok(event)
        };
        let filters = match self {
            Self::Following | Self::FollowSet(_) => {
                let follows = Coordinate::new(Kind::ContactList, viewer);
                let address = match self {
                    Self::FollowSet(address) => address,
                    _ => &follows,
                };
                let private_follow_set =
                    matches!(self, Self::FollowSet(_)) && address.public_key == viewer;
                if !private_follow_set {
                    authority = Some(protocol::replacement_filter(address));
                }
                let mut authors = BTreeSet::new();
                let mut public_authors = BTreeSet::new();
                if matches!(self, Self::Following) {
                    authors.insert(viewer);
                    public_authors.insert(viewer);
                }
                if let Some(event) = list(address, private_follow_set)? {
                    let private_tags = if private_follow_set {
                        Some(
                            read.private_list(address, event.id)
                                .ok_or(SocialError::IdentityUnavailable)?,
                        )
                    } else {
                        None
                    };
                    let (listed_public, listed_private) = follow_set_authors(&event, private_tags);
                    has_private_members = !listed_private.is_empty();
                    authors.extend(listed_public.iter().copied());
                    authors.extend(listed_private);
                    public_authors.extend(listed_public);
                }
                let public_filters = author_filters(public_authors, &base);
                let all_filters = author_filters(authors, &base);
                network_filters = Some(public_filters);
                all_filters
            }
            Self::Profile(key) => vec![base().author(*key)],
            Self::Liked => {
                let targets = liked_targets(read, viewer, operation, now, &mut next_expiration)?;
                resolution_filters(&targets)
                    .into_iter()
                    .map(|filter| {
                        if filter.ids.is_some() {
                            filter.kinds(POST_KINDS.iter().copied().map(Kind::from))
                        } else {
                            filter
                        }
                    })
                    .collect()
            }
            Self::Discover => {
                let discover = discover.ok_or(SocialError::Runtime)?;
                graph_inputs.clone_from(&discover.inputs);
                next_expiration = discover.next_expiration;
                network = FeedNetwork::Discovery;
                network_filters = Some(
                    discover
                        .authors
                        .chunks(LOCAL_AUTHORS)
                        .map(|keys| crate::recommend::post_filter().authors(keys.iter().copied()))
                        .collect(),
                );
                vec![crate::recommend::post_filter()]
            }
            Self::Hashtag(hashtag) => vec![base().hashtag(hashtag.clone())],
            Self::Community(address) => vec![base().custom_tag(
                nostr::prelude::SingleLetterTag::try_from('a').expect("letter a"),
                address.to_string(),
            )],
            Self::Bookmarks(address) => {
                let list = list(address, false)?;
                authority = Some(protocol::replacement_filter(address));
                network = FeedNetwork::PublicReferences;
                bookmark_filters(read, list.iter().flat_map(|list| list.tags.iter()), base)?
            }
            Self::PrivateBookmarks(address) => {
                network = FeedNetwork::Local;
                if let Some(head) = list(address, true)? {
                    let tags = read
                        .private_list(address, head.id)
                        .ok_or(SocialError::IdentityUnavailable)?;
                    bookmark_filters(read, tags.iter(), base)?
                } else {
                    Vec::new()
                }
            }
            Self::Relay(url) => {
                network = FeedNetwork::Selected(url.clone());
                vec![base()]
            }
        };
        let mut network_filters = network_filters.unwrap_or_else(|| filters.clone());
        if matches!(self, Self::Liked) {
            // A fresh device must learn about unlikes together with reactions.
            network_filters.push(
                Filter::new()
                    .author(viewer)
                    .kinds([Kind::Reaction, Kind::EventDeletion]),
            );
        }
        if matches!(self, Self::Following | Self::FollowSet(_)) {
            network = if network_filters.is_empty() && authority.is_none() {
                FeedNetwork::Local
            } else {
                FeedNetwork::Configured
            };
        }
        Ok(FeedQuery {
            filters,
            network_filters,
            revalidate_cached_rows: matches!(self, Self::Liked),
            // Explicitly saved/liked replies must still be reachable. Ordinary timelines
            // count only top-level events, including posts addressed to a community.
            top_level_only: matches!(
                self,
                Self::Following
                    | Self::FollowSet(_)
                    | Self::Profile(_)
                    | Self::Hashtag(_)
                    | Self::Community(_)
                    | Self::Relay(_)
            ),
            has_private_members,
            authority,
            graph_inputs,
            network,
            next_expiration,
        })
    }
}

fn liked_targets(
    read: &ReadView<'_>,
    viewer: PublicKey,
    operation: &Operation,
    now: Timestamp,
    next_expiration: &mut Option<jiff::Timestamp>,
) -> Result<BTreeSet<Target>, SocialError> {
    let native = native_filter(&Filter::new().kind(Kind::Reaction).author(viewer))?;
    let mut targets = BTreeSet::new();
    // Keep only the target IDs across batches. Resolve deletions in the same
    // read transaction as reactions, without retaining all signed events.
    let mut collect = |batch: &mut Vec<Event>| -> Result<(), SocialError> {
        operation.check()?;
        let withdrawn = read.withdrawals(&batch.iter().collect::<Vec<_>>())?;
        for event in batch.drain(..) {
            if withdrawn.contains(&event.id) {
                continue;
            }
            let Some(target) = reaction_target(&event) else {
                continue;
            };
            match &target {
                Target::Event(_) => {}
                Target::Address(address) if POST_KINDS.contains(&address.kind.as_u16()) => {}
                _ => continue,
            }
            targets.insert(target);
            if let Some(expiration) = crate::time::expiration_cutoff(event.tags.expiration(), now) {
                *next_expiration =
                    Some(next_expiration.map_or(expiration, |old| old.min(expiration)));
            }
        }
        Ok(())
    };
    let mut batch = Vec::with_capacity(REFERENCE_BATCH);
    let mut scanned = 0usize;
    read.db
        .try_fold(&read.transaction, &[native], Ok(()), |_, note| {
            scanned += 1;
            if scanned.is_multiple_of(64)
                && let Err(error) = operation.check()
            {
                return ControlFlow::Break(Err(error));
            }
            let event = match event_from_note(&note) {
                Ok(event) => event,
                Err(error) => return ControlFlow::Break(Err(error)),
            };
            if event.pubkey == viewer
                && event.kind == Kind::Reaction
                && !event.is_expired_at(now)
                && reaction_label(&event).is_some_and(|label| label.text == "❤️")
            {
                batch.push(event);
                if batch.len() == REFERENCE_BATCH
                    && let Err(error) = collect(&mut batch)
                {
                    return ControlFlow::Break(Err(error));
                }
            }
            ControlFlow::Continue(Ok(()))
        })
        .map_err(public_error)??;
    if !batch.is_empty() {
        collect(&mut batch)?;
    }
    Ok(targets)
}

fn follow_set_authors(
    event: &Event,
    private_tags: Option<&[Tag]>,
) -> (BTreeSet<PublicKey>, BTreeSet<PublicKey>) {
    let public = event
        .tags
        .public_keys()
        .filter(|key| key.xonly().is_ok())
        .collect();
    let private = private_tags
        .into_iter()
        .flatten()
        .filter_map(|tag| {
            crate::lists::ListEntry::from_tag(tag, crate::lists::ListKind::FollowSet).and_then(
                |entry| match entry {
                    crate::lists::ListEntry::Author { public_key } => {
                        parse_account(&public_key).ok()
                    }
                    _ => None,
                },
            )
        })
        .collect();
    (public, private)
}

fn author_filters(authors: BTreeSet<PublicKey>, base: &impl Fn() -> Filter) -> Vec<Filter> {
    authors
        .into_iter()
        .collect::<Vec<_>>()
        .chunks(LOCAL_AUTHORS)
        .map(|keys| base().authors(keys.iter().copied()))
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    use nostr::prelude::{EventBuilder, FinalizeEvent, Keys};

    #[tokio::test]
    async fn discover_scan_pages_past_an_ineligible_prefix() {
        let directory = tempfile::tempdir().unwrap();
        let viewer = Keys::generate();
        let other = Keys::generate();
        let store = crate::storage::AccountStore::open(
            directory.path(),
            &viewer.public_key().to_hex(),
            zeroize::Zeroizing::new(vec![42; 32]),
            16,
        )
        .unwrap();
        let public = store.public().unwrap();
        let mut commits = public
            .db
            .subscribe(&[nostrdb::Filter::new().build()])
            .unwrap()
            .stream(&public.db)
            .notes_per_await(1);
        let post = |index, author: &Keys| {
            EventBuilder::new(
                Kind::TextNote,
                format!("An older discussion about restoring radios {index}"),
            )
            .custom_created_at(Timestamp::from_secs(10_000 + index as u64))
            .finalize(author)
            .unwrap()
        };
        let eligible = post(0, &viewer);
        public.enqueue(&eligible).unwrap();
        for index in 1..=recommend::SCAN_LIMIT + 1 {
            public.enqueue(&post(index, &other)).unwrap();
        }
        tokio::time::timeout(std::time::Duration::from_secs(10), async {
            for _ in 0..recommend::SCAN_LIMIT + 2 {
                futures::StreamExt::next(&mut commits).await.unwrap();
            }
        })
        .await
        .unwrap();
        let read = store.read_view().unwrap();
        let query = FeedQuery {
            filters: vec![recommend::post_filter()],
            network_filters: Vec::new(),
            revalidate_cached_rows: false,
            top_level_only: false,
            has_private_members: false,
            authority: None,
            graph_inputs: Vec::new(),
            network: FeedNetwork::Discovery,
            next_expiration: None,
        };
        let operation = Operation::background(&tokio_util::sync::CancellationToken::new(), None);
        let mut cursor = None;
        assert!(
            query
                .scan_page(
                    &read,
                    &operation,
                    PageSelection::Before(None),
                    recommend::SAMPLE_LIMIT,
                    &BTreeSet::new(),
                    &mut cursor,
                )
                .unwrap()
                .is_empty()
        );
        assert!(cursor.is_some());
        let older = query
            .page(
                &read,
                &operation,
                PageSelection::Before(cursor),
                recommend::SAMPLE_LIMIT,
            )
            .unwrap();
        assert_eq!(
            older.iter().map(|(key, _)| key.id).collect::<Vec<_>>(),
            vec![eligible.id]
        );
    }

    #[test]
    fn private_follow_members_stay_out_of_network_filters() {
        let public_member = Keys::generate().public_key();
        let private_member = Keys::generate().public_key();
        let owner = Keys::generate();
        let event = EventBuilder::new(Kind::from(30000), "")
            .tag(Tag::public_key(public_member))
            .finalize(&owner)
            .unwrap();
        let private_tags = [crate::lists::ListEntry::Author {
            public_key: private_member.to_hex(),
        }
        .tag(crate::lists::ListKind::FollowSet)
        .unwrap()];
        let (public, private) = follow_set_authors(&event, Some(&private_tags));
        let all = public.union(&private).copied().collect();
        let base = || Filter::new().kind(Kind::TextNote);
        let local_filters = author_filters(all, &base);
        let network_filters = author_filters(public, &base);

        let all_local = local_filters
            .iter()
            .flat_map(|filter| filter.authors.iter().flatten())
            .copied()
            .collect::<BTreeSet<_>>();
        let all_network = network_filters
            .iter()
            .flat_map(|filter| filter.authors.iter().flatten())
            .copied()
            .collect::<BTreeSet<_>>();
        assert!(all_local.contains(&public_member));
        assert!(all_local.contains(&private_member));
        assert!(all_network.contains(&public_member));
        assert!(!all_network.contains(&private_member));
    }
}

fn bookmark_filters<'a>(
    read: &ReadView<'_>,
    tags: impl Iterator<Item = &'a Tag>,
    base: impl Fn() -> Filter,
) -> Result<Vec<Filter>, SocialError> {
    let mut ids = BTreeSet::new();
    let mut addresses = BTreeSet::new();
    for tag in tags {
        let [name, value, ..] = tag.as_slice() else {
            continue;
        };
        match name.as_str() {
            "e" => ids.extend(EventId::from_hex(value).ok()),
            "a" => {
                let Ok(address) = Coordinate::parse(value) else {
                    continue;
                };
                if address.kind.is_addressable()
                    && POST_KINDS.contains(&address.kind.as_u16())
                    && address.public_key.xonly().is_ok()
                    && address.identifier.len() <= 180
                    && !crate::content::contains_secret_identifier(&address.identifier)
                {
                    addresses.insert(address);
                }
            }
            _ => {}
        }
    }
    let addresses: Vec<_> = addresses.into_iter().collect();
    let latest = read.latest_many(&addresses)?;
    let mut filters = Vec::new();
    for address in addresses {
        if let Some(event) = latest.get(&address) {
            ids.insert(event.id);
        } else {
            filters.push(protocol::replacement_filter(&address));
        }
    }
    // NostrDB packs filter IDs into its bounded scratch buffer.
    filters.extend(
        ids.into_iter()
            .collect::<Vec<_>>()
            .chunks(REFERENCE_BATCH)
            .map(|ids| base().ids(ids.iter().copied())),
    );
    Ok(filters)
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord)]
pub(crate) struct Key {
    pub(crate) time: u64,
    pub(crate) id: EventId,
}

pub(crate) struct PendingPage {
    pub(crate) newest: Option<(Key, Event)>,
    pub(crate) matching: usize,
    pub(crate) more: bool,
}

#[derive(Clone, Copy)]
pub(crate) enum PageSelection<'a> {
    Before(Option<Key>),
    After(Key, bool),
    DiscoverSample,
    DiscoverActivity,
    DiscoverCircle,
    DiscoverAge { since: Timestamp, until: Timestamp },
    DiscoverLocal(&'a [Filter]),
}

impl Key {
    fn from_note(note: &Note<'_>) -> Self {
        Self {
            time: note.created_at(),
            id: EventId::from_byte_array(*note.id()),
        }
    }
}

impl FeedQuery {
    pub(crate) fn pending(
        &self,
        read: &ReadView<'_>,
        operation: &Operation,
        limit: usize,
        reveal: bool,
    ) -> Result<PendingPage, SocialError> {
        self.pending_excluding(read, operation, limit, reveal, &BTreeSet::new())
    }

    pub(crate) fn pending_excluding(
        &self,
        read: &ReadView<'_>,
        operation: &Operation,
        limit: usize,
        reveal: bool,
        excluded: &BTreeSet<EventId>,
    ) -> Result<PendingPage, SocialError> {
        let (notes, indexed) = read.recent_pending_posts();
        let mut pending = PendingPage {
            newest: None,
            matching: 0,
            more: false,
        };
        let mut seen = BTreeSet::new();
        let mut discovery = Vec::new();
        let mut inspect = |note: &Note<'_>, time_ordered: bool| -> Result<bool, SocialError> {
            if reveal
                && time_ordered
                && pending
                    .newest
                    .as_ref()
                    .is_some_and(|(current, _)| note.created_at() < current.time)
            {
                return Ok(true);
            }
            if seen.contains(note.id())
                || excluded.contains(&EventId::from_byte_array(*note.id()))
                || !read.is_pending(note)
                || matches!(&self.network, FeedNetwork::Selected(url) if !note.relays(&read.transaction).any(|relay| relay == url))
            {
                return Ok(false);
            }
            let key = Key::from_note(note);
            if reveal
                && pending
                    .newest
                    .as_ref()
                    .is_some_and(|(current, _)| key <= *current)
            {
                return Ok(false);
            }
            let event = event_from_note(note)?;
            if event.is_expired()
                || !read.permits_post(&event)
                || (self.top_level_only && !recommend::top_level(&event))
                || (self.network == FeedNetwork::Discovery && !crate::recommend::candidate(&event))
                || !self
                    .filters
                    .iter()
                    .any(|filter| filter.match_event(&event, MatchEventOptions::default()))
            {
                return Ok(false);
            }
            if let Some(address) = event.coordinate()
                && read
                    .latest(&address)?
                    .is_none_or(|head| head.id != event.id)
            {
                return Ok(false);
            }
            if read.withdrawals(&[&event])?.contains(&event.id) {
                return Ok(false);
            }
            if self.network == FeedNetwork::Discovery {
                seen.insert(*note.id());
                discovery.push((key, event));
                return Ok(discovery.len() >= crate::recommend::SCAN_LIMIT);
            }
            if pending
                .newest
                .as_ref()
                .is_none_or(|(current, _)| key > *current)
            {
                pending.newest = Some((key, event));
            }
            if reveal {
                return Ok(false);
            }
            seen.insert(*note.id());
            if pending.matching == limit {
                pending.more = true;
                return Ok(true);
            }
            pending.matching += 1;
            Ok(false)
        };
        if indexed {
            let mut scanned = 0usize;
            for filter in &self.filters {
                let native = native_filter(filter)?;
                let native = if let FeedNetwork::Selected(url) = &self.network {
                    nostrdb::Filter::copy_from(&native)
                        .relays([url.as_str()])
                        .build()
                } else {
                    native
                };
                let capped = read
                    .db
                    .try_fold(&read.transaction, &[native], Ok(false), |_, note| {
                        scanned += 1;
                        let result = (|| {
                            if self.network == FeedNetwork::Discovery
                                && scanned > crate::recommend::SCAN_LIMIT
                            {
                                return Ok(true);
                            }
                            if scanned.is_multiple_of(64) {
                                operation.check()?;
                            }
                            inspect(&note, filter.ids.is_none())
                        })();
                        match result {
                            Ok(false) => ControlFlow::Continue(Ok(false)),
                            result => ControlFlow::Break(result),
                        }
                    })
                    .map_err(public_error)??;
                if capped && !reveal {
                    break;
                }
            }
        } else if !self.filters.is_empty() {
            for (index, note) in notes.chain(read.relay_arrival_notes()).enumerate() {
                if index.is_multiple_of(64) {
                    operation.check()?;
                }
                if inspect(&note?, false)? {
                    break;
                }
            }
        }
        if self.network == FeedNetwork::Discovery {
            crate::recommend::retain_eligible(read, &mut discovery, operation)?;
            pending.more = discovery.len() > limit;
            pending.matching = discovery.len().min(limit);
            pending.newest = discovery.into_iter().max_by_key(|(key, _)| *key);
        }
        Ok(pending)
    }

    pub(crate) fn page(
        &self,
        read: &ReadView<'_>,
        operation: &Operation,
        selection: PageSelection<'_>,
        count: usize,
    ) -> Result<Vec<(Key, Event)>, SocialError> {
        self.page_excluding(read, operation, selection, count, &BTreeSet::new())
    }

    pub(crate) fn page_excluding(
        &self,
        read: &ReadView<'_>,
        operation: &Operation,
        selection: PageSelection<'_>,
        count: usize,
        excluded: &BTreeSet<EventId>,
    ) -> Result<Vec<(Key, Event)>, SocialError> {
        self.scan_page(read, operation, selection, count, excluded, &mut None)
    }

    pub(crate) fn scan_page(
        &self,
        read: &ReadView<'_>,
        operation: &Operation,
        selection: PageSelection<'_>,
        count: usize,
        excluded: &BTreeSet<EventId>,
        continuation: &mut Option<Key>,
    ) -> Result<Vec<(Key, Event)>, SocialError> {
        if count == 0 {
            return Ok(Vec::new());
        }
        let (upper, lower, nearest_lower) = match selection {
            PageSelection::Before(upper) => (upper, None, false),
            PageSelection::After(lower, nearest) => (None, Some(lower), nearest),
            PageSelection::DiscoverSample
            | PageSelection::DiscoverActivity
            | PageSelection::DiscoverCircle
            | PageSelection::DiscoverAge { .. }
            | PageSelection::DiscoverLocal(_) => (None, None, false),
        };
        let sample = matches!(
            selection,
            PageSelection::DiscoverSample
                | PageSelection::DiscoverActivity
                | PageSelection::DiscoverCircle
                | PageSelection::DiscoverAge { .. }
                | PageSelection::DiscoverLocal(_)
        );
        let activity_filters;
        let filters: &[Filter] = if matches!(selection, PageSelection::DiscoverActivity) {
            let activity = recommend::activity_filter();
            let yesterday = crate::time::to_nostr(crate::time::shift(
                crate::time::now(),
                -jiff::SignedDuration::from_hours(24),
            ));
            let (recent, _) = read.read_related(std::slice::from_ref(&activity), 256)?;
            let (older, _) = read.read_related(&[activity.until(yesterday)], 256)?;
            let targets = recommend::activity_targets(
                recent
                    .iter()
                    .chain(&older)
                    .filter_map(recommend::activity_reference),
            );
            activity_filters = resolution_filters(&targets);
            &activity_filters
        } else if matches!(selection, PageSelection::DiscoverCircle) {
            &self.network_filters
        } else if let PageSelection::DiscoverLocal(filters) = selection {
            filters
        } else {
            &self.filters
        };
        let mut sampled_authors = BTreeMap::new();
        let mut chosen: BTreeMap<Key, Event> = BTreeMap::new();
        let mut heads = BTreeMap::new();
        let mut scanned = 0usize;
        let mut last_scanned = None;
        let scan_limit = if matches!(
            selection,
            PageSelection::DiscoverAge { .. } | PageSelection::DiscoverLocal(_)
        ) {
            128
        } else {
            crate::recommend::SCAN_LIMIT
        };
        for filter in filters {
            let mut filter = filter.clone();
            if let PageSelection::DiscoverAge { since, until } = selection {
                filter = filter.since(since).until(until);
            }
            if let Some(upper) = upper {
                filter = filter.until(Timestamp::from_secs(upper.time));
            }
            if let Some(lower) = lower {
                filter = filter.since(Timestamp::from_secs(lower.time));
            }
            let time_ordered = filter.ids.is_none();
            let native = native_filter(&filter)?;
            let native = if let FeedNetwork::Selected(url) = &self.network {
                nostrdb::Filter::copy_from(&native)
                    .relays([url.as_str()])
                    .build()
            } else {
                native
            };
            read.db
                .try_fold(&read.transaction, &[native], Ok(()), |_, note| {
                    let key = Key::from_note(&note);
                    if upper.is_some_and(|upper| key >= upper) {
                        return ControlFlow::Continue(Ok(()));
                    }
                    scanned += 1;
                    if self.network == FeedNetwork::Discovery && scanned > scan_limit {
                        *continuation = last_scanned;
                        return ControlFlow::Break(Ok(()));
                    }
                    last_scanned = Some(key);
                    if scanned.is_multiple_of(64)
                        && let Err(error) = operation.check()
                    {
                        return ControlFlow::Break(Err(error));
                    }
                    if !read.allows_history(&note)
                        || lower.is_some_and(|lower| key <= lower)
                        || excluded.contains(&key.id)
                        || chosen.contains_key(&key)
                    {
                        return ControlFlow::Continue(Ok(()));
                    }
                    if chosen.len() == count {
                        if nearest_lower
                            && chosen.last_key_value().is_some_and(|(end, _)| key >= *end)
                        {
                            return ControlFlow::Continue(Ok(()));
                        }
                        if !nearest_lower && let Some((end, _)) = chosen.first_key_value() {
                            if time_ordered && key.time < end.time {
                                return ControlFlow::Break(Ok(()));
                            }
                            if key <= *end {
                                return ControlFlow::Continue(Ok(()));
                            }
                        }
                    }
                    let event = match event_from_note(&note) {
                        Ok(event) => event,
                        Err(error) => return ControlFlow::Break(Err(error)),
                    };
                    let withdrawn = if self.revalidate_cached_rows {
                        match read.withdrawals(&[&event]) {
                            Ok(withdrawn) => withdrawn.contains(&event.id),
                            Err(error) => return ControlFlow::Break(Err(error)),
                        }
                    } else {
                        false
                    };
                    if !read.permits_post(&event)
                        || (self.top_level_only && !recommend::top_level(&event))
                        || (self.network == FeedNetwork::Discovery
                            && (event.is_expired() || !crate::recommend::candidate(&event)))
                        || withdrawn
                        || (self.revalidate_cached_rows && event.is_expired())
                    {
                        return ControlFlow::Continue(Ok(()));
                    }
                    if event.kind.is_addressable() {
                        let head = (|| {
                            let address = event.coordinate().ok_or(SocialError::PublicStorage)?;
                            if let Some(id) = heads.get(&address) {
                                return Ok(*id);
                            }
                            let id = read.latest(&address)?.map(|event| event.id);
                            if heads.len() < 256 {
                                heads.insert(address, id);
                            }
                            Ok(id)
                        })();
                        match head {
                            Ok(Some(id)) if id == key.id => {}
                            Ok(_) => return ControlFlow::Continue(Ok(())),
                            Err(error) => return ControlFlow::Break(Err(error)),
                        }
                    }
                    if self.network == FeedNetwork::Discovery {
                        match recommend::eligible(read, &event) {
                            Ok(true) => {}
                            Ok(false) => return ControlFlow::Continue(Ok(())),
                            Err(error) => return ControlFlow::Break(Err(error)),
                        }
                    }
                    if sample {
                        let observed = sampled_authors.entry(event.pubkey).or_insert(0);
                        if *observed == 6 {
                            return ControlFlow::Continue(Ok(()));
                        }
                        *observed += 1;
                    }
                    chosen.insert(key, event);
                    if chosen.len() > count {
                        if nearest_lower {
                            chosen.pop_last();
                        } else {
                            chosen.pop_first();
                        }
                    }
                    ControlFlow::Continue(Ok(()))
                })
                .map_err(public_error)??;
        }
        let mut chosen: Vec<_> = chosen.into_iter().rev().collect();
        if chosen.len() == count && matches!(selection, PageSelection::Before(_)) {
            *continuation = chosen.last().map(|(key, _)| *key);
        }
        if self.network == FeedNetwork::Discovery {
            let withdrawn =
                read.withdrawals(&chosen.iter().map(|(_, event)| event).collect::<Vec<_>>())?;
            chosen.retain(|(_, event)| !withdrawn.contains(&event.id) && !event.is_expired());
        }
        Ok(chosen)
    }
}
