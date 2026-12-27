use std::cell::RefCell;
use std::cmp::Reverse;
use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet};
use std::ops::ControlFlow;

use nostr::nips::nip01::Nip01Tag;
use nostr::nips::nip10::{Marker, Nip10Tag};
use nostr::nips::nip18::Nip18Tag;
use nostr::nips::nip22::{self, CommentTarget, Nip22Tag};
use nostr::nips::nip30::Nip30Tag;
use nostr::nips::nip73::ExternalContentId;
use nostr::prelude::{
    Coordinate, Event, EventId, Filter, Kind, MatchEventOptions, Metadata, PublicKey, RelayUrl,
    SingleLetterTag, Tag, Timestamp,
};
use nostrdb::{Ndb, Note, Transaction};
use rusqlite::Connection;

use crate::content::{self, ContentDocument, ContentNode};
use crate::media::{self, MediaAttachment};
use crate::storage::{event_from_note, native_filter, read_event};
use crate::{DiscoverEngagement, PublicationState, SocialError, protocol, publication, relay};

const FILTER_BATCH: usize = 48;
const REPLACEMENT_LIMIT: i32 = 4097;
const RELATED_LIMIT: usize = 512;
const DISCOVER_ENGAGEMENT_PER_POST: usize = 64;
const MAX_REFERENCE_LOOKUPS: usize = 192;
const MAX_HINTS: usize = 8;
pub(crate) const MAX_TAG_INDEX_BYTES: usize = 246;
pub(crate) const POST_KINDS: &[u16] = &[1, 6, 16, 20, 21, 22, 1068, 1111, 30023, 34235, 34236];

#[derive(Clone, Debug, PartialEq, Eq, serde::Serialize, serde::Deserialize, uniffi::Enum)]
pub enum ContentTarget {
    Event { id: String },
    Address { coordinate: String },
    External { identifier: String },
}

#[derive(Clone, Debug, PartialEq, Eq, uniffi::Record, serde::Serialize)]
pub struct ProfileSummary {
    pub public_key: String,
    pub metadata_event_id: Option<String>,
    pub name: Option<String>,
    pub display_name: Option<String>,
    pub about: Option<String>,
    pub picture: Option<String>,
    pub banner: Option<String>,
    pub website: Option<String>,
    /// The author's claim. This field does not indicate independent verification.
    pub nip05: Option<String>,
    pub media: Vec<MediaAttachment>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, uniffi::Enum, serde::Serialize)]
#[serde(rename_all = "snake_case")]
pub enum PostVisibility {
    Visible,
    Sensitive,
    Expired,
    Withdrawn,
    Muted,
    Superseded,
    Blocked,
    Hidden,
    Filtered,
    /// The requested social-distance policy cannot be evaluated from locally observed lists.
    DistanceUnavailable,
    ModerationUnavailable,
}

impl PostVisibility {
    pub(crate) fn visible(self) -> bool {
        matches!(self, Self::Visible | Self::Sensitive)
    }
}

#[derive(Clone, Debug, PartialEq, Eq, uniffi::Record, serde::Serialize)]
pub struct AuthorRelationship {
    pub is_self: bool,
    pub follows: Option<bool>,
    pub follows_you: Option<bool>,
    pub muted: bool,
    pub social_distance: Option<u8>,
}

#[derive(Clone, Debug, PartialEq, Eq, PartialOrd, Ord, Hash, uniffi::Record, serde::Serialize)]
pub struct ReactionLabel {
    pub text: String,
    pub emoji_url: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Eq, uniffi::Record, serde::Serialize)]
pub struct ReactionSummary {
    pub reaction: ReactionLabel,
    pub known_count: u32,
}

#[derive(Clone, Debug, Default, PartialEq, Eq, uniffi::Record, serde::Serialize)]
pub struct EngagementSummary {
    pub known_replies: u32,
    pub known_reposts: u32,
    pub known_quotes: u32,
    pub reactions: Vec<ReactionSummary>,
    pub your_reactions: Vec<ReactionLabel>,
    pub your_repost: bool,
    pub scan_limited: bool,
}

#[derive(Clone, Copy, Default)]
pub(crate) struct RecommendationEngagement {
    score: f64,
    personalized_score: f64,
    pub(crate) popularity: u64,
    pub(crate) likes: u32,
    pub(crate) replies: u32,
    pub(crate) latest: u64,
    next_expiration: Option<jiff::Timestamp>,
}

impl RecommendationEngagement {
    pub(crate) fn score(self, personalize: bool) -> f64 {
        if personalize {
            self.personalized_score
        } else {
            self.score
        }
    }

    fn include_in(self, summary: &mut EngagementSummary) {
        summary.known_replies = summary.known_replies.max(self.replies);
        if self.likes == 0 {
            return;
        }
        let heart = ReactionLabel {
            text: "❤️".to_owned(),
            emoji_url: None,
        };
        match summary
            .reactions
            .binary_search_by(|item| item.reaction.cmp(&heart))
        {
            Ok(index) => {
                let reaction = &mut summary.reactions[index];
                reaction.known_count = reaction.known_count.max(self.likes);
            }
            Err(index) => summary.reactions.insert(
                index,
                ReactionSummary {
                    reaction: heart,
                    known_count: self.likes,
                },
            ),
        }
    }
}

#[derive(Clone, Debug, PartialEq, Eq, uniffi::Record, serde::Serialize)]
pub struct PostPreview {
    pub id: String,
    pub kind: PostKind,
    pub author: ProfileSummary,
    pub created_at: u64,
    pub expires_at: Option<u64>,
    pub title: Option<String>,
    pub excerpt: Option<String>,
    pub visibility: PostVisibility,
}

#[derive(Clone, Debug, PartialEq, Eq, uniffi::Record, serde::Serialize)]
pub struct ContentReference {
    pub target: ContentTarget,
    pub preview: Option<PostPreview>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub preview_attachment: Option<MediaAttachment>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, uniffi::Enum, serde::Serialize)]
#[serde(rename_all = "snake_case")]
pub enum PostKind {
    Note,
    Picture,
    Video,
    Article,
    Comment,
    Repost,
    Poll,
}

impl PostKind {
    fn from_nostr(kind: Kind) -> Option<Self> {
        Some(match kind.as_u16() {
            1 => Self::Note,
            20 => Self::Picture,
            21 | 22 | 34235 | 34236 => Self::Video,
            30023 => Self::Article,
            1111 => Self::Comment,
            6 | 16 => Self::Repost,
            1068 => Self::Poll,
            _ => return None,
        })
    }
}

#[derive(Clone, Debug, PartialEq, Eq, uniffi::Record, serde::Serialize)]
pub struct PostView {
    pub id: String,
    pub coordinate: Option<String>,
    pub kind: PostKind,
    pub author: ProfileSummary,
    pub created_at: u64,
    pub expires_at: Option<u64>,
    pub title: Option<String>,
    pub summary: Option<String>,
    pub topics: Vec<String>,
    pub content_warning: Option<String>,
    pub content: Option<ContentDocument>,
    pub attachments: Vec<MediaAttachment>,
    pub mentions: Vec<ProfileSummary>,
    pub references: Vec<ContentReference>,
    pub reply_to: Option<ContentReference>,
    pub thread_root: Option<ContentTarget>,
    pub quote: Option<ContentReference>,
    pub repost: Option<ContentReference>,
    pub engagement: EngagementSummary,
    pub poll: Option<crate::PollView>,
    pub relationship: AuthorRelationship,
    pub publication: Option<PublicationState>,
    pub visibility: PostVisibility,
}

#[derive(Clone, Debug, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub(crate) enum Target {
    Event(EventId),
    Address(Coordinate),
    External(String),
}

impl Target {
    pub(crate) fn parse(value: &ContentTarget) -> Result<Self, SocialError> {
        match value {
            ContentTarget::Event { id } => EventId::from_hex(id).ok().map(Self::Event),
            ContentTarget::Address { coordinate } => {
                valid_coordinate(coordinate).map(Self::Address)
            }
            ContentTarget::External { identifier } => external_identifier(identifier),
        }
        .ok_or(SocialError::InvalidConfiguration)
    }

    pub(crate) fn view(&self) -> ContentTarget {
        match self {
            Self::Event(id) => ContentTarget::Event { id: id.to_hex() },
            Self::Address(coordinate) => ContentTarget::Address {
                coordinate: coordinate.to_string(),
            },
            Self::External(identifier) => ContentTarget::External {
                identifier: content::sanitize_text(identifier).into_owned(),
            },
        }
    }

    pub(crate) fn aliases(event: &Event) -> impl Iterator<Item = Self> {
        std::iter::once(Self::Event(event.id)).chain(
            protocol::coordinate(event)
                .and_then(validate_coordinate)
                .map(Self::Address),
        )
    }

    pub(crate) fn matches(&self, event: &Event) -> bool {
        match self {
            Self::Event(id) => *id == event.id,
            Self::Address(address) => protocol::coordinate(event).as_ref() == Some(address),
            Self::External(_) => false,
        }
    }
}

fn external_identifier(value: &str) -> Option<Target> {
    if value.is_empty()
        || value.len() > 512
        || value.chars().any(char::is_control)
        || content::contains_secret_identifier(value)
    {
        return None;
    }
    if let ExternalContentId::Url(url) = value.parse::<ExternalContentId>().ok()?
        && (!matches!(url.scheme(), "http" | "https")
            || url.host().is_none()
            || !url.username().is_empty()
            || url.password().is_some())
    {
        return None;
    }
    Some(Target::External(value.to_owned()))
}

pub(crate) fn valid_coordinate(value: &str) -> Option<Coordinate> {
    if value.len() > crate::config::MAX_EVENT_BYTES {
        return None;
    }
    let coordinate = Coordinate::parse(value).ok()?;
    validate_coordinate(coordinate)
}

fn validate_coordinate(coordinate: Coordinate) -> Option<Coordinate> {
    coordinate.public_key.xonly().ok()?;
    protocol::classify(coordinate.kind).ok()?;
    (coordinate.identifier.len() <= 4096
        && !coordinate.identifier.chars().any(char::is_control)
        && !content::contains_secret_identifier(&coordinate.identifier)
        && (coordinate.kind.is_replaceable() || coordinate.kind.is_addressable()))
    .then_some(coordinate)
}

#[derive(Clone)]
pub(crate) struct Reference {
    pub(crate) target: Target,
    relay: Option<RelayUrl>,
    kind: Option<Kind>,
}

impl Reference {
    fn new(target: Target, relay: Option<RelayUrl>, kind: Option<Kind>) -> Self {
        Self {
            target,
            relay,
            kind,
        }
    }

    pub(crate) fn hint(&self, allow_loopback: bool) -> Option<String> {
        let url = self.relay.as_ref()?.to_string();
        if content::contains_secret_identifier(&url) {
            return None;
        }
        relay::canonical_url(&url, allow_loopback).ok()
    }

    pub(crate) fn matches(&self, event: &Event) -> bool {
        self.target.matches(event) && self.kind.is_none_or(|kind| event.kind == kind)
    }
}

#[derive(Default)]
pub(crate) struct ReplyReferences {
    pub(crate) root: Option<Reference>,
    pub(crate) parent: Option<Reference>,
    pub(crate) explicit_root: bool,
}

pub(crate) fn reply_references(event: &Event) -> ReplyReferences {
    match event.kind {
        Kind::TextNote => nip10_references(&event.tags),
        Kind::Comment => ReplyReferences {
            root: comment_address(event, true)
                .or_else(|| nip22::extract_root(event).and_then(comment_reference)),
            parent: comment_address(event, false)
                .or_else(|| nip22::extract_parent(event).and_then(comment_reference)),
            explicit_root: true,
        },
        _ => ReplyReferences::default(),
    }
}

pub(crate) fn nip10_references(tags: &nostr::prelude::Tags) -> ReplyReferences {
    let mut root: Option<Reference> = None;
    let mut parent: Option<Reference> = None;
    let mut positional = Vec::new();
    let mut marked = false;
    for tag in tags.iter() {
        let [name, _, rest @ ..] = tag.as_slice() else {
            continue;
        };
        if name != "e" || rest.get(1).is_some_and(|marker| marker == "mention") {
            continue;
        }
        let Ok(Nip10Tag::Event {
            id,
            relay_hint,
            marker,
            ..
        }) = Nip10Tag::try_from(tag)
        else {
            continue;
        };
        let reference = Reference::new(Target::Event(id), relay_hint, Some(Kind::TextNote));
        marked |= marker.is_some();
        match marker {
            Some(Marker::Root) => {
                if root
                    .as_ref()
                    .is_some_and(|first| first.target != reference.target)
                {
                    return ReplyReferences::default();
                }
                root = Some(reference);
            }
            Some(Marker::Reply) => {
                if parent
                    .as_ref()
                    .is_some_and(|first| first.target != reference.target)
                {
                    return ReplyReferences::default();
                }
                parent = Some(reference);
            }
            None => positional.push(reference),
        }
    }
    if marked {
        ReplyReferences {
            parent: parent.or_else(|| root.clone()),
            explicit_root: root.is_some(),
            root,
        }
    } else {
        ReplyReferences {
            explicit_root: positional.len() > 1,
            root: positional.first().cloned(),
            parent: positional.pop(),
        }
    }
}

fn comment_address(event: &Event, root: bool) -> Option<Reference> {
    let mut address = None;
    let mut kind = None;
    for tag in event
        .tags
        .iter()
        .filter_map(|tag| Nip22Tag::try_from(tag).ok())
    {
        match tag {
            Nip22Tag::Coordinate {
                coordinate,
                relay_hint,
                uppercase,
            } if uppercase == root => {
                let coordinate = validate_coordinate(coordinate)?;
                let target = Target::Address(coordinate.clone());
                if address
                    .as_ref()
                    .is_some_and(|previous: &Reference| previous.target != target)
                {
                    return None;
                }
                address = Some(Reference::new(target, relay_hint, Some(coordinate.kind)));
            }
            Nip22Tag::Kind {
                kind: declared,
                uppercase,
            } if uppercase == root => {
                if kind.is_some_and(|previous| previous != declared) {
                    return None;
                }
                kind = Some(declared);
            }
            _ => {}
        }
    }
    address.filter(|address| address.kind == kind)
}

fn comment_reference(target: CommentTarget<'_>) -> Option<Reference> {
    Some(match target {
        CommentTarget::Event {
            id,
            relay_hint,
            kind,
            ..
        } => {
            if kind.is_some_and(|kind| kind == Kind::TextNote || !post_kind(kind)) {
                return None;
            }
            Reference::new(
                Target::Event(id),
                relay_hint.map(|hint| hint.into_owned()),
                kind,
            )
        }
        CommentTarget::Coordinate {
            address,
            relay_hint,
        } => Reference::new(
            Target::Address(validate_coordinate(address.into_owned())?),
            relay_hint.map(|hint| hint.into_owned()),
            None,
        ),
        CommentTarget::External { content, .. } => {
            Reference::new(external_identifier(&content.to_string())?, None, None)
        }
    })
}

pub(crate) fn quote_reference(tag: &Tag) -> Option<Reference> {
    let mut fields = tag.as_slice().to_vec();
    if fields.first().is_some_and(|kind| kind == "q")
        && let Some(relay) = fields.get(2)
        && !relay.is_empty()
        && RelayUrl::parse(relay).is_err()
    {
        fields[2].clear();
    }
    let tag = Tag::parse(fields).ok()?;
    match Nip18Tag::try_from(&tag).ok()? {
        Nip18Tag::Quote { id, relay_hint, .. } => {
            Some(Reference::new(Target::Event(id), relay_hint, None))
        }
        Nip18Tag::QuoteAddress {
            coordinate,
            relay_hint,
        } => Some(Reference::new(
            Target::Address(validate_coordinate(coordinate)?),
            relay_hint,
            None,
        )),
        _ => None,
    }
}

pub(crate) fn repost_reference(event: &Event) -> Option<Reference> {
    let kind = match event.kind {
        Kind::Repost => Some(Kind::TextNote),
        Kind::GenericRepost => event
            .tags
            .iter()
            .find_map(|tag| match Nip18Tag::try_from(tag) {
                Ok(Nip18Tag::Kind(kind)) if post_kind(kind) => Some(kind),
                _ => None,
            }),
        _ => return None,
    };
    let address = kind.filter(|kind| kind.is_addressable()).and_then(|kind| {
        event
            .tags
            .iter()
            .find_map(|tag| match Nip01Tag::try_from(tag) {
                Ok(Nip01Tag::Coordinate {
                    coordinate,
                    relay_hint,
                }) if coordinate.kind == kind => Some(Reference::new(
                    Target::Address(validate_coordinate(coordinate)?),
                    relay_hint,
                    Some(kind),
                )),
                _ => None,
            })
    });
    address.or_else(|| {
        event
            .tags
            .iter()
            .rev()
            .find_map(|tag| match Nip18Tag::try_from(tag) {
                Ok(Nip18Tag::Event { id, relay_hint }) => {
                    Some(Reference::new(Target::Event(id), relay_hint, kind))
                }
                _ => None,
            })
    })
}

pub(crate) fn post_kind(kind: Kind) -> bool {
    PostKind::from_nostr(kind).is_some()
}

pub(crate) struct ReadView<'a> {
    pub(crate) db: &'a Ndb,
    pub(crate) transaction: Transaction,
    pub(crate) private: &'a Connection,
    pub(crate) viewer: PublicKey,
    pub(crate) allow_loopback: bool,
    pub(crate) moderation: Option<&'a crate::moderation::Moderation>,
    lists: Option<&'a crate::lists::ListCache>,
    neighborhood: Option<&'a crate::graph::Neighborhood>,
    arrivals: Option<(&'a crate::storage::WindowArrivals, u64, u64, bool)>,
    discover_engagement: DiscoverEngagement,
    recommendation_evidence: RefCell<HashMap<EventId, RecommendationEngagement>>,
}

pub(crate) struct ProjectedPosts {
    pub(crate) posts: Vec<PostView>,
    pub(crate) related: Vec<Filter>,
    pub(crate) poll_votes: Vec<crate::polls::VoteScope>,
    pub(crate) missing: Vec<Filter>,
    pub(crate) missing_by_post: BTreeMap<String, Vec<(Target, Option<String>)>>,
    pub(crate) hints: Vec<String>,
    pub(crate) next_expiration: Option<jiff::Timestamp>,
}

impl<'a> ReadView<'a> {
    pub(crate) fn new(
        db: &'a Ndb,
        private: &'a Connection,
        viewer: PublicKey,
        allow_loopback: bool,
    ) -> Result<Self, SocialError> {
        Ok(Self {
            db,
            transaction: Transaction::new(db).map_err(|_| SocialError::PublicStorage)?,
            private,
            viewer,
            allow_loopback,
            moderation: None,
            lists: None,
            neighborhood: None,
            arrivals: None,
            discover_engagement: DiscoverEngagement::default(),
            recommendation_evidence: RefCell::default(),
        })
    }

    pub(crate) fn with_discover_engagement(mut self, level: DiscoverEngagement) -> Self {
        self.discover_engagement = level;
        self
    }

    pub(crate) fn discover_engagement(&self) -> DiscoverEngagement {
        self.discover_engagement
    }

    pub(crate) fn discover_eligible(
        &self,
        event: &Event,
        engagement: RecommendationEngagement,
    ) -> bool {
        self.in_close_circle(event.pubkey)
            || self
                .discover_engagement
                .qualifies(engagement.likes, engagement.replies)
    }

    pub(crate) fn with_arrivals(
        mut self,
        arrivals: &'a crate::storage::WindowArrivals,
        accepted: u64,
        last: u64,
        reveal: bool,
    ) -> Self {
        self.arrivals = Some((arrivals, accepted, last, reveal));
        self
    }

    pub(crate) fn is_pending(&self, note: &Note<'_>) -> bool {
        self.arrivals.is_some_and(|(arrivals, accepted, _, _)| {
            note.key().is_some_and(|key| {
                key.as_u64() > accepted || arrivals.arrived_on_selected_relay(key)
            }) && !arrivals.is_history(note)
        })
    }

    pub(crate) fn relay_arrival_notes(
        &self,
    ) -> impl Iterator<Item = Result<Note<'_>, SocialError>> {
        self.arrivals.into_iter().flat_map(|(arrivals, _, _, _)| {
            arrivals.relay_arrival_keys().map(|key| {
                self.db
                    .get_note_by_key(&self.transaction, key)
                    .map_err(crate::storage::public_error)
            })
        })
    }

    pub(crate) fn allows_history(&self, note: &Note<'_>) -> bool {
        self.arrivals.is_some_and(|(_, _, _, reveal)| reveal) || !self.is_pending(note)
    }

    pub(crate) fn arrival_bounds(&self) -> (u64, u64) {
        self.arrivals
            .map(|(_, accepted, last, _)| (accepted, last))
            .unwrap_or_default()
    }

    pub(crate) fn recent_pending_posts(
        &self,
    ) -> (impl Iterator<Item = Result<Note<'_>, SocialError>>, bool) {
        let (accepted, last) = self
            .arrivals
            .map(|(_, accepted, last, _)| (accepted, last))
            .unwrap_or_default();
        let indexed = last.saturating_sub(accepted) > 2048;
        let first = if indexed { last + 1 } else { accepted + 1 };
        let notes = (first..=last).rev().filter_map(|key| {
            match self
                .db
                .get_note_by_key(&self.transaction, nostrdb::NoteKey::new(key))
            {
                Ok(note)
                    if u16::try_from(note.kind()).is_ok_and(|kind| POST_KINDS.contains(&kind))
                        && self.is_pending(&note) =>
                {
                    Some(Ok(note))
                }
                Ok(_) => None,
                Err(error) => Some(Err(crate::storage::public_error(error))),
            }
        });
        (notes, indexed)
    }

    pub(crate) fn with_state(
        mut self,
        moderation: &'a crate::moderation::Moderation,
        lists: &'a crate::lists::ListCache,
    ) -> Self {
        self.moderation = Some(moderation);
        self.lists = Some(lists);
        self
    }

    pub(crate) fn private_list_head(
        &self,
        address: &Coordinate,
    ) -> Result<Option<Event>, SocialError> {
        if address.public_key != self.viewer {
            return Err(SocialError::Unauthorized);
        }
        crate::lists::retained_head(self.private, address, self.latest(address)?)
    }

    pub(crate) fn private_list(&self, coordinate: &Coordinate, head: EventId) -> Option<&[Tag]> {
        self.lists?.tags(coordinate, head)
    }

    pub(crate) fn permits_post(&self, event: &Event) -> bool {
        self.moderation
            .is_none_or(|moderation| moderation.decision(event, self.neighborhood).visible())
    }

    pub(crate) fn with_neighborhood(
        mut self,
        neighborhood: Option<&'a crate::graph::Neighborhood>,
    ) -> Self {
        self.neighborhood = neighborhood;
        self
    }

    pub(crate) fn connection(&self, author: PublicKey) -> Option<crate::graph::Connection> {
        self.neighborhood
            .and_then(|nodes| nodes.get(&author))
            .copied()
    }

    pub(crate) fn social_distance(&self, author: PublicKey) -> Option<u8> {
        self.connection(author).map(|node| node.distance())
    }

    pub(crate) fn in_close_circle(&self, author: PublicKey) -> bool {
        author == self.viewer || self.social_distance(author) == Some(1)
    }

    pub(crate) fn event(&self, id: EventId) -> Result<Option<Event>, SocialError> {
        read_event(self.db, &self.transaction, id)
    }

    pub(crate) fn observed_relays(
        &self,
        ids: &[EventId],
    ) -> Result<BTreeMap<EventId, Vec<String>>, SocialError> {
        let mut relays = BTreeMap::new();
        for batch in ids.chunks(FILTER_BATCH) {
            let filter = native_filter(&Filter::new().ids(batch.iter().copied()))?;
            let rows = self
                .db
                .query(&self.transaction, &[filter], batch.len() as i32)
                .map_err(|_| SocialError::PublicStorage)?;
            for row in rows {
                let id = EventId::from_byte_array(*row.note.id());
                let values = row
                    .note
                    .relays(&self.transaction)
                    .take(4)
                    .map(str::to_owned)
                    .collect::<Vec<_>>();
                if !values.is_empty() {
                    relays.insert(id, values);
                }
            }
        }
        Ok(relays)
    }

    pub(crate) fn resolve(&self, target: &Target) -> Result<Option<Event>, SocialError> {
        match target {
            Target::Event(id) => self.event(*id),
            Target::Address(address) => self.latest(address),
            Target::External(_) => Ok(None),
        }
    }

    pub(crate) fn cached_reference(
        &self,
        value: &ContentTarget,
    ) -> Result<ContentReference, SocialError> {
        let target = Target::parse(value)?;
        let Some(event) = self
            .resolve(&target)?
            .filter(|event| post_kind(event.kind) && target.matches(event))
        else {
            return Ok(ContentReference {
                target: target.view(),
                preview: None,
                preview_attachment: None,
            });
        };
        let post = self
            .posts(std::slice::from_ref(&event))?
            .posts
            .into_iter()
            .next();
        let (preview, preview_attachment) = match post {
            Some(post) => {
                let preview = make_preview(&event, post.author, post.visibility);
                let attachment = (post.visibility == PostVisibility::Visible)
                    .then(|| post.attachments.into_iter().next())
                    .flatten();
                (Some(preview), attachment)
            }
            None => (None, None),
        };
        Ok(ContentReference {
            target: target.view(),
            preview,
            preview_attachment,
        })
    }

    pub(crate) fn cached_hidden_post(&self, id: EventId) -> Result<ContentReference, SocialError> {
        let mut result = ContentReference {
            target: Target::Event(id).view(),
            preview: None,
            preview_attachment: None,
        };
        let Some(event) = self.event(id)?.filter(|event| {
            post_kind(event.kind)
                && !event.is_expired()
                && self.moderation.is_some_and(|moderation| {
                    moderation.hidden_preview_allowed(event, self.neighborhood)
                })
        }) else {
            return Ok(result);
        };
        if let Some(address) = event.coordinate().and_then(validate_coordinate)
            && self.latest(&address)?.is_none_or(|latest| latest.id != id)
        {
            return Ok(result);
        }
        if self.withdrawals(&[&event])?.contains(&id) {
            return Ok(result);
        }
        let metadata = self.latest(&Coordinate::new(Kind::Metadata, event.pubkey))?;
        let metadata = metadata
            .as_ref()
            .filter(|metadata| !metadata.is_expired() && metadata.verify().is_ok());
        let metadata = match metadata {
            Some(metadata) if self.withdrawals(&[metadata])?.is_empty() => Some(metadata),
            _ => None,
        };
        result.preview = Some(make_preview(
            &event,
            profile(event.pubkey, metadata),
            PostVisibility::Visible,
        ));
        Ok(result)
    }

    pub(crate) fn cached_muted_profiles(
        &self,
        authors: &BTreeSet<PublicKey>,
    ) -> Result<Vec<ProfileSummary>, SocialError> {
        let coordinates = authors
            .iter()
            .copied()
            .filter(|author| {
                self.moderation
                    .is_some_and(|moderation| moderation.muted_profile_allowed(*author))
            })
            .map(|author| Coordinate::new(Kind::Metadata, author))
            .collect::<Vec<_>>();
        let profiles = self.latest_many(&coordinates)?;
        let removed = self.withdrawals(&profiles.values().collect::<Vec<_>>())?;
        Ok(profiles
            .into_values()
            .filter(|event| {
                !event.is_expired() && !removed.contains(&event.id) && event.verify().is_ok()
            })
            .map(|event| profile(event.pubkey, Some(&event)))
            .collect())
    }

    fn scan_unindexed(&self, filter: &Filter, limit: usize) -> Result<Vec<Event>, SocialError> {
        let mut broad = filter.clone();
        broad.limit = Some(REPLACEMENT_LIMIT as usize);
        broad.generic_tags.retain(|_, values| {
            values
                .iter()
                .all(|value| value.len() <= MAX_TAG_INDEX_BYTES)
        });
        let native = native_filter(&broad)?;
        self.db
            .try_fold(
                &self.transaction,
                &[native],
                Ok((Vec::new(), 0)),
                |result, note| {
                    let (mut events, scanned) = result.expect("visitor stops on error");
                    if scanned + 1 >= REPLACEMENT_LIMIT {
                        return ControlFlow::Break(Err(SocialError::PublicStorage));
                    }
                    let event = match event_from_note(&note) {
                        Ok(event) => event,
                        Err(error) => return ControlFlow::Break(Err(error)),
                    };
                    if filter.match_event(&event, MatchEventOptions::new()) {
                        events.push(event);
                        if events.len() >= limit {
                            return ControlFlow::Break(Ok((events, scanned + 1)));
                        }
                    }
                    ControlFlow::Continue(Ok((events, scanned + 1)))
                },
            )
            .map_err(|_| SocialError::PublicStorage)?
            .map(|(matches, _)| matches)
    }

    pub(crate) fn latest(&self, coordinate: &Coordinate) -> Result<Option<Event>, SocialError> {
        Ok(self
            .latest_many(std::slice::from_ref(coordinate))?
            .remove(coordinate))
    }

    pub(crate) fn latest_many(
        &self,
        coordinates: &[Coordinate],
    ) -> Result<BTreeMap<Coordinate, Event>, SocialError> {
        let mut latest = BTreeMap::new();
        for batch in coordinates.chunks(16) {
            let filters = batch
                .iter()
                .map(|coordinate| {
                    let mut filter = protocol::replacement_filter(coordinate);
                    // Oversize keys are skipped by NostrDB's native tag index.
                    if coordinate.identifier.len() > MAX_TAG_INDEX_BYTES {
                        filter.generic_tags.clear();
                        filter = filter.limit(REPLACEMENT_LIMIT as usize);
                    } else {
                        filter = filter.limit(2);
                    }
                    native_filter(&filter)
                })
                .collect::<Result<Vec<_>, _>>()?;
            let mut ties = BTreeSet::new();
            let retrieved = self
                .db
                .try_fold(&self.transaction, &filters, Ok(()), |outcome, note| {
                    let event = match event_from_note(&note) {
                        Ok(event) => event,
                        Err(error) => return ControlFlow::Break(Err(error)),
                    };
                    if let Some(coordinate) = event.coordinate()
                        && batch.contains(&coordinate)
                    {
                        match latest.entry(coordinate.clone()) {
                            std::collections::btree_map::Entry::Vacant(entry) => {
                                entry.insert(event);
                            }
                            std::collections::btree_map::Entry::Occupied(mut entry) => {
                                if entry.get().created_at == event.created_at {
                                    ties.insert(coordinate);
                                }
                                if protocol::wins(&event, entry.get()) {
                                    entry.insert(event);
                                }
                            }
                        }
                    }
                    ControlFlow::Continue(outcome)
                })
                .map_err(|_| SocialError::PublicStorage)?;
            retrieved?;
            for coordinate in ties {
                if coordinate.identifier.len() > MAX_TAG_INDEX_BYTES {
                    continue;
                }
                let winner = latest
                    .get_mut(&coordinate)
                    .expect("observed replacement tie");
                let timestamp = winner.created_at;
                let filter = protocol::replacement_filter(&coordinate)
                    .since(timestamp)
                    .until(timestamp);
                let filter = native_filter(&filter)?;
                let outcome = self
                    .db
                    .try_fold(&self.transaction, &[filter], Ok(0), |count, note| {
                        let index = count.unwrap_or_default() + 1;
                        if index >= REPLACEMENT_LIMIT {
                            return ControlFlow::Break(Err(SocialError::PublicStorage));
                        }
                        if note.id() < winner.id.as_bytes() {
                            match event_from_note(&note) {
                                Ok(event) if event.coordinate().as_ref() == Some(&coordinate) => {
                                    *winner = event
                                }
                                Ok(_) => {}
                                Err(error) => return ControlFlow::Break(Err(error)),
                            }
                        }
                        ControlFlow::Continue(Ok(index))
                    })
                    .map_err(|_| SocialError::PublicStorage)?;
                outcome?;
            }
        }
        Ok(latest)
    }

    pub(crate) fn posts(&self, events: &[Event]) -> Result<ProjectedPosts, SocialError> {
        self.project_posts(events, false)
    }

    pub(crate) fn discover_posts(&self, events: &[Event]) -> Result<ProjectedPosts, SocialError> {
        self.project_posts(events, true)
    }

    fn project_posts(
        &self,
        events: &[Event],
        discover: bool,
    ) -> Result<ProjectedPosts, SocialError> {
        let now = crate::time::to_nostr(crate::time::now());
        let events: Vec<_> = events
            .iter()
            .filter(|event| post_kind(event.kind))
            .collect();
        let mut projected = ProjectedPosts {
            posts: Vec::with_capacity(events.len()),
            related: Vec::new(),
            poll_votes: Vec::new(),
            missing: Vec::new(),
            missing_by_post: BTreeMap::new(),
            hints: Vec::new(),
            next_expiration: None,
        };
        if events.is_empty() {
            return Ok(projected);
        }
        let mut targets: BTreeMap<Target, Option<&Event>> = events
            .iter()
            .flat_map(|event| Target::aliases(event).map(|target| (target, Some(*event))))
            .collect();
        let mut needed_coordinates: BTreeSet<_> = events
            .iter()
            .filter_map(|event| event.coordinate().and_then(validate_coordinate))
            .collect();
        let post_inputs: Vec<_> = events.iter().map(|event| PostInput::new(event)).collect();
        for input in &post_inputs {
            for reference in input.references() {
                if targets.len().saturating_sub(events.len()) >= MAX_REFERENCE_LOOKUPS
                    && !targets.contains_key(&reference.target)
                {
                    continue;
                }
                targets.entry(reference.target.clone()).or_insert(None);
                if let Target::Address(address) = &reference.target {
                    needed_coordinates.insert(address.clone());
                }
                if projected.hints.len() < MAX_HINTS
                    && let Some(hint) = reference.hint(self.allow_loopback)
                    && !projected.hints.contains(&hint)
                {
                    projected.hints.push(hint);
                }
            }
        }
        let latest = self.latest_many(&needed_coordinates.into_iter().collect::<Vec<_>>())?;
        let mut resolved: BTreeMap<Target, Event> = BTreeMap::new();
        let mut missing = BTreeSet::new();
        for (target, known) in targets {
            match target {
                Target::Address(ref coordinate) => {
                    if let Some(event) = latest.get(coordinate) {
                        resolved.insert(target, event.clone());
                    } else {
                        missing.insert(target);
                    }
                }
                Target::Event(_) if known.is_some() => {
                    resolved.insert(target, known.expect("checked cached event").clone());
                }
                Target::Event(id) => {
                    if let Some(event) = self.event(id)? {
                        resolved.insert(target, event);
                    } else {
                        missing.insert(target);
                    }
                }
                Target::External(_) => {}
            }
        }
        projected.missing = resolution_filters(missing.iter());
        projected.related.extend(resolution_filters(
            resolved
                .keys()
                .filter(|target| matches!(target, Target::Address(_))),
        ));

        let mut authors: BTreeSet<_> = resolved.values().map(|event| event.pubkey).collect();
        let author_limit = authors.len() + MAX_REFERENCE_LOOKUPS;
        for input in &post_inputs {
            for author in &input.mentions {
                if authors.len() == author_limit {
                    break;
                }
                authors.insert(*author);
            }
        }
        // Follow lists and mutes are projected only from available public state.
        // Private host relationship data must never be routed to a public relay.
        let mut state_keys: Vec<_> = authors
            .iter()
            .flat_map(|key| {
                [
                    Coordinate::new(Kind::Metadata, *key),
                    Coordinate::new(Kind::ContactList, *key),
                ]
            })
            .collect();
        state_keys.push(Coordinate::new(Kind::ContactList, self.viewer));
        state_keys.sort();
        state_keys.dedup();
        let author_state = self.latest_many(&state_keys)?;
        let author_list: Vec<_> = authors.iter().copied().collect();
        projected
            .related
            .extend(author_list.chunks(FILTER_BATCH).map(|chunk| {
                Filter::new().authors(chunk.iter().copied()).kinds([
                    Kind::Metadata,
                    Kind::ContactList,
                    Kind::from_u16(10063),
                ])
            }));

        let post_targets: BTreeSet<_> = events
            .iter()
            .flat_map(|event| Target::aliases(event))
            .collect();
        let engagement_filters = engagement_filters(post_targets.iter());
        let (mut related, scan_limited) = self.read_related(&engagement_filters, RELATED_LIMIT)?;
        projected.related.extend(engagement_filters);
        if scan_limited {
            let viewer_filters: Vec<_> =
                reference_filters(post_targets.iter(), &[('e', &[7]), ('a', &[7])])
                    .into_iter()
                    .map(|filter| filter.author(self.viewer))
                    .collect();
            let (viewer_events, _) = self.read_related(&viewer_filters, MAX_REFERENCE_LOOKUPS)?;
            let mut seen: HashSet<_> = related.iter().map(|event| event.id).collect();
            related.extend(
                viewer_events
                    .into_iter()
                    .filter(|event| seen.insert(event.id)),
            );
        }

        let mut polls: HashMap<_, _> = events
            .iter()
            .filter_map(|event| crate::polls::parse(event).map(|poll| (event.id, poll)))
            .collect();
        let vote_filters: Vec<_> = events
            .iter()
            .filter_map(|event| Some(crate::polls::vote_filter(event, polls.get(&event.id)?)))
            .collect();
        let (mut vote_events, votes_limited) = self.read_related(&vote_filters, RELATED_LIMIT)?;
        if votes_limited {
            let viewer_filters: Vec<_> = vote_filters
                .into_iter()
                .map(|filter| filter.author(self.viewer))
                .collect();
            let (viewer_votes, _) = self.read_related(&viewer_filters, RELATED_LIMIT)?;
            vote_events.extend(viewer_votes);
        }
        let event_ids: Vec<_> = events.iter().map(|event| event.id).collect();
        let publication = publication::states_for_events(self.private, &event_ids)?;
        let checked: Vec<_> = resolved
            .values()
            .chain(author_state.values())
            .chain(related.iter())
            .chain(vote_events.iter())
            .collect();
        projected.next_expiration = checked
            .iter()
            .filter_map(|event| crate::time::expiration_cutoff(event.tags.expiration(), now))
            .min();
        let withdrawals = self.withdrawals(&checked)?;
        projected.related.extend(reference_filters(
            resolved.keys().filter(|target| {
                !matches!(target,
                Target::Address(address) if !address.kind.is_addressable())
            }),
            &[('e', &[5]), ('a', &[5])],
        ));
        let follows = available_state(
            &author_state,
            self.viewer,
            Kind::ContactList,
            now,
            &withdrawals,
        );
        let viewer_follows: Option<HashSet<_>> =
            follows.map(|event| event.tags.public_keys().collect());
        let mut profiles = HashMap::new();
        for author in authors {
            let metadata =
                available_state(&author_state, author, Kind::Metadata, now, &withdrawals);
            profiles.insert(author, profile(author, metadata));
        }
        let visibility = |event: &Event| {
            if withdrawals.contains(&event.id) {
                PostVisibility::Withdrawn
            } else if event.is_expired_at(now) {
                PostVisibility::Expired
            } else if event
                .coordinate()
                .as_ref()
                .and_then(|coordinate| latest.get(coordinate))
                .is_some_and(|latest| latest.id != event.id)
            {
                PostVisibility::Superseded
            } else if let Some(moderation) = self.moderation {
                moderation.decision(event, self.neighborhood)
            } else if event.tags.iter().any(|tag| tag.kind() == "content-warning") {
                PostVisibility::Sensitive
            } else {
                PostVisibility::Visible
            }
        };
        let mut aggregates = aggregate_engagement(
            &post_targets,
            &related,
            &resolved,
            self.viewer,
            &visibility,
            scan_limited,
        );
        let mut votes = BTreeMap::<EventId, Vec<&Event>>::new();
        for vote in &vote_events {
            if let Some(id) = crate::polls::response_target(vote) {
                votes.entry(id).or_default().push(vote);
            }
        }
        // A whole page can reference one parent. Resolve its sanitized text
        // and authenticated media metadata once, without starting a download.
        let mut previews = HashMap::new();
        let mut preview = |reference: &Reference| {
            let target = reference.target.view();
            let Some(event) = resolved
                .get(&reference.target)
                .filter(|event| post_kind(event.kind) && reference.matches(event))
            else {
                return ContentReference {
                    target,
                    preview: None,
                    preview_attachment: None,
                };
            };
            let (preview, preview_attachment) = previews.entry(event.id).or_insert_with(|| {
                let state = visibility(event);
                let body = make_preview(event, profiles[&event.pubkey].clone(), state);
                let attachment = (state == PostVisibility::Visible)
                    .then(|| media::attachments(event).into_iter().next())
                    .flatten();
                (body, attachment)
            });
            ContentReference {
                target,
                preview: Some(preview.clone()),
                preview_attachment: preview_attachment.clone(),
            }
        };
        for (event, input) in events.into_iter().zip(post_inputs) {
            let state = visibility(event);
            let mut summary = aggregates.remove(&event.id).unwrap_or_default();
            if discover {
                if !state.visible() {
                    continue;
                }
                if !self.in_close_circle(event.pubkey) {
                    let engagement = self.recommendation_engagement(event)?;
                    if !self.discover_eligible(event, engagement) {
                        continue;
                    }
                    engagement.include_in(&mut summary);
                    projected.next_expiration = projected
                        .next_expiration
                        .into_iter()
                        .chain(engagement.next_expiration)
                        .min();
                }
            }
            let is_public_content = state.visible();
            if is_public_content {
                let dependencies: Vec<_> = input
                    .references()
                    .filter(|reference| missing.contains(&reference.target))
                    .map(|reference| {
                        (
                            reference.target.clone(),
                            reference.hint(self.allow_loopback),
                        )
                    })
                    .collect();
                if !dependencies.is_empty() {
                    projected
                        .missing_by_post
                        .insert(event.id.to_hex(), dependencies);
                }
            }
            let relationship = AuthorRelationship {
                is_self: event.pubkey == self.viewer,
                follows: viewer_follows
                    .as_ref()
                    .map(|follows| follows.contains(&event.pubkey)),
                follows_you: available_state(
                    &author_state,
                    event.pubkey,
                    Kind::ContactList,
                    now,
                    &withdrawals,
                )
                .map(|event| event.tags.public_keys().any(|key| key == self.viewer)),
                muted: self
                    .moderation
                    .is_some_and(|state| state.author_muted(event.pubkey)),
                social_distance: self.social_distance(event.pubkey),
            };
            let mut references = Vec::new();
            let mut mentions = Vec::new();
            if is_public_content {
                let mut seen = HashSet::new();
                references.extend(
                    input
                        .links
                        .iter()
                        .filter(|reference| {
                            input
                                .quote
                                .as_ref()
                                .is_none_or(|quote| quote.target != reference.target)
                                && seen.insert(reference.target.clone())
                        })
                        .map(&mut preview),
                );
                mentions.extend(
                    input
                        .mentions
                        .iter()
                        .filter_map(|author| profiles.get(author).cloned()),
                );
            }
            projected.posts.push(PostView {
                id: event.id.to_hex(),
                coordinate: event
                    .coordinate()
                    .and_then(validate_coordinate)
                    .map(|coordinate| coordinate.to_string()),
                kind: PostKind::from_nostr(event.kind).expect("projectable post kind"),
                author: profiles[&event.pubkey].clone(),
                created_at: event.created_at.as_secs(),
                expires_at: event.tags.expiration().map(|timestamp| timestamp.as_secs()),
                title: is_public_content.then(|| title(event)).flatten(),
                summary: if is_public_content {
                    tag_value(event, "summary").and_then(|value| bounded_text(value, 1024))
                } else {
                    None
                },
                topics: if is_public_content {
                    event
                        .tags
                        .iter()
                        .filter(|tag| tag.kind() == "t")
                        .filter_map(|tag| content::normalize_hashtag(tag.as_slice().get(1)?))
                        .take(32)
                        .collect()
                } else {
                    Vec::new()
                },
                content_warning: if state == PostVisibility::Sensitive {
                    tag_value(event, "content-warning").and_then(|value| bounded_text(value, 160))
                } else {
                    None
                },
                content: is_public_content.then_some(input.document).flatten(),
                attachments: if is_public_content {
                    media::attachments(event)
                } else {
                    Vec::new()
                },
                mentions,
                references,
                reply_to: if is_public_content {
                    input.reply.parent.as_ref().map(&mut preview)
                } else {
                    None
                },
                thread_root: input.reply.root.map(|reference| reference.target.view()),
                quote: if is_public_content {
                    input.quote.as_ref().map(&mut preview)
                } else {
                    None
                },
                repost: if is_public_content {
                    input.repost.as_ref().map(&mut preview)
                } else {
                    None
                },
                engagement: summary,
                poll: if let Some(poll) = polls.remove(&event.id).filter(|_| is_public_content) {
                    projected
                        .poll_votes
                        .push(crate::polls::vote_scope(event, &poll));
                    Some(crate::polls::project(
                        event,
                        poll,
                        votes.get(&event.id).map_or(&[], Vec::as_slice),
                        self.viewer,
                        visibility,
                        votes_limited,
                    ))
                } else {
                    None
                },
                relationship,
                publication: publication.get(&event.id).copied(),
                visibility: state,
            });
        }
        projected.hints.sort_unstable();
        Ok(projected)
    }

    pub(crate) fn read_related(
        &self,
        filters: &[Filter],
        limit: usize,
    ) -> Result<(Vec<Event>, bool), SocialError> {
        let mut notes = BTreeMap::new();
        let mut unindexed = Vec::new();
        let mut limited = false;
        for filter in filters {
            if is_unindexed(filter) {
                unindexed.extend(self.scan_unindexed(filter, limit + 1)?);
                unindexed.sort_unstable_by_key(|event| (Reverse(event.created_at), event.id));
                unindexed.dedup_by_key(|event| event.id);
                limited |= unindexed.len() > limit;
                unindexed.truncate(limit);
                continue;
            }
            let native = native_filter(filter)?;
            let rows = self
                .db
                .query(&self.transaction, &[native], (limit + 1) as i32)
                .map_err(|_| SocialError::PublicStorage)?;
            limited |= rows.len() > limit;
            for row in rows {
                notes.insert((Reverse(row.note.created_at()), *row.note.id()), row.note);
                if notes.len() > limit {
                    limited = true;
                    notes.pop_last();
                }
            }
        }
        let mut events = notes
            .into_values()
            .map(|note| event_from_note(&note))
            .collect::<Result<Vec<_>, _>>()?;
        if !unindexed.is_empty() {
            events.extend(unindexed);
            events.sort_unstable_by_key(|event| (Reverse(event.created_at), event.id));
            events.dedup_by_key(|event| event.id);
            limited |= events.len() > limit;
            events.truncate(limit);
        }
        Ok((events, limited))
    }

    pub(crate) fn recommendation_engagement(
        &self,
        target: &Event,
    ) -> Result<RecommendationEngagement, SocialError> {
        if let Some(evidence) = self.recommendation_evidence.borrow().get(&target.id) {
            return Ok(*evidence);
        }
        // Use an independent bounded sample per post so a busy post cannot
        // consume another post's evidence budget or change pagination eligibility.
        let targets = Target::aliases(target).collect::<BTreeSet<_>>();
        let (observed, _) = self.read_related(
            &engagement_filters(targets.iter()),
            DISCOVER_ENGAGEMENT_PER_POST,
        )?;
        let now = crate::time::to_nostr(crate::time::now());
        let valid = observed
            .iter()
            .filter(|event| {
                event.pubkey != target.pubkey
                    && event.pubkey != self.viewer
                    && event.created_at >= target.created_at
                    && !event.is_expired_at(now)
                    && self.permits_post(event)
            })
            .collect::<Vec<_>>();
        let removed = self.withdrawals(&valid)?;
        let mut engaged = BTreeMap::<PublicKey, RecommendationEngagement>::new();
        let mut reply_bodies = HashSet::new();
        for event in valid
            .into_iter()
            .filter(|event| !removed.contains(&event.id))
        {
            let mut credit = |weight: f64, like: bool, reply: bool| {
                let actor = engaged.entry(event.pubkey).or_default();
                actor.score = actor.score.max(weight);
                actor.likes |= u32::from(like);
                actor.replies |= u32::from(reply);
                actor.latest = actor.latest.max(event.created_at.as_secs());
                if let Some(at) = crate::time::expiration_cutoff(event.tags.expiration(), now) {
                    actor.next_expiration =
                        Some(actor.next_expiration.map_or(at, |old| old.min(at)));
                }
            };
            match event.kind {
                Kind::Reaction => {
                    if let Some(label) = reaction_label(event)
                        && label.text != "👎"
                        && reaction_target(event).is_some_and(|target| targets.contains(&target))
                    {
                        credit(0.6, label.text == "❤️", false);
                    }
                }
                Kind::Repost | Kind::GenericRepost => {
                    if let Some(reference) = repost_reference(event)
                        && targets.contains(&reference.target)
                        && reference.matches(target)
                    {
                        credit(0.9, false, false);
                    }
                }
                Kind::TextNote | Kind::Comment if valid_reply(event, target) => {
                    let body: String = event
                        .content
                        .chars()
                        .take(192)
                        .filter(|character| character.is_alphanumeric())
                        .flat_map(char::to_lowercase)
                        .collect();
                    let weight = if body.len() >= 16 && reply_bodies.insert(body) {
                        1.0
                    } else {
                        0.45
                    };
                    credit(weight, false, true);
                }
                _ => {}
            }
            for reference in event.tags.iter().take(24).filter_map(quote_reference) {
                if targets.contains(&reference.target) && reference.matches(target) {
                    credit(0.9, false, false);
                }
            }
        }
        let mut summary = RecommendationEngagement::default();
        for (author, actor) in engaged {
            let trust = match self.connection(author) {
                Some(crate::graph::Connection::Direct { .. }) => 1.0,
                Some(crate::graph::Connection::Indirect { paths, .. }) if paths != 0 => 0.65,
                _ => 0.25,
            };
            summary.popularity += (actor.score * 100.0).round() as u64;
            summary.score = (summary.score + actor.score * 0.25).min(4.0);
            summary.personalized_score =
                (summary.personalized_score + actor.score * trust).min(4.0);
            summary.likes += actor.likes;
            summary.replies += actor.replies;
            summary.latest = summary.latest.max(actor.latest);
            summary.next_expiration = summary
                .next_expiration
                .into_iter()
                .chain(actor.next_expiration)
                .min();
        }
        self.recommendation_evidence
            .borrow_mut()
            .insert(target.id, summary);
        Ok(summary)
    }

    pub(crate) fn withdrawals(&self, targets: &[&Event]) -> Result<HashSet<EventId>, SocialError> {
        let mut withdrawn = crate::lists::own_withdrawals(self.private, self.viewer, targets)?;
        if withdrawn.is_empty() {
            return withdrawals(self.db, &self.transaction, targets);
        }
        let remaining = targets
            .iter()
            .copied()
            .filter(|event| !withdrawn.contains(&event.id))
            .collect::<Vec<_>>();
        withdrawn.extend(withdrawals(self.db, &self.transaction, &remaining)?);
        Ok(withdrawn)
    }
}

pub(crate) fn withdrawals(
    db: &Ndb,
    transaction: &Transaction,
    targets: &[&Event],
) -> Result<HashSet<EventId>, SocialError> {
    let mut authors: HashMap<PublicKey, Vec<&Event>> = HashMap::new();
    for &event in targets {
        if event.kind != Kind::EventDeletion {
            authors.entry(event.pubkey).or_default().push(event);
        }
    }
    let mut withdrawn = HashSet::new();
    for (author, events) in authors {
        let since = events
            .iter()
            .map(|event| event.created_at)
            .min()
            .expect("nonempty author group");
        let mut indexed = Vec::new();
        let mut has_unindexed = false;
        let mut matches: HashMap<protocol::WithdrawalTarget, Vec<&Event>> = HashMap::new();
        for &event in &events {
            for alias in protocol::WithdrawalTarget::for_event(event) {
                match &alias {
                    protocol::WithdrawalTarget::Event(id) => indexed.push(Target::Event(*id)),
                    protocol::WithdrawalTarget::Address(address) => {
                        if address.to_string().len() > MAX_TAG_INDEX_BYTES {
                            has_unindexed = true;
                        } else {
                            indexed.push(Target::Address(address.clone()));
                        }
                    }
                }
                matches.entry(alias).or_default().push(event);
            }
        }
        let base = Filter::new()
            .author(author)
            .kind(Kind::EventDeletion)
            .since(since);
        let mut filters = reference_filters(indexed.iter(), &[('e', &[5]), ('a', &[5])])
            .into_iter()
            .map(|filter| {
                if filter
                    .generic_tags
                    .contains_key(&SingleLetterTag::LOWERCASE_A)
                {
                    filter.author(author).since(since)
                } else {
                    filter.author(author)
                }
            })
            .collect::<Vec<_>>();
        if has_unindexed {
            filters.push(base);
        }
        let filters = filters
            .iter()
            .map(native_filter)
            .collect::<Result<Vec<_>, _>>()?;
        if filters.is_empty() {
            continue;
        }
        db.try_fold(transaction, &filters, Ok(()), |_, note| {
            let request = match event_from_note(&note) {
                Ok(request) => request,
                Err(error) => return ControlFlow::Break(Err(error)),
            };
            if request.verify().is_err() {
                return ControlFlow::Continue(Ok(()));
            }
            for target in request
                .tags
                .iter()
                .filter_map(|tag| protocol::WithdrawalTarget::parse(tag, author))
            {
                if let Some(events) = matches.get(&target) {
                    withdrawn.extend(
                        events
                            .iter()
                            .filter(|event| {
                                target.applies_through(request.created_at, event.created_at)
                            })
                            .map(|event| event.id),
                    );
                }
            }
            if events.iter().all(|event| withdrawn.contains(&event.id)) {
                ControlFlow::Break(Ok(()))
            } else {
                ControlFlow::Continue(Ok(()))
            }
        })
        .map_err(crate::storage::public_error)??;
    }
    Ok(withdrawn)
}

fn is_unindexed(filter: &Filter) -> bool {
    filter
        .generic_tags
        .values()
        .flatten()
        .any(|value| value.len() > MAX_TAG_INDEX_BYTES)
}

fn available_state<'a>(
    data: &'a BTreeMap<Coordinate, Event>,
    author: PublicKey,
    kind: Kind,
    now: Timestamp,
    withdrawals: &HashSet<EventId>,
) -> Option<&'a Event> {
    data.get(&Coordinate::new(kind, author))
        .filter(|event| !event.is_expired_at(now) && !withdrawals.contains(&event.id))
}

fn bounded_text(value: &str, max: usize) -> Option<String> {
    let text: String = content::sanitize_text(value.trim())
        .chars()
        .take(max)
        .collect();
    (!text.is_empty()).then_some(text)
}

pub(crate) fn profile(author: PublicKey, event: Option<&Event>) -> ProfileSummary {
    let data = event
        .and_then(|event| Metadata::from_json(&event.content).ok())
        .unwrap_or_default();
    let address = |value: &str| media::safe_public_url(value).map(|url| url.to_string());
    ProfileSummary {
        public_key: author.to_hex(),
        metadata_event_id: event.map(|event| event.id.to_hex()),
        name: data
            .name
            .as_deref()
            .and_then(|value| bounded_text(value, 80)),
        display_name: data
            .display_name
            .as_deref()
            .and_then(|value| bounded_text(value, 80)),
        about: data
            .about
            .as_deref()
            .and_then(|value| bounded_text(value, 320)),
        picture: data.picture.as_deref().and_then(address),
        banner: data.banner.as_deref().and_then(address),
        website: data.website.as_deref().and_then(address),
        nip05: data
            .nip05
            .as_deref()
            .and_then(|value| bounded_text(value, 128)),
        media: event
            .map(|event| media::profile_attachments(event, &data))
            .unwrap_or_default(),
    }
}

fn tag_value<'a>(event: &'a Event, key: &str) -> Option<&'a str> {
    event.tags.iter().find_map(|tag| match tag.as_slice() {
        [name, value, ..] if name == key => Some(value.as_str()),
        _ => None,
    })
}

fn title(event: &Event) -> Option<String> {
    tag_value(event, "title").and_then(|value| bounded_text(value, 160))
}

fn make_preview(event: &Event, author: ProfileSummary, visibility: PostVisibility) -> PostPreview {
    let previewable = visibility == PostVisibility::Visible;
    let repost = matches!(event.kind, Kind::Repost | Kind::GenericRepost);
    PostPreview {
        id: event.id.to_hex(),
        kind: PostKind::from_nostr(event.kind).expect("projectable preview kind"),
        author,
        created_at: event.created_at.as_secs(),
        expires_at: event.tags.expiration().map(|timestamp| timestamp.as_secs()),
        title: previewable.then(|| title(event)).flatten(),
        excerpt: (previewable && !repost)
            .then(|| bounded_text(&event.content, 220))
            .flatten(),
        visibility,
    }
}

struct PostInput {
    document: Option<ContentDocument>,
    reply: ReplyReferences,
    quote: Option<Reference>,
    repost: Option<Reference>,
    links: Vec<Reference>,
    mentions: BTreeSet<PublicKey>,
}

impl PostInput {
    fn new(event: &Event) -> Self {
        let is_repost = matches!(event.kind, Kind::Repost | Kind::GenericRepost);
        let document = (!is_repost).then(|| content::document(event));
        let mut links = Vec::new();
        let mut mentions = BTreeSet::new();
        if let Some(document) = &document {
            for node in &document.nodes {
                match node {
                    ContentNode::Mention { public_key, .. } if mentions.len() < 8 => {
                        mentions.extend(PublicKey::from_hex(public_key).ok());
                    }
                    ContentNode::Event {
                        id, relay_hints, ..
                    } if links.len() < 8 => {
                        if let Ok(id) = EventId::from_hex(id) {
                            links.push(Reference::new(
                                Target::Event(id),
                                relay_hints
                                    .first()
                                    .and_then(|relay| RelayUrl::parse(relay).ok()),
                                None,
                            ));
                        }
                    }
                    ContentNode::Address {
                        author,
                        kind,
                        identifier,
                        relay_hints,
                    } if links.len() < 8 => {
                        let coordinate = format!("{kind}:{author}:{identifier}");
                        if let Some(coordinate) = valid_coordinate(&coordinate) {
                            links.push(Reference::new(
                                Target::Address(coordinate),
                                relay_hints
                                    .first()
                                    .and_then(|relay| RelayUrl::parse(relay).ok()),
                                None,
                            ));
                        }
                    }
                    _ => {}
                }
            }
        }
        let quote = (!is_repost)
            .then(|| {
                event
                    .tags
                    .iter()
                    .find_map(quote_reference)
                    .or_else(|| links.first().cloned())
            })
            .flatten();
        Self {
            document,
            reply: reply_references(event),
            quote,
            repost: repost_reference(event),
            links,
            mentions,
        }
    }

    fn references(&self) -> impl Iterator<Item = &Reference> {
        self.reply
            .parent
            .iter()
            .chain(self.reply.root.iter())
            .chain(self.quote.iter())
            .chain(self.repost.iter())
            .chain(&self.links)
    }
}

pub(crate) fn resolution_filters<'a>(targets: impl IntoIterator<Item = &'a Target>) -> Vec<Filter> {
    let mut ids = BTreeSet::new();
    let mut filters = Vec::new();
    for target in targets {
        match target {
            Target::Event(id) => {
                ids.insert(*id);
            }
            Target::Address(coordinate) => filters.push(protocol::replacement_filter(coordinate)),
            Target::External(_) => {}
        }
    }
    let ids: Vec<_> = ids.into_iter().collect();
    let mut id_filters: Vec<_> = ids
        .chunks(FILTER_BATCH)
        .map(|ids| Filter::new().ids(ids.iter().copied()))
        .collect();
    id_filters.extend(filters);
    id_filters
}

pub(crate) fn engagement_filters<'a>(targets: impl IntoIterator<Item = &'a Target>) -> Vec<Filter> {
    reference_filters(
        targets,
        &[
            ('e', &[1, 6, 7, 16, 1111]),
            ('a', &[7, 16, 1111]),
            ('q', POST_KINDS),
        ],
    )
}

pub(crate) fn reference_filters<'a>(
    targets: impl IntoIterator<Item = &'a Target>,
    tag_kinds: &[(char, &[u16])],
) -> Vec<Filter> {
    let mut ids = BTreeSet::new();
    let mut addresses = BTreeSet::new();
    let mut external = BTreeSet::new();
    for target in targets {
        match target {
            Target::Event(id) => {
                ids.insert(id.to_hex());
            }
            Target::Address(coordinate) => {
                addresses.insert(coordinate.to_string());
            }
            Target::External(identifier) => {
                external.insert(identifier.clone());
            }
        }
    }
    let ids: Vec<_> = ids.into_iter().collect();
    let addresses: Vec<_> = addresses.into_iter().collect();
    let external: Vec<_> = external.into_iter().collect();
    let mut filters = Vec::new();
    for &(tag, kinds) in tag_kinds {
        let mut groups: Vec<&[String]> = Vec::new();
        match tag {
            'e' | 'E' => groups.push(&ids),
            'a' | 'A' => groups.push(&addresses),
            'i' | 'I' => groups.push(&external),
            'q' => groups.extend([ids.as_slice(), addresses.as_slice()]),
            _ => unreachable!("reference tag expected"),
        }
        let tag = SingleLetterTag::try_from(tag).expect("valid reference tag");
        for group in groups {
            filters.extend(group.chunks(FILTER_BATCH).map(|chunk| {
                Filter::new()
                    .kinds(kinds.iter().copied().map(Kind::from))
                    .custom_tags(tag, chunk.iter().cloned())
            }));
        }
    }
    filters
}

fn tagged_target(tag: &Tag) -> Option<Target> {
    let [name, value, ..] = tag.as_slice() else {
        return None;
    };
    match name.as_str() {
        "e" => EventId::from_hex(value).ok().map(Target::Event),
        "a" => valid_coordinate(value).map(Target::Address),
        _ => None,
    }
}

pub(crate) fn reaction_label(event: &Event) -> Option<ReactionLabel> {
    let label = match event.content.as_str() {
        "" | "+" | "❤" => "❤️",
        "-" => "👎",
        text if text.chars().count() <= 32
            && !text.chars().any(char::is_control)
            && content::sanitize_text(text).as_ref() == text =>
        {
            text
        }
        _ => return None,
    };
    let emoji_url = label
        .strip_prefix(':')
        .and_then(|label| label.strip_suffix(':'))
        .and_then(|shortcode| {
            event
                .tags
                .iter()
                .find_map(|tag| match Nip30Tag::try_from(tag) {
                    Ok(Nip30Tag::Emoji {
                        shortcode: name,
                        image_url,
                        ..
                    }) if name == shortcode => {
                        media::safe_public_url(image_url.as_ref()).map(|url| url.to_string())
                    }
                    _ => None,
                })
        });
    Some(ReactionLabel {
        text: label.to_owned(),
        emoji_url,
    })
}

pub(crate) fn reaction_target(event: &Event) -> Option<Target> {
    event
        .tags
        .iter()
        .rev()
        .find_map(|tag| {
            let target = tagged_target(tag)?;
            matches!(target, Target::Event(_)).then_some(target)
        })
        .or_else(|| event.tags.iter().rev().find_map(tagged_target))
}

pub(crate) fn valid_reply(event: &Event, parent: &Event) -> bool {
    let links = reply_references(event);
    if links
        .parent
        .as_ref()
        .is_none_or(|reference| !reference.matches(parent))
    {
        return false;
    }
    if (event.kind == Kind::TextNote) != (parent.kind == Kind::TextNote) {
        return false;
    }
    let Some(root) = links.root else {
        return event.kind == Kind::TextNote;
    };
    if event.kind == Kind::TextNote && !links.explicit_root && root.target.matches(parent) {
        return true;
    }
    reply_references(parent).root.map_or_else(
        || root.matches(parent),
        |parent_root| root.target == parent_root.target,
    )
}

fn aggregate_engagement(
    targets: &BTreeSet<Target>,
    related: &[Event],
    resolved: &BTreeMap<Target, Event>,
    viewer: PublicKey,
    visibility: &impl Fn(&Event) -> PostVisibility,
    scan_limited: bool,
) -> HashMap<EventId, EngagementSummary> {
    let mut result: HashMap<_, EngagementSummary> = targets
        .iter()
        .filter_map(|target| {
            if let Target::Event(id) = target {
                Some((
                    *id,
                    EngagementSummary {
                        scan_limited,
                        ..Default::default()
                    },
                ))
            } else {
                None
            }
        })
        .collect();
    let mut reactions: HashMap<EventId, BTreeMap<ReactionLabel, u32>> = HashMap::new();
    let mut your_reactions: HashMap<EventId, BTreeSet<ReactionLabel>> = HashMap::new();
    let mut seen_reactions = HashSet::new();
    let mut seen_reposts = HashSet::new();
    for event in related.iter().filter(|event| visibility(event).visible()) {
        let repost = matches!(event.kind, Kind::Repost | Kind::GenericRepost).then(|| {
            repost_reference(event).filter(|reference| {
                resolved
                    .get(&reference.target)
                    .is_some_and(|target| reference.matches(target))
            })
        });
        let target = if event.kind == Kind::Reaction {
            reaction_target(event)
        } else if matches!(event.kind, Kind::Repost | Kind::GenericRepost) {
            repost.flatten().map(|reference| reference.target)
        } else {
            reply_references(event).parent.map(|parent| parent.target)
        };
        if let Some(target) = target.as_ref().filter(|target| targets.contains(*target))
            && let Some(target) = resolved.get(target)
            && let Some(summary) = result.get_mut(&target.id)
            && target.id != event.id
        {
            match event.kind {
                Kind::Reaction => {
                    if let Some(label) = reaction_label(event)
                        && seen_reactions.insert((target.id, event.pubkey, label.clone()))
                    {
                        *reactions
                            .entry(target.id)
                            .or_default()
                            .entry(label.clone())
                            .or_default() += 1;
                        if event.pubkey == viewer {
                            your_reactions.entry(target.id).or_default().insert(label);
                        }
                    }
                }
                Kind::Repost | Kind::GenericRepost
                    if seen_reposts.insert((target.id, event.pubkey)) =>
                {
                    summary.known_reposts += 1;
                    summary.your_repost |= event.pubkey == viewer;
                }
                Kind::TextNote | Kind::Comment if valid_reply(event, target) => {
                    summary.known_replies += 1;
                }
                _ => {}
            }
        }
        if post_kind(event.kind) {
            let mut quoted_ids = HashSet::new();
            for reference in event.tags.iter().filter_map(quote_reference) {
                if let Some(quoted) = resolved.get(&reference.target)
                    && reference.matches(quoted)
                    && let Some(summary) = result.get_mut(&quoted.id)
                    && quoted.id != event.id
                    && quoted_ids.insert(quoted.id)
                {
                    summary.known_quotes += 1;
                }
            }
        }
    }
    for (id, summary) in &mut result {
        summary.reactions = reactions
            .remove(id)
            .unwrap_or_default()
            .into_iter()
            .map(|(reaction, known_count)| ReactionSummary {
                reaction,
                known_count,
            })
            .collect();
        summary.your_reactions = your_reactions
            .remove(id)
            .unwrap_or_default()
            .into_iter()
            .collect();
    }
    result
}

#[cfg(test)]
mod tests {
    use nostr::nips::nip18::Nip18Tag;
    use nostr::prelude::{EventBuilder, FinalizeEvent, Keys};

    use super::*;

    #[test]
    fn engagement_checks_repost_kind_and_keeps_quote_with_invalid_relay_hint() {
        let author = Keys::generate();
        let target = EventBuilder::new(Kind::TextNote, "target")
            .finalize(&author)
            .unwrap();
        let mislabeled_repost = EventBuilder::new(Kind::GenericRepost, "")
            .tags([
                Tag::from(Nip18Tag::Event {
                    id: target.id,
                    relay_hint: None,
                }),
                Tag::from(Nip18Tag::Kind(Kind::LongFormTextNote)),
            ])
            .finalize(&Keys::generate())
            .unwrap();
        let quote = EventBuilder::new(Kind::TextNote, "quote")
            .tag(Tag::parse(vec!["q".into(), target.id.to_hex(), "bad relay".into()]).unwrap())
            .finalize(&Keys::generate())
            .unwrap();
        let targets = BTreeSet::from([Target::Event(target.id)]);
        let resolved = BTreeMap::from([(Target::Event(target.id), target.clone())]);
        let summary = aggregate_engagement(
            &targets,
            &[mislabeled_repost, quote],
            &resolved,
            author.public_key(),
            &|_| PostVisibility::Visible,
            false,
        );
        let summary = summary.get(&target.id).unwrap();
        assert_eq!(summary.known_reposts, 0);
        assert_eq!(summary.known_quotes, 1);
    }

    #[test]
    fn profile_media_uses_the_parsed_profile_urls() {
        let author = Keys::generate();
        let picture = "https://example.com/profile.png";
        let event = EventBuilder::new(
            Kind::Metadata,
            format!(r#"{{"picture":"{picture}","banner":"https://example.com/banner.png"}}"#),
        )
        .tag(Tag::parse(["imeta", &format!("url {picture}"), "m image/png"]).unwrap())
        .finalize(&author)
        .unwrap();

        let profile = profile(author.public_key(), Some(&event));

        assert_eq!(profile.picture.as_deref(), Some(picture));
        assert_eq!(profile.media.len(), 1);
        assert_eq!(profile.media[0].url, picture);
    }
}
