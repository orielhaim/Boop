use std::collections::{BTreeMap, BTreeSet};
use std::sync::Arc;

use nostr::nips::nip88::{Nip88Tag, Poll, PollOption, PollResponse, PollType};
use nostr::prelude::{
    Event, EventId, Filter, FinalizeUnsignedEvent, IntoEventBuilder, Kind, PublicKey, RelayUrl,
    Tag, Timestamp,
};

use crate::{PostVisibility, Publication, SocialCancellation, SocialError, SocialSession};

pub(crate) const MAX_RELAYS: usize = 8;

#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct VoteScope {
    pub(crate) poll_id: EventId,
    pub(crate) filter: Filter,
    pub(crate) relays: Vec<RelayUrl>,
    all_relays_parsed: bool,
}

impl VoteScope {
    pub(crate) fn routes(&self, allow_loopback: bool) -> (BTreeSet<String>, bool) {
        let mut all_admitted = self.all_relays_parsed;
        let mut urls = BTreeSet::new();
        for relay in &self.relays {
            match crate::relay::canonical_url(relay.as_str(), allow_loopback) {
                Ok(url) if urls.contains(&url) || urls.len() < MAX_RELAYS => {
                    urls.insert(url);
                }
                _ => all_admitted = false,
            }
        }
        let complete = all_admitted && !urls.is_empty();
        (urls, complete)
    }
}

#[derive(Clone, Debug, PartialEq, Eq, uniffi::Record, serde::Serialize, serde::Deserialize)]
pub struct PollChoice {
    pub id: String,
    pub label: String,
}

#[derive(Clone, Debug, PartialEq, Eq, uniffi::Record, serde::Serialize)]
pub struct PollResult {
    pub choice: PollChoice,
    pub known_votes: u32,
    pub selected: bool,
}

#[derive(Clone, Debug, PartialEq, Eq, uniffi::Record, serde::Serialize)]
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

#[derive(Clone, Debug, PartialEq, Eq, uniffi::Record, serde::Serialize, serde::Deserialize)]
pub struct PollComposition {
    #[serde(flatten)]
    pub extras: crate::PostExtras,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub title: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub summary: Option<String>,
    pub question: String,
    pub choices: Vec<PollChoice>,
    pub multiple: bool,
    pub ends_at: Option<u64>,
}

impl PollComposition {
    // Allow unfinished content in the encrypted editor.
    pub(crate) fn check_draft(&self) -> Result<(), SocialError> {
        if self.question.len() > 2048
            || self.choices.len() > 32
            || self
                .choices
                .iter()
                .any(|choice| choice.label.len() > 300 || !valid_option(&choice.id, "vote"))
        {
            return Err(SocialError::InvalidEvent);
        }
        Ok(())
    }

    pub(crate) fn build(
        self,
        relays: Vec<String>,
        allow_loopback: bool,
    ) -> Result<(Poll, BTreeSet<String>), SocialError> {
        if self.question.trim().is_empty()
            || self.question.len() > 2048
            || self
                .question
                .chars()
                .any(|ch| ch.is_control() && !matches!(ch, '\n' | '\r' | '\t'))
            || crate::content::contains_secret_identifier(&self.question)
            || !(2..=32).contains(&self.choices.len())
            || !(1..=MAX_RELAYS).contains(&relays.len())
            || self
                .choices
                .iter()
                .any(|choice| !valid_option(&choice.id, &choice.label))
            || self
                .choices
                .iter()
                .map(|choice| &choice.id)
                .collect::<BTreeSet<_>>()
                .len()
                != self.choices.len()
        {
            return Err(SocialError::InvalidEvent);
        }
        let urls = relays
            .into_iter()
            .map(|url| crate::relay::canonical_url(&url, allow_loopback))
            .collect::<Result<BTreeSet<_>, _>>()?;
        let poll = Poll {
            title: self.question,
            r#type: if self.multiple {
                PollType::MultipleChoice
            } else {
                PollType::SingleChoice
            },
            ends_at: self.ends_at.map(Timestamp::from_secs),
            options: self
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
        Ok((poll, urls))
    }
}

fn valid_option(id: &str, label: &str) -> bool {
    (1..=64).contains(&id.len())
        && id.bytes().all(|byte| byte.is_ascii_alphanumeric())
        && crate::lists::safe_text(label, 300)
}

pub(crate) fn parse(event: &Event) -> Option<Poll> {
    if event.kind != Kind::Poll {
        return None;
    }
    let mut poll = Poll::from_event(event).ok()?;
    for tag in event.tags.iter() {
        match tag.kind() {
            "endsAt"
                if !matches!(
                    Nip88Tag::try_from(tag),
                    Ok(Nip88Tag::PollEndsAt(end)) if Some(end) == poll.ends_at
                ) =>
            {
                return None;
            }
            "polltype"
                if !matches!(
                    Nip88Tag::try_from(tag),
                    Ok(Nip88Tag::PollType(kind)) if kind == poll.r#type
                ) =>
            {
                return None;
            }
            _ => {}
        }
    }
    let mut ids = BTreeSet::new();
    poll.options
        .retain(|choice| valid_option(&choice.id, &choice.text) && ids.insert(choice.id.clone()));
    let valid_bounds = poll.ends_at.is_none_or(|end| end >= event.created_at);
    (valid_bounds && poll.options.len() >= 2).then_some(poll)
}

pub(crate) fn vote_scope(event: &Event, poll: &Poll) -> VoteScope {
    VoteScope {
        poll_id: event.id,
        filter: vote_filter(event, poll),
        relays: poll.relays.clone(),
        all_relays_parsed: event
            .tags
            .iter()
            .filter(|tag| tag.kind() == "relay")
            .count()
            == poll.relays.len(),
    }
}

pub(crate) fn vote_filter(event: &Event, poll: &Poll) -> Filter {
    let mut filter = Filter::new()
        .kind(Kind::PollResponse)
        .event(event.id)
        .since(event.created_at);
    if let Some(ends) = poll.ends_at {
        filter = filter.until(ends);
    }
    filter
}

pub(crate) fn response_target(response: &Event) -> Option<EventId> {
    if response.kind != Kind::PollResponse {
        return None;
    }
    let mut references = response.tags.iter().filter(|tag| tag.kind() == "e");
    let id = EventId::from_hex(references.next()?.content()?).ok()?;
    references.next().is_none().then_some(id)
}

pub(crate) fn selections<'a>(
    event: &Event,
    poll: &'a Poll,
    response: &'a Event,
) -> impl Iterator<Item = String> + 'a {
    let limit = if response.created_at < event.created_at
        || poll.ends_at.is_some_and(|ends| response.created_at > ends)
    {
        0
    } else if poll.r#type == PollType::SingleChoice {
        1
    } else {
        usize::MAX
    };
    response
        .tags
        .iter()
        .filter(|tag| tag.kind() == "response")
        .take(limit)
        .filter_map(|tag| match Nip88Tag::try_from(tag).ok()? {
            Nip88Tag::PollResponse(choice)
                if poll.options.iter().any(|option| option.id == choice) =>
            {
                Some(choice)
            }
            _ => None,
        })
}

pub(crate) fn project(
    event: &Event,
    poll: Poll,
    responses: &[&Event],
    viewer: PublicKey,
    visibility: impl Fn(&Event) -> PostVisibility,
    scan_limited: bool,
) -> PollView {
    let multiple = poll.r#type == PollType::MultipleChoice;
    let mut votes: BTreeMap<PublicKey, (&Event, BTreeSet<String>)> = BTreeMap::new();
    for &response in responses {
        if !visibility(response).visible()
            || votes
                .get(&response.pubkey)
                .is_some_and(|(old, _)| !crate::protocol::wins(response, old))
        {
            continue;
        }
        let selections: BTreeSet<_> = selections(event, &poll, response).collect();
        if !selections.is_empty() {
            votes.insert(response.pubkey, (response, selections));
        }
    }
    let mut summary: BTreeMap<String, (u32, bool)> = BTreeMap::new();
    for (author, (_, selections)) in votes {
        for choice in selections {
            let entry = summary.entry(choice).or_default();
            entry.0 += 1;
            entry.1 |= author == viewer;
        }
    }
    PollView {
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
    }
}

#[uniffi::export]
impl SocialSession {
    pub async fn publish_poll(
        self: Arc<Self>,
        token: String,
        draft: PollDraft,
        cancellation: Arc<SocialCancellation>,
    ) -> Result<Publication, SocialError> {
        let (poll, urls) = PollComposition {
            extras: crate::PostExtras::default(),
            title: None,
            summary: None,
            question: draft.question,
            choices: draft.choices,
            multiple: draft.multiple,
            ends_at: draft.ends_at,
        }
        .build(draft.relays, self.options.allow_loopback_relay)?;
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
            session.ensure_blocks(&op).await?;
            let account = session.account_signer()?.account;
            let event = session
                .with_store(&op, |store| {
                    let read = crate::compose::interaction_view(store, account, &op)?;
                    crate::compose::read_target(&read, &crate::presentation::Target::Event(id))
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
            let mut unsigned = response
                .into_event_builder()
                .tag(Tag::public_key(event.pubkey))
                .finalize_unsigned(account);
            if unsigned.created_at < event.created_at
                || poll.ends_at.is_some_and(|ends| unsigned.created_at > ends)
            {
                return Err(SocialError::InvalidEvent);
            }
            unsigned.ensure_id();
            crate::protocol::validate_unsigned(&unsigned)?;
            let (urls, _) = vote_scope(&event, &poll).routes(session.options.allow_loopback_relay);
            if urls.is_empty() {
                return Err(SocialError::UnsafeRelay);
            }
            session
                .enqueue_to(&op, &token, &request, &unsigned, urls)
                .await
        })
        .await
    }
}
