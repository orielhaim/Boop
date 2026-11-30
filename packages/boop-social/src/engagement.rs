use std::collections::{BTreeMap, BTreeSet, HashSet};
use std::sync::Arc;

use nostr::prelude::{Event, Filter, PublicKey};

use crate::compose::{interaction_view, read_target};
use crate::presentation::{
    ReadView, Target, reaction_label, reaction_target, reference_filters, repost_reference,
};
use crate::{
    ContentTarget, ReactionLabel, RelayReadCoverage, SocialCancellation, SocialError, SocialSession,
};

#[derive(Clone, Copy, Debug, PartialEq, Eq, uniffi::Enum, serde::Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum EngagementDetailKind {
    Reactions,
    Reposts,
}

#[derive(Clone, Debug, PartialEq, Eq, uniffi::Record, serde::Serialize)]
pub struct EngagementDetail {
    pub event_id: String,
    pub author: String,
    pub created_at: u64,
    pub reaction: Option<ReactionLabel>,
}

#[derive(Clone, Debug, uniffi::Record, serde::Serialize)]
pub struct EngagementDetails {
    pub entries: Vec<EngagementDetail>,
    pub scan_limited: bool,
    pub relay_coverage: Vec<RelayReadCoverage>,
}

pub(crate) fn batch(filters: Vec<Filter>) -> Vec<Filter> {
    let mut authors = BTreeMap::<_, (Filter, BTreeSet<PublicKey>)>::new();
    let mut tags = BTreeMap::<_, (Filter, BTreeSet<String>)>::new();
    let mut result = Vec::new();
    for mut filter in filters {
        if filter.generic_tags.is_empty()
            && let Some(values) = filter.authors.take()
        {
            authors
                .entry(filter.as_json())
                .or_insert_with(|| (filter, BTreeSet::new()))
                .1
                .extend(values);
        } else if filter.authors.is_none() && filter.generic_tags.len() == 1 {
            let (tag, values) = filter.generic_tags.pop_first().expect("one tag filter");
            tags.entry((filter.as_json(), tag))
                .or_insert_with(|| (filter, BTreeSet::new()))
                .1
                .extend(values);
        } else {
            result.push(filter);
        }
    }
    const BATCH: usize = 16;
    for (filter, values) in authors.into_values() {
        let values = values.into_iter().collect::<Vec<_>>();
        result.extend(
            values
                .chunks(BATCH)
                .map(|keys| filter.clone().authors(keys.iter().copied())),
        );
    }
    for ((_, tag), (filter, values)) in tags {
        let values = values.into_iter().collect::<Vec<_>>();
        result.extend(
            values
                .chunks(BATCH)
                .map(|values| filter.clone().custom_tags(tag, values.iter().cloned())),
        );
    }
    result
}

impl EngagementDetailKind {
    fn filters(self, target: &Event) -> Vec<Filter> {
        let kinds: &[u16] = match self {
            Self::Reactions => &[7],
            Self::Reposts => &[6, 16],
        };
        reference_filters(
            Target::aliases(target).collect::<Vec<_>>().iter(),
            &[('e', kinds), ('a', kinds)],
        )
    }

    fn project(
        self,
        read: &ReadView<'_>,
        target: &Event,
        limit: usize,
    ) -> Result<EngagementDetails, SocialError> {
        let (events, mut scan_limited) = read.read_related(&self.filters(target), 256)?;
        let withdrawals = read.withdrawals(&events.iter().collect::<Vec<_>>())?;
        let mut reactions = HashSet::<(PublicKey, ReactionLabel)>::new();
        let mut entries = Vec::new();
        for event in events {
            if withdrawals.contains(&event.id) || event.is_expired() || !read.permits_post(&event) {
                continue;
            }
            let reaction = match self {
                Self::Reactions => {
                    if !reaction_target(&event).is_some_and(|reference| reference.matches(target)) {
                        continue;
                    }
                    let Some(label) = reaction_label(&event) else {
                        continue;
                    };
                    if !reactions.insert((event.pubkey, label.clone())) {
                        continue;
                    }
                    Some(label)
                }
                Self::Reposts => {
                    if !repost_reference(&event).is_some_and(|reference| reference.matches(target))
                    {
                        continue;
                    }
                    None
                }
            };
            if entries.len() == limit {
                scan_limited = true;
                break;
            }
            entries.push(EngagementDetail {
                event_id: event.id.to_hex(),
                author: event.pubkey.to_hex(),
                created_at: event.created_at.as_secs(),
                reaction,
            });
        }
        Ok(EngagementDetails {
            entries,
            scan_limited,
            relay_coverage: Vec::new(),
        })
    }
}

#[uniffi::export]
impl SocialSession {
    /// Inspect verified actors for one post. A refresh reads a bounded sample
    /// from applicable relays and reports coverage separately from local rows.
    pub async fn engagement_details(
        self: Arc<Self>,
        target: ContentTarget,
        kind: EngagementDetailKind,
        limit: u32,
        refresh: bool,
        cancellation: Arc<SocialCancellation>,
    ) -> Result<EngagementDetails, SocialError> {
        if !(1..=100).contains(&limit) {
            return Err(SocialError::InvalidConfiguration);
        }
        let target = Target::parse(&target)?;
        self.run(
            cancellation,
            move |session, operation, network| async move {
                session.ensure_blocks(&operation).await?;
                let viewer = session.account_signer()?.account;
                let mut coverage = Vec::new();
                if refresh {
                    let (filters, routing, author, hints) = session
                        .with_store(&operation, |store| {
                            let read = interaction_view(store, viewer, &operation)?;
                            let event = read_target(&read, &target)?;
                            let hints = read
                                .db
                                .get_note_by_id(&read.transaction, event.id.as_bytes())
                                .map_err(crate::storage::public_error)?
                                .relays(&read.transaction)
                                .take(4)
                                .map(str::to_owned)
                                .collect::<Vec<_>>();
                            Ok((
                                kind.filters(&event),
                                crate::routing::Routing::load(store, &[event.pubkey])?,
                                event.pubkey,
                                hints,
                            ))
                        })
                        .await?;
                    let routes = operation
                        .wait(routing.interaction_relays(
                            author,
                            &hints,
                            session.options.allow_loopback_relay,
                        ))
                        .await?;
                    coverage = crate::sync::read_interactive(
                        &session,
                        &network,
                        routes.into_iter(),
                        &filters,
                        &operation,
                    )
                    .await;
                }
                session
                    .with_store(&operation, |store| {
                        let read = interaction_view(store, viewer, &operation)?;
                        let event = read_target(&read, &target)?;
                        let mut details = kind.project(&read, &event, limit as usize)?;
                        details.relay_coverage = coverage;
                        Ok(details)
                    })
                    .await
            },
        )
        .await
    }
}
