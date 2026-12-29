use nostr::prelude::{
    Coordinate, Event, EventId, Filter, Kind, PublicKey, Tag, Timestamp, UnsignedEvent,
};

use crate::SocialError;
use crate::config::{MAX_CONTACT_LIST_BYTES, MAX_EVENT_BYTES, PUBLIC_KINDS};

#[derive(Clone, Copy, Debug, PartialEq, Eq, uniffi::Enum)]
pub enum PublicEventClass {
    Note,
    Reaction,
    Repost,
    Profile,
    Follows,
    RelayDeclaration,
    List,
    Article,
    Poll,
    Comment,
    Withdrawal,
    Report,
    Community,
}

pub(crate) fn classify(kind: Kind) -> Result<PublicEventClass, SocialError> {
    use PublicEventClass::*;
    Ok(match kind.as_u16() {
        0 => Profile,
        1 | 20 | 21 | 22 | 34235 | 34236 => Note,
        3 => Follows,
        5 => Withdrawal,
        6 | 16 => Repost,
        7 => Reaction,
        1018 | 1068 => Poll,
        1111 => Comment,
        1984 => Report,
        10002 => RelayDeclaration,
        10007 | 10063 => List,
        kind if crate::lists::is_list(Kind::from(kind)) => List,
        30023 => Article,
        34550 => Community,
        _ => return Err(SocialError::InvalidEvent),
    })
}

pub(crate) fn publishable_post(kind: Kind) -> bool {
    matches!(
        kind.as_u16(),
        1 | 6 | 7 | 16 | 20 | 21 | 22 | 1018 | 1068 | 1111 | 30023 | 34235 | 34236
    )
}

pub(crate) fn admit(raw: &str) -> Result<Event, SocialError> {
    if raw.len() > MAX_CONTACT_LIST_BYTES {
        return Err(SocialError::InvalidEvent);
    }
    let event = Event::from_json(raw).map_err(|_| SocialError::InvalidEvent)?;
    validate(&event)?;
    Ok(event)
}

pub(crate) fn validate(event: &Event) -> Result<PublicEventClass, SocialError> {
    let class = validate_event_payload(event)?;
    if event.as_json().len() > event_byte_limit(event.kind) {
        return Err(SocialError::InvalidEvent);
    }
    event.verify().map_err(|_| SocialError::InvalidSignature)?;
    Ok(class)
}

fn validate_event_payload(event: &Event) -> Result<PublicEventClass, SocialError> {
    let class = validate_payload(event.kind, event.created_at, &event.tags, &event.content)?;
    if crate::lists::is_list(event.kind) && !crate::lists::encrypted_payload(&event.content, true) {
        return Err(SocialError::InvalidEvent);
    }
    if event.kind == Kind::Repost && !event.content.is_empty() {
        let embedded = Event::from_json(&event.content).map_err(|_| SocialError::InvalidEvent)?;
        let mut authors = event.tags.public_keys().peekable();
        if embedded.kind != Kind::TextNote
            || !event.tags.event_ids().any(|id| id == embedded.id)
            || (authors.peek().is_some() && !authors.any(|key| key == embedded.pubkey))
        {
            return Err(SocialError::InvalidEvent);
        }
    }
    Ok(class)
}

/// Use the same size envelope, secret and tag checks as public posts.
/// Only fields that MDK can merge under the account writer lock cross FFI.
pub(crate) fn validate_identity_document(
    account: nostr::prelude::PublicKey,
    kind: Kind,
    tags: Vec<Tag>,
    content: String,
) -> Result<(Vec<Vec<String>>, String), SocialError> {
    let mut envelope = UnsignedEvent::new(
        account,
        crate::time::to_nostr(crate::time::now()),
        kind,
        tags,
        content,
    );
    envelope.ensure_id();
    validate_unsigned(&envelope)?;
    Ok((
        envelope
            .tags
            .iter()
            .map(|tag| tag.as_slice().to_vec())
            .collect(),
        envelope.content,
    ))
}

pub(crate) fn validate_unsigned(event: &UnsignedEvent) -> Result<(), SocialError> {
    validate_payload(event.kind, event.created_at, &event.tags, &event.content)?;
    if event.tags.iter().any(|tag| tag.kind() == "expiration")
        || crate::content::contains_secret_identifier(&event.content)
        || event.tags.iter().any(|tag| {
            tag.as_slice()
                .iter()
                .any(|value| crate::content::contains_secret_identifier(value))
        })
    {
        return Err(SocialError::InvalidEvent);
    }
    if event.as_json().len() > event_byte_limit(event.kind) - 256 {
        return Err(SocialError::InvalidEvent);
    }
    event.verify_id().map_err(|_| SocialError::InvalidEvent)
}

pub(crate) fn event_byte_limit(kind: Kind) -> usize {
    if kind == Kind::ContactList {
        MAX_CONTACT_LIST_BYTES
    } else {
        MAX_EVENT_BYTES
    }
}

fn validate_payload(
    kind: Kind,
    created_at: Timestamp,
    tags: &[Tag],
    content: &str,
) -> Result<PublicEventClass, SocialError> {
    let class = classify(kind)?;
    let latest = crate::time::shift(crate::time::now(), jiff::SignedDuration::from_mins(10));
    if (matches!(kind, Kind::TextNote | Kind::Comment)
        && tags.iter().any(|tag| tag.kind() == "private"))
        || created_at > crate::time::to_nostr(latest)
        || tags.len()
            > if kind == Kind::ContactList {
                8192
            } else if crate::lists::is_list(kind) {
                512
            } else {
                128
            }
        || tags.iter().any(|tag| {
            let fields = tag.as_slice();
            fields.len() > 16
                || fields
                    .iter()
                    .any(|field| field.len() > 4096 || field.contains('\0'))
        })
        || content.contains('\0')
    {
        return Err(SocialError::InvalidEvent);
    }
    if kind.is_addressable()
        && !tags
            .iter()
            .any(|tag| matches!(tag.as_slice(), [name, _, ..] if name == "d"))
    {
        return Err(SocialError::InvalidEvent);
    }
    Ok(class)
}

pub(crate) fn wins(candidate: &Event, current: &Event) -> bool {
    candidate.created_at > current.created_at
        || (candidate.created_at == current.created_at && candidate.id < current.id)
}

pub(crate) fn replacement_filter(coordinate: &Coordinate) -> Filter {
    let filter = Filter::new()
        .author(coordinate.public_key)
        .kind(coordinate.kind);
    if coordinate.kind.is_addressable() {
        filter.identifier(coordinate.identifier.clone())
    } else {
        filter
    }
}

pub(crate) fn coordinate(event: &Event) -> Option<Coordinate> {
    if event.kind.is_replaceable() {
        // A d tag on a non-addressable replaceable event does not define its identity.
        Some(Coordinate::new(event.kind, event.pubkey))
    } else {
        event.coordinate()
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub(crate) enum WithdrawalTarget {
    Event(EventId),
    Address(Coordinate),
}

impl WithdrawalTarget {
    pub(crate) fn parse(tag: &Tag, author: PublicKey) -> Option<Self> {
        let [name, value, ..] = tag.as_slice() else {
            return None;
        };
        match name.as_str() {
            "e" => EventId::from_hex(value).ok().map(Self::Event),
            "a" => Coordinate::parse(value)
                .ok()
                .filter(|address| {
                    address.public_key == author
                        && (address.kind.is_addressable()
                            || address.kind.is_replaceable() && address.identifier.is_empty())
                })
                .map(Self::Address),
            _ => None,
        }
    }

    pub(crate) fn for_event(event: &Event) -> impl Iterator<Item = Self> {
        std::iter::once(Self::Event(event.id)).chain(coordinate(event).map(Self::Address))
    }

    pub(crate) fn key(&self) -> String {
        match self {
            Self::Event(id) => id.to_hex(),
            Self::Address(address) => address.to_string(),
        }
    }

    pub(crate) fn applies_through(&self, requested_at: Timestamp, created_at: Timestamp) -> bool {
        matches!(self, Self::Event(_)) || requested_at >= created_at
    }
}

pub(crate) fn supported_kinds() -> impl Iterator<Item = Kind> {
    PUBLIC_KINDS.iter().copied().map(Kind::from)
}

#[derive(uniffi::Record)]
pub struct EventReference {
    pub event_id: Option<String>,
    pub coordinate: Option<String>,
    pub public_key: Option<String>,
    pub relay_hint: Option<String>,
}

#[derive(uniffi::Record)]
pub struct PublicEventInfo {
    pub id: String,
    pub author: String,
    pub kind: u16,
    pub class: PublicEventClass,
    pub coordinate: Option<String>,
    pub expired: bool,
    pub withdrawn: bool,
    pub references: Vec<EventReference>,
}

impl PublicEventInfo {
    pub(crate) fn from_verified(event: &Event, allow_loopback: bool) -> Result<Self, SocialError> {
        let references = event
            .tags
            .iter()
            .filter_map(|tag| {
                let [name, value, rest @ ..] = tag.as_slice() else {
                    return None;
                };
                let mut reference = EventReference {
                    event_id: None,
                    coordinate: None,
                    public_key: None,
                    relay_hint: rest
                        .first()
                        .and_then(|hint| crate::relay::canonical_url(hint, allow_loopback).ok()),
                };
                match name.as_str() {
                    "e" | "E" => reference.event_id = Some(EventId::from_hex(value).ok()?.to_hex()),
                    "q" => match crate::presentation::quote_reference(tag)?.target {
                        crate::presentation::Target::Event(id) => {
                            reference.event_id = Some(id.to_hex())
                        }
                        crate::presentation::Target::Address(address) => {
                            reference.coordinate = Some(address.to_string())
                        }
                        crate::presentation::Target::External(_) => return None,
                    },
                    "a" | "A" => {
                        let coordinate = Coordinate::parse(value).ok()?;
                        coordinate.public_key.xonly().ok()?;
                        if !(coordinate.kind.is_replaceable() || coordinate.kind.is_addressable()) {
                            return None;
                        }
                        reference.coordinate = Some(coordinate.to_string());
                    }
                    "p" | "P" => {
                        let key = PublicKey::from_hex(value).ok()?;
                        key.xonly().ok()?;
                        reference.public_key = Some(key.to_hex());
                    }
                    _ => return None,
                }
                Some(reference)
            })
            .collect();
        Ok(Self {
            id: event.id.to_hex(),
            author: event.pubkey.to_hex(),
            kind: event.kind.as_u16(),
            class: classify(event.kind)?,
            coordinate: coordinate(event).map(|coordinate| coordinate.to_string()),
            expired: event.is_expired(),
            withdrawn: false,
            references,
        })
    }
}
