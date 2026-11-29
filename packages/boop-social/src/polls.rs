use std::collections::{BTreeMap, BTreeSet};
use std::sync::Arc;

use nostr::nips::nip88::{Nip88Tag, Poll, PollOption, PollResponse, PollType};
use nostr::prelude::{
    Event, EventId, FinalizeUnsignedEvent, IntoEventBuilder, Kind, PublicKey, RelayUrl, Tag,
    Timestamp,
};

use crate::{PostVisibility, Publication, SocialCancellation, SocialError, SocialSession};

#[derive(Clone, Debug, PartialEq, Eq, uniffi::Record)]
pub struct PollChoice {
    pub id: String,
    pub label: String,
}

#[derive(Clone, Debug, PartialEq, Eq, uniffi::Record)]
pub struct PollResult {
    pub choice: PollChoice,
    pub known_votes: u32,
    pub selected: bool,
}

#[derive(Clone, Debug, PartialEq, Eq, uniffi::Record)]
pub struct PollView {
    pub multiple: bool,
    pub ends_at: Option<u64>,
    pub choices: Vec<PollResult>,
    pub scan_limited: bool,
}

#[derive(uniffi::Record)]
pub struct PollDraft {
    pub question: String,
    pub choices: Vec<PollChoice>,
    pub multiple: bool,
    pub ends_at: Option<u64>,
    pub relays: Vec<String>,
}

fn valid_option(id: &str, label: &str) -> bool {
    (1..=64).contains(&id.len())
        && id.bytes().all(|byte| byte.is_ascii_alphanumeric())
        && crate::lists::safe_text(label, 300)
}

fn parse(event: &Event) -> Option<Poll> {
    if event.kind != Kind::Poll {
        return None;
    }
    let mut poll = Poll::from_event(event).ok()?;
    let mut ids = BTreeSet::new();
    poll.options
        .retain(|choice| valid_option(&choice.id, &choice.text) && ids.insert(choice.id.clone()));
    poll.options.truncate(32);
    (poll.options.len() >= 2).then_some(poll)
}

pub(crate) fn project(
    event: &Event,
    responses: &[&Event],
    viewer: PublicKey,
    visibility: impl Fn(&Event) -> PostVisibility,
    scan_limited: bool,
) -> Option<PollView> {
    let poll = parse(event)?;
    let mut votes: BTreeMap<PublicKey, &Event> = BTreeMap::new();
    for response in responses.iter().copied().filter(|response| {
        response.created_at >= event.created_at
            && poll.ends_at.is_none_or(|ends| response.created_at <= ends)
            && visibility(response).visible()
    }) {
        if votes
            .get(&response.pubkey)
            .is_none_or(|old| crate::protocol::wins(response, old))
        {
            votes.insert(response.pubkey, response);
        }
    }
    let multiple = poll.r#type == PollType::MultipleChoice;
    let mut summary: BTreeMap<String, (u32, bool)> = BTreeMap::new();
    for (author, response) in votes {
        let mut seen = BTreeSet::new();
        let selections = response
            .tags
            .iter()
            .filter_map(|tag| match Nip88Tag::try_from(tag).ok()? {
                Nip88Tag::PollResponse(choice) => Some(choice),
                _ => None,
            })
            .take(if multiple { response.tags.len() } else { 1 })
            .filter(|choice| {
                poll.options.iter().any(|option| option.id == *choice)
                    && seen.insert(choice.clone())
            })
            .take(32);
        for choice in selections {
            let entry = summary.entry(choice).or_default();
            entry.0 += 1;
            entry.1 |= author == viewer;
        }
    }
    Some(PollView {
        multiple,
        ends_at: poll.ends_at.map(|ends| ends.as_secs()),
        choices: poll
            .options
            .into_iter()
            .map(|option| {
                let (known_votes, selected) = summary.remove(&option.id).unwrap_or_default();
                PollResult {
                    choice: PollChoice {
                        id: option.id,
                        label: option.text,
                    },
                    known_votes,
                    selected,
                }
            })
            .collect(),
        scan_limited,
    })
}

#[uniffi::export]
impl SocialSession {
    pub async fn publish_poll(
        self: Arc<Self>,
        token: String,
        draft: PollDraft,
        cancellation: Arc<SocialCancellation>,
    ) -> Result<Publication, SocialError> {
        if !crate::lists::safe_text(&draft.question, 2048)
            || !(2..=32).contains(&draft.choices.len())
            || !(1..=8).contains(&draft.relays.len())
            || draft
                .choices
                .iter()
                .any(|choice| !valid_option(&choice.id, &choice.label))
            || draft
                .choices
                .iter()
                .map(|choice| &choice.id)
                .collect::<BTreeSet<_>>()
                .len()
                != draft.choices.len()
        {
            return Err(SocialError::InvalidEvent);
        }
        let urls = draft
            .relays
            .iter()
            .map(|url| crate::relay::canonical_url(url, self.options.allow_loopback_relay))
            .collect::<Result<BTreeSet<_>, _>>()?;
        let poll = Poll {
            title: draft.question,
            r#type: if draft.multiple {
                PollType::MultipleChoice
            } else {
                PollType::SingleChoice
            },
            ends_at: draft.ends_at.map(Timestamp::from_secs),
            options: draft
                .choices
                .into_iter()
                .map(|choice| PollOption {
                    id: choice.id,
                    text: choice.label,
                })
                .collect(),
            relays: urls
                .iter()
                .map(|url| RelayUrl::parse(url).map_err(|_| SocialError::UnsafeRelay))
                .collect::<Result<_, _>>()?,
        };
        let ends_at = poll.ends_at;
        self.run(cancellation, move |session, op, _| async move {
            let signer = session.account_signer()?;
            let mut unsigned = poll.finalize_unsigned(signer.account);
            let request = serde_json::to_string(&(1068u16, &unsigned.content, &unsigned.tags))
                .map_err(|_| SocialError::InvalidEvent)?;
            if let Some(existing) = session
                .with_store(&op, |store| {
                    crate::publication::status_for_request(&store.private, &token, &request)
                })
                .await?
            {
                return Ok(existing);
            }
            if ends_at.is_some_and(|ends| ends <= Timestamp::now()) {
                return Err(SocialError::InvalidEvent);
            }
            unsigned.ensure_id();
            crate::protocol::validate_unsigned(&unsigned)?;
            session
                .enqueue_to(&op, &token, &request, &unsigned, urls)
                .await
        })
        .await
    }

    pub async fn vote_in_poll(
        self: Arc<Self>,
        token: String,
        poll_id: String,
        mut choices: Vec<String>,
        cancellation: Arc<SocialCancellation>,
    ) -> Result<Publication, SocialError> {
        let id = EventId::from_hex(&poll_id).map_err(|_| SocialError::InvalidEvent)?;
        if choices.len() > 128 || choices.iter().any(|id| !valid_option(id, "vote")) {
            return Err(SocialError::InvalidEvent);
        }
        choices.sort_unstable();
        choices.dedup();
        if !(1..=32).contains(&choices.len()) {
            return Err(SocialError::InvalidEvent);
        }
        let request = serde_json::to_string(&(1018u16, id, &choices))
            .map_err(|_| SocialError::InvalidEvent)?;
        self.run(cancellation, move |session, op, _| async move {
            if let Some(existing) = session
                .with_store(&op, |store| {
                    crate::publication::status_for_request(&store.private, &token, &request)
                })
                .await?
            {
                return Ok(existing);
            }
            let event = session
                .with_store(&op, |store| {
                    let public = store.public()?;
                    let event = public.typed_event(id)?.ok_or(SocialError::InvalidEvent)?;
                    if event.is_expired() || store.withdrawn(&event)? {
                        return Err(SocialError::InvalidEvent);
                    }
                    Ok(event)
                })
                .await?;
            let poll = parse(&event).ok_or(SocialError::InvalidEvent)?;
            if poll.ends_at.is_some_and(|ends| ends < Timestamp::now())
                || choices
                    .iter()
                    .any(|choice| !poll.options.iter().any(|option| option.id == *choice))
            {
                return Err(SocialError::InvalidEvent);
            }
            let response = match poll.r#type {
                PollType::SingleChoice if choices.len() == 1 => PollResponse::SingleChoice {
                    poll_id: id,
                    response: choices.remove(0),
                },
                PollType::MultipleChoice => PollResponse::MultipleChoice {
                    poll_id: id,
                    responses: choices,
                },
                _ => return Err(SocialError::InvalidEvent),
            };
            let signer = session.account_signer()?;
            let mut unsigned = response
                .into_event_builder()
                .tag(Tag::public_key(event.pubkey))
                .finalize_unsigned(signer.account);
            if unsigned.created_at < event.created_at
                || poll.ends_at.is_some_and(|ends| unsigned.created_at > ends)
            {
                return Err(SocialError::InvalidEvent);
            }
            unsigned.ensure_id();
            crate::protocol::validate_unsigned(&unsigned)?;
            let mut seen = BTreeSet::new();
            let urls = poll
                .relays
                .iter()
                .filter_map(|url| {
                    crate::relay::canonical_url(url.as_str(), session.options.allow_loopback_relay)
                        .ok()
                })
                .filter(|url| seen.insert(url.clone()))
                .take(8)
                .collect();
            session
                .enqueue_to(&op, &token, &request, &unsigned, urls)
                .await
        })
        .await
    }
}
