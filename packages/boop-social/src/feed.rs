use std::collections::{BTreeMap, BTreeSet};
use std::ops::ControlFlow;

use nostr::prelude::{Coordinate, Event, EventId, Filter, Kind, PublicKey, Timestamp};
use nostrdb::Note;

use crate::host::parse_account;
use crate::presentation::{ReadView, event_from_note, native_filter};
use crate::protocol;
use crate::runtime::Operation;
use crate::storage::public_error;
use crate::{SocialError, relay};

const POST_KINDS: &[u16] = &[1, 6, 16, 20, 21, 22, 1068, 1111, 30023];
const LOCAL_AUTHORS: usize = 12;
const MAX_LIST_ENTRIES: usize = 128;
const NDB_SEARCH_LIMIT: usize = 128;

#[derive(Clone, Debug, uniffi::Enum)]
pub enum FeedSource {
    Following,
    Profile { public_key: String },
    Discover,
    FollowSet { coordinate: String },
    Hashtag { hashtag: String },
    Bookmarks { identifier: Option<String> },
    Relay { url: String },
    Search { query: String },
}

pub(crate) enum Source {
    Following,
    Profile(PublicKey),
    Discover,
    FollowSet(Coordinate),
    Hashtag(String),
    Bookmarks(Coordinate),
    Relay(String),
    Search(String),
}

pub(crate) struct FeedQuery {
    pub(crate) filters: Vec<Filter>,
    pub(crate) authority: Option<Filter>,
    pub(crate) network: FeedNetwork,
    pub(crate) next_expiration: Option<jiff::Timestamp>,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) enum FeedNetwork {
    Configured,
    Discovery,
    Selected(String),
    Local,
    PublicReferences,
}

impl Source {
    pub(crate) fn parse(
        source: FeedSource,
        viewer: PublicKey,
        loopback: bool,
    ) -> Result<Self, SocialError> {
        let text = |text: String, max| {
            let text = text.trim();
            if text.is_empty()
                || text.len() > max
                || text.chars().any(char::is_control)
                || crate::content::contains_secret_identifier(text)
            {
                Err(SocialError::InvalidConfiguration)
            } else {
                Ok(text.to_owned())
            }
        };
        Ok(match source {
            FeedSource::Following => Self::Following,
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
            FeedSource::Hashtag { hashtag } => {
                let hashtag = text(hashtag.trim_start_matches('#').to_lowercase(), 100)?;
                if hashtag.chars().any(char::is_whitespace) {
                    return Err(SocialError::InvalidConfiguration);
                }
                Self::Hashtag(hashtag)
            }
            FeedSource::Bookmarks { identifier } => {
                let kind = Kind::from(if identifier.is_some() { 30003 } else { 10003 });
                let identifier = identifier.unwrap_or_default();
                if identifier.len() > 180
                    || identifier.contains('\0')
                    || crate::content::contains_secret_identifier(&identifier)
                {
                    return Err(SocialError::InvalidConfiguration);
                }
                Self::Bookmarks(Coordinate::new(kind, viewer).identifier(identifier))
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
            FeedSource::Search { query } => Self::Search(text(query, 128)?),
        })
    }

    pub(crate) fn query(
        &self,
        read: &ReadView<'_>,
        viewer: PublicKey,
    ) -> Result<FeedQuery, SocialError> {
        let base = || Filter::new().kinds(POST_KINDS.iter().copied().map(Kind::from));
        let mut authority = None;
        let mut network = FeedNetwork::Configured;
        let mut next_expiration = None;
        let now = crate::time::to_nostr(crate::time::now());
        let mut list = |address: &Coordinate| -> Result<Option<Event>, SocialError> {
            let event = read
                .latest(address)?
                .filter(|event| !event.is_expired_at(now));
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
                let filter = protocol::replacement_filter(address);
                let mut authors = BTreeSet::new();
                if matches!(self, Self::Following) {
                    authors.insert(viewer);
                }
                if let Some(event) = list(address)? {
                    authors.extend(
                        event
                            .tags
                            .public_keys()
                            .filter(|key| key.xonly().is_ok())
                            .take(MAX_LIST_ENTRIES),
                    );
                }
                authority = Some(filter);
                let authors: Vec<_> = authors.into_iter().collect();
                authors
                    .chunks(LOCAL_AUTHORS)
                    .map(|keys| base().authors(keys.iter().copied()))
                    .collect()
            }
            Self::Profile(key) => vec![base().author(*key)],
            Self::Discover => {
                network = FeedNetwork::Discovery;
                vec![base()]
            }
            Self::Hashtag(hashtag) => vec![base().hashtag(hashtag.clone())],
            Self::Bookmarks(address) => {
                let filter = protocol::replacement_filter(address);
                let mut filters = Vec::new();
                if let Some(list) = list(address)? {
                    let ids: BTreeSet<_> = list.tags.event_ids().take(MAX_LIST_ENTRIES).collect();
                    if !ids.is_empty() {
                        filters.push(base().ids(ids));
                    }
                    let addresses: BTreeSet<_> = list
                        .tags
                        .iter()
                        .filter_map(|tag| {
                            let [name, value, ..] = tag.as_slice() else {
                                return None;
                            };
                            if name != "a" {
                                return None;
                            }
                            let address = Coordinate::parse(value).ok()?;
                            (address.kind.is_addressable()
                                && POST_KINDS.contains(&address.kind.as_u16())
                                && address.public_key.xonly().is_ok()
                                && address.identifier.len() <= 180
                                && !crate::content::contains_secret_identifier(&address.identifier))
                            .then_some(address)
                        })
                        .collect();
                    for address in addresses {
                        if let Some(event) = read.latest(&address)? {
                            filters.push(base().id(event.id));
                        } else {
                            filters.push(protocol::replacement_filter(&address));
                        }
                    }
                }
                authority = Some(filter);
                network = FeedNetwork::PublicReferences;
                filters
            }
            Self::Relay(url) => {
                network = FeedNetwork::Selected(url.clone());
                vec![base()]
            }
            Self::Search(query) => {
                network = FeedNetwork::Local;
                vec![base().search(query.clone())]
            }
        };
        Ok(FeedQuery {
            filters,
            authority,
            network,
            next_expiration,
        })
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord)]
pub(crate) struct Key {
    pub(crate) time: u64,
    pub(crate) id: EventId,
}

pub(crate) struct Page {
    pub(crate) rows: Vec<(Key, Event)>,
    pub(crate) search_limited: bool,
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
    pub(crate) fn page(
        &self,
        read: &ReadView<'_>,
        operation: &Operation,
        upper: Option<Key>,
        lower: Option<Key>,
        count: usize,
        nearest_lower: bool,
    ) -> Result<Page, SocialError> {
        let mut chosen: BTreeMap<Key, Note<'_>> = BTreeMap::new();
        let mut heads = BTreeMap::new();
        let mut scanned = 0usize;
        let mut search_limited = false;
        for filter in &self.filters {
            let mut filter = filter.clone();
            if let Some(upper) = upper {
                filter = filter.until(Timestamp::from_secs(upper.time));
            }
            if let Some(lower) = lower {
                filter = filter.since(Timestamp::from_secs(lower.time));
            }
            let time_ordered = filter.ids.is_none() && filter.search.is_none();
            let before = scanned;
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
                    scanned += 1;
                    if scanned.is_multiple_of(64)
                        && let Err(error) = operation.check()
                    {
                        return ControlFlow::Break(Err(error));
                    }
                    let key = Key::from_note(&note);
                    if upper.is_some_and(|upper| key > upper)
                        || lower.is_some_and(|lower| key <= lower)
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
                    if Kind::from(note.kind() as u16).is_addressable() {
                        let head = (|| {
                            let event = event_from_note(&note)?;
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
                    chosen.insert(key, note);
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
            search_limited |= filter.search.is_some() && scanned - before >= NDB_SEARCH_LIMIT;
        }
        let rows = chosen
            .into_iter()
            .rev()
            .map(|(key, note)| event_from_note(&note).map(|event| (key, event)))
            .collect::<Result<_, _>>()?;
        Ok(Page {
            rows,
            search_limited,
        })
    }
}
