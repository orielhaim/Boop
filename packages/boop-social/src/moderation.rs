use crate::graph::Neighborhood;
use std::collections::{BTreeSet, HashSet};
use std::sync::Arc;
use std::sync::atomic::Ordering;
use std::time::Duration;

use aho_corasick::AhoCorasick;
use nostr::nips::nip56::Report;
use nostr::prelude::{Coordinate, Event, EventId, Kind, PublicKey, Tag, Timestamp, UnsignedEvent};
use rusqlite::{Connection, OptionalExtension};
use serde::{Deserialize, Serialize};
use tokio_util::sync::CancellationToken;
use unicode_segmentation::UnicodeSegmentation;

use crate::presentation::{PostVisibility, Target, reply_references};
use crate::runtime::Operation;
use crate::{Publication, SocialCancellation, SocialError, SocialSession};

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize, uniffi::Enum)]
pub enum SensitiveMediaPolicy {
    Show,
    Warn,
    #[default]
    Hide,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, uniffi::Record)]
pub struct ModerationSettings {
    pub muted_authors: Vec<String>,
    pub muted_words: Vec<String>,
    pub muted_hashtags: Vec<String>,
    pub hidden_events: Vec<String>,
    pub excluded_kinds: Vec<u16>,
    pub sensitive_media: SensitiveMediaPolicy,
    pub filter_spam: bool,
    #[serde(default)]
    pub max_social_distance: Option<u8>,
}

impl Default for ModerationSettings {
    fn default() -> Self {
        Self {
            muted_authors: Vec::new(),
            muted_words: Vec::new(),
            muted_hashtags: Vec::new(),
            hidden_events: Vec::new(),
            excluded_kinds: Vec::new(),
            sensitive_media: SensitiveMediaPolicy::Hide,
            filter_spam: true,
            max_social_distance: None,
        }
    }
}

#[derive(Clone, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub(crate) enum ModerationChange {
    ListEntry {
        list: ModerationList,
        value: String,
        present: bool,
    },
    SensitiveMedia {
        policy: SensitiveMediaPolicy,
    },
    FilterSpam {
        enabled: bool,
    },
    ExcludedKinds {
        event_kinds: Vec<u16>,
        excluded: bool,
    },
    SocialDistance {
        maximum: Option<u8>,
    },
}

#[derive(Clone, Copy, Deserialize)]
#[serde(rename_all = "snake_case")]
pub(crate) enum ModerationList {
    MutedAuthors,
    MutedWords,
    MutedHashtags,
    HiddenEvents,
}

#[derive(Default)]
pub(crate) struct Moderation {
    settings: ModerationSettings,
    pub(crate) blocks: Option<HashSet<PublicKey>>,
    local: Mutes,
    published: Mutes,
    mute_head: Option<EventId>,
    mute_expiration: Option<jiff::Timestamp>,
    mutes_ready: bool,
    pub(crate) host_mute_list: Option<crate::HostMuteList>,
    host_revision: Option<u64>,
}

#[derive(Default)]
struct Mutes {
    authors: HashSet<PublicKey>,
    events: HashSet<EventId>,
    hashtags: HashSet<String>,
    words: HashSet<String>,
    words_matcher: Option<AhoCorasick>,
}

impl Mutes {
    fn refresh_word_matcher(&mut self) {
        self.words_matcher = (!self.words.is_empty())
            .then(|| AhoCorasick::new(self.words.iter()).ok())
            .flatten();
    }

    fn add(&mut self, tags: impl IntoIterator<Item = impl AsRef<[String]>>) {
        for tag in tags {
            let [name, value, ..] = tag.as_ref() else {
                continue;
            };
            match name.as_str() {
                "p" => self
                    .authors
                    .extend(crate::host::parse_account(&value.to_ascii_lowercase()).ok()),
                "e" => self.events.extend(EventId::from_hex(value).ok()),
                "t" if crate::lists::safe_text(value, 180) => {
                    if let Some(hashtag) = crate::content::normalize_hashtag(value) {
                        self.hashtags.insert(hashtag);
                    }
                }
                "word" => {
                    if let Some(word) = crate::lists::normalize_mute_word(value) {
                        self.words.insert(word);
                    }
                }
                _ => {}
            }
        }
        self.refresh_word_matcher();
    }

    fn matches(&self, event: &Event, include_direct_event: bool) -> bool {
        if self.authors.contains(&event.pubkey)
            || (include_direct_event && self.events.contains(&event.id))
        {
            return true;
        }
        if !self.events.is_empty() {
            let thread = reply_references(event);
            if thread.root.iter().chain(thread.parent.iter()).any(|reference| {
                matches!(&reference.target, Target::Event(id) if self.events.contains(id))
            }) {
                return true;
            }
        }
        let word_match = if !self.words.is_empty() {
            let content = crate::content::unicode_fold(&event.content);
            let boundaries_set: HashSet<_> = content
                .split_word_bound_indices()
                .map(|(index, _)| index)
                .chain([content.len()])
                .collect();
            if let Some(matcher) = &self.words_matcher {
                matcher.find_overlapping_iter(&content).any(|matched| {
                    boundaries_set.contains(&matched.start())
                        && boundaries_set.contains(&matched.end())
                })
            } else {
                self.words.iter().any(|word| {
                    content.match_indices(word).any(|(index, value)| {
                        boundaries_set.contains(&index)
                            && boundaries_set.contains(&(index + value.len()))
                    })
                })
            }
        } else {
            false
        };
        if word_match {
            return true;
        }
        if self.hashtags.is_empty() {
            return false;
        }
        event.tags.iter().any(|tag| {
            matches!(tag.as_slice(), [name, value, ..] if name == "t"
                && crate::content::normalize_hashtag(value).is_some_and(|hashtag| self.hashtags.contains(&hashtag)))
        }) || crate::content::hashtags_in_text(&event.content)
            .iter()
            .any(|hashtag| self.hashtags.contains(hashtag))
    }
}

pub(crate) fn migrate(db: &Connection) -> Result<(), SocialError> {
    db.execute_batch(
        "CREATE TABLE moderation_settings (
        id INTEGER PRIMARY KEY CHECK(id=0), document TEXT NOT NULL
    );",
    )
    .map_err(|_| SocialError::PrivateStorage)
}

impl Moderation {
    pub(crate) fn load(db: &Connection) -> Result<Self, SocialError> {
        let document: Option<String> = db
            .query_row(
                "SELECT document FROM moderation_settings WHERE id=0",
                [],
                |row| row.get(0),
            )
            .optional()
            .map_err(|_| SocialError::PrivateStorage)?;
        let mut state = Self::default();
        if let Some(document) = document {
            let settings =
                serde_json::from_str(&document).map_err(|_| SocialError::PrivateStorage)?;
            state.apply(settings)?;
        }
        Ok(state)
    }

    fn apply(&mut self, mut settings: ModerationSettings) -> Result<(), SocialError> {
        if settings
            .max_social_distance
            .is_some_and(|distance| !(1..=2).contains(&distance))
        {
            return Err(SocialError::InvalidConfiguration);
        }
        if [
            settings.muted_authors.len(),
            settings.muted_words.len(),
            settings.muted_hashtags.len(),
            settings.hidden_events.len(),
            settings.excluded_kinds.len(),
        ]
        .into_iter()
        .any(|len| len > 1024)
        {
            return Err(SocialError::InvalidConfiguration);
        }
        let authors = settings
            .muted_authors
            .iter_mut()
            .map(|key| {
                let author = crate::host::parse_account(key)?;
                *key = author.to_hex();
                Ok(author)
            })
            .collect::<Result<HashSet<_>, SocialError>>()?;
        settings.muted_authors.sort();
        settings.muted_authors.dedup();
        let events = settings
            .hidden_events
            .iter_mut()
            .map(|id| {
                let event = EventId::from_hex(id).map_err(|_| SocialError::InvalidEvent)?;
                *id = event.to_hex();
                Ok(event)
            })
            .collect::<Result<HashSet<_>, SocialError>>()?;
        settings.hidden_events.sort();
        settings.hidden_events.dedup();
        for value in &mut settings.muted_words {
            *value = crate::lists::normalize_mute_word(value)
                .ok_or(SocialError::InvalidConfiguration)?;
        }
        for value in &mut settings.muted_hashtags {
            *value = crate::content::normalize_hashtag(value.trim())
                .ok_or(SocialError::InvalidConfiguration)?;
        }
        settings.muted_words.sort();
        settings.muted_words.dedup();
        settings.muted_hashtags.sort();
        settings.muted_hashtags.dedup();
        settings.excluded_kinds.sort_unstable();
        settings.excluded_kinds.dedup();
        self.local = Mutes {
            authors,
            events,
            hashtags: settings.muted_hashtags.iter().cloned().collect(),
            words: settings.muted_words.iter().cloned().collect(),
            words_matcher: None,
        };
        self.local.refresh_word_matcher();
        self.settings = settings;
        Ok(())
    }

    fn apply_change(&mut self, change: ModerationChange) -> Result<(), SocialError> {
        let mut settings = self.settings.clone();
        match change {
            ModerationChange::ListEntry {
                list,
                value,
                present,
            } => {
                let values = match list {
                    ModerationList::MutedAuthors => &mut settings.muted_authors,
                    ModerationList::MutedWords => &mut settings.muted_words,
                    ModerationList::MutedHashtags => &mut settings.muted_hashtags,
                    ModerationList::HiddenEvents => &mut settings.hidden_events,
                };
                let value = match list {
                    ModerationList::MutedAuthors => crate::host::parse_account(&value)?.to_hex(),
                    ModerationList::HiddenEvents => EventId::from_hex(&value)
                        .map_err(|_| SocialError::InvalidEvent)?
                        .to_hex(),
                    ModerationList::MutedHashtags => crate::content::normalize_hashtag(&value)
                        .ok_or(SocialError::InvalidConfiguration)?,
                    ModerationList::MutedWords => crate::lists::normalize_mute_word(&value)
                        .ok_or(SocialError::InvalidConfiguration)?,
                };
                if present && !values.contains(&value) {
                    values.push(value);
                } else if !present {
                    values.retain(|entry| entry != &value);
                }
            }
            ModerationChange::SensitiveMedia { policy } => settings.sensitive_media = policy,
            ModerationChange::FilterSpam { enabled } => settings.filter_spam = enabled,
            ModerationChange::ExcludedKinds {
                event_kinds,
                excluded,
            } => {
                if event_kinds.is_empty()
                    || event_kinds.len() > 32
                    || event_kinds
                        .iter()
                        .any(|kind| !crate::presentation::POST_KINDS.contains(kind))
                {
                    return Err(SocialError::InvalidConfiguration);
                }
                let mut kinds: BTreeSet<_> = settings.excluded_kinds.into_iter().collect();
                if excluded {
                    kinds.extend(event_kinds);
                } else {
                    for kind in event_kinds {
                        kinds.remove(&kind);
                    }
                }
                settings.excluded_kinds = kinds.into_iter().collect();
            }
            ModerationChange::SocialDistance { maximum } => settings.max_social_distance = maximum,
        }
        self.apply(settings)
    }

    pub(crate) fn set_mutes(&mut self, event: Option<&Event>, private: &[Tag], ready: bool) {
        self.mute_head = event.map(|event| event.id);
        self.mute_expiration =
            event.and_then(|event| crate::time::event_expiration(event.tags.expiration()));
        self.published = Mutes::default();
        if let Some(event) = event {
            self.published
                .add(event.tags.iter().chain(private).map(Tag::as_slice));
        }
        self.mutes_ready = ready;
    }

    pub(crate) fn ready(&self) -> bool {
        self.blocks.is_some()
            && self.mutes_ready
            && self
                .mute_expiration
                .is_none_or(|expiration| expiration > crate::time::now())
    }

    pub(crate) fn next_expiration(&self) -> Option<jiff::Timestamp> {
        self.mute_expiration
    }

    pub(crate) fn invalidate_mutes(&mut self) {
        if self.host_mute_list.is_none() {
            self.mutes_ready = false;
        }
    }

    pub(crate) fn deactivate(&mut self) {
        self.blocks = None;
        self.host_mute_list = None;
        self.host_revision = None;
        self.set_mutes(None, &[], false);
    }

    pub(crate) fn update_host(
        &mut self,
        snapshot: crate::HostModerationSnapshot,
    ) -> Result<bool, SocialError> {
        if self
            .host_revision
            .is_some_and(|revision| revision >= snapshot.revision)
            && self.blocks.is_some()
        {
            return Ok(false);
        }
        let blocks = parse_blocks(&snapshot.blocked)?;
        let mut published = Mutes::default();
        if let Some(list) = &snapshot.mute_list {
            if list
                .event_id
                .as_deref()
                .is_some_and(|id| EventId::from_hex(id).is_err())
                || [&list.public_tags, &list.private_tags]
                    .into_iter()
                    .any(|tags| {
                        tags.len() > 512
                            || tags.iter().any(|tag| {
                                tag.len() > 16 || tag.iter().any(|field| field.len() > 4096)
                            })
                    })
            {
                return Err(SocialError::InvalidEvent);
            }
            published.add(list.public_tags.iter().chain(&list.private_tags));
        }
        if snapshot.mute_list.is_some() || self.host_mute_list.is_some() {
            self.set_mutes(None, &[], false);
            self.published = published;
            self.mutes_ready = snapshot.mute_list.is_some();
        }
        self.host_mute_list = snapshot.mute_list;
        self.host_revision = Some(snapshot.revision);
        self.blocks = Some(blocks);
        Ok(true)
    }

    pub(crate) fn max_social_distance(&self) -> Option<u8> {
        self.settings.max_social_distance
    }

    pub(crate) fn decision(
        &self,
        event: &Event,
        distances: Option<&Neighborhood>,
    ) -> PostVisibility {
        self.decide(event, distances, false)
    }

    pub(crate) fn hidden_preview_allowed(
        &self,
        event: &Event,
        distances: Option<&Neighborhood>,
    ) -> bool {
        self.local.events.contains(&event.id)
            && self.decide(event, distances, true) == PostVisibility::Visible
    }

    fn decide(
        &self,
        event: &Event,
        distances: Option<&Neighborhood>,
        reveal_local_hide: bool,
    ) -> PostVisibility {
        if !self.ready() {
            return PostVisibility::ModerationUnavailable;
        }
        if self
            .blocks
            .as_ref()
            .is_none_or(|blocks| blocks.contains(&event.pubkey))
        {
            return PostVisibility::Blocked;
        }
        if self.settings.excluded_kinds.contains(&event.kind.as_u16()) {
            return PostVisibility::Filtered;
        }
        if let Some(maximum) = self.max_social_distance() {
            match distances.and_then(|distances| distances.get(&event.pubkey)) {
                Some(node) if node.distance() > maximum => return PostVisibility::Filtered,
                Some(_) => {}
                None => return PostVisibility::DistanceUnavailable,
            }
        }
        if !reveal_local_hide && self.local.events.contains(&event.id) {
            return PostVisibility::Hidden;
        }
        if self.local.matches(event, !reveal_local_hide) || self.published.matches(event, true) {
            return PostVisibility::Muted;
        }
        if self.settings.filter_spam
            && crate::presentation::post_kind(event.kind)
            && (event.tags.public_keys().take(33).count() > 32
                || linkify::LinkFinder::new()
                    .links(&event.content)
                    .take(17)
                    .count()
                    > 16)
        {
            return PostVisibility::Filtered;
        }
        if event.tags.iter().any(|tag| tag.kind() == "content-warning") {
            return match self.settings.sensitive_media {
                SensitiveMediaPolicy::Show => PostVisibility::Visible,
                SensitiveMediaPolicy::Warn => PostVisibility::Sensitive,
                SensitiveMediaPolicy::Hide => PostVisibility::Hidden,
            };
        }
        PostVisibility::Visible
    }

    pub(crate) fn author_muted(&self, author: PublicKey) -> bool {
        self.local.authors.contains(&author) || self.published.authors.contains(&author)
    }

    pub(crate) fn settings(&self) -> &ModerationSettings {
        &self.settings
    }

    pub(crate) fn muted_profile_allowed(&self, author: PublicKey) -> bool {
        self.ready()
            && self.local.authors.contains(&author)
            && self
                .blocks
                .as_ref()
                .is_some_and(|blocks| !blocks.contains(&author))
    }

    pub(crate) fn hidden_authors(&self) -> Option<BTreeSet<String>> {
        let mut hidden = self.blocks.clone()?;
        hidden.extend(self.local.authors.iter().copied());
        hidden.extend(self.published.authors.iter().copied());
        Some(hidden.into_iter().map(|key| key.to_hex()).collect())
    }

    /// Discovery is public and independent of feed policy, so suppress explicit blocks and
    /// author mutes before ranking candidates into the bounded result window.
    pub(crate) fn discovery_allowed(&self, author: PublicKey) -> bool {
        self.ready()
            && !self
                .blocks
                .as_ref()
                .is_none_or(|blocks| blocks.contains(&author))
            && !self.author_muted(author)
    }
}

pub(crate) fn refresh_distance(
    store: &mut crate::storage::AccountStore,
    viewer: PublicKey,
    op: &Operation,
) -> Result<(), SocialError> {
    if store.moderation.max_social_distance().is_some() {
        debug_assert_eq!(store.viewer, viewer);
        store.refresh_graph(op)?;
    }
    Ok(())
}

impl SocialSession {
    pub(crate) async fn ensure_blocks(&self, op: &Operation) -> Result<(), SocialError> {
        if self
            .with_store(op, |store| Ok(store.moderation.ready()))
            .await?
        {
            return Ok(());
        }
        if !self
            .with_store(op, |store| Ok(store.moderation.blocks.is_some()))
            .await?
        {
            let signer = self.account_signer()?;
            let snapshot = op
                .wait(async {
                    Ok(signer
                        .host
                        .block_list(self.account.clone(), self.generation)
                        .await?)
                })
                .await
                .map_err(|error| match error {
                    SocialError::IdentityUnavailable | SocialError::HostSigning => {
                        SocialError::ModerationUnavailable
                    }
                    error => error,
                })?;
            let fallback = snapshot.mute_list.is_none();
            self.with_store(op, |store| {
                if store.moderation.update_host(snapshot)? {
                    if fallback {
                        store
                            .lists
                            .0
                            .remove(&Coordinate::new(Kind::MuteList, signer.account));
                    }
                    store.notify_moderation();
                }
                Ok(())
            })
            .await?;
        }
        refresh_mutes(self, op).await
    }

    pub(crate) async fn update_moderation(
        self: Arc<Self>,
        change: ModerationChange,
        cancellation: Arc<SocialCancellation>,
    ) -> Result<(), SocialError> {
        self.run(cancellation, move |session, operation, _| async move {
            session
                .with_store(&operation, |store| {
                    let mut next = Moderation {
                        settings: store.moderation.settings.clone(),
                        ..Default::default()
                    };
                    next.apply_change(change)?;
                    if next.settings == store.moderation.settings {
                        return Ok(());
                    }
                    let document = serde_json::to_string(&next.settings)
                        .map_err(|_| SocialError::PrivateStorage)?;
                    store
                        .private
                        .execute(
                            "INSERT INTO moderation_settings VALUES(0,?1)
                    ON CONFLICT(id) DO UPDATE SET document=excluded.document",
                            [document],
                        )
                        .map_err(|_| SocialError::PrivateStorage)?;
                    store.moderation.settings = next.settings;
                    store.moderation.local = next.local;
                    store.notify_moderation();
                    Ok(())
                })
                .await
        })
        .await
    }
}

fn parse_blocks(keys: &[String]) -> Result<HashSet<PublicKey>, SocialError> {
    if keys.len() > 32_768 {
        return Err(SocialError::InvalidConfiguration);
    }
    keys.iter()
        .map(|key| crate::host::parse_account(key))
        .collect()
}

pub(crate) async fn observe_blocks(session: &SocialSession, stop: CancellationToken) {
    let Ok(signer) = session.account_signer() else {
        return;
    };
    let mut previous = None;
    while !stop.is_cancelled() {
        let op = Operation::background(&stop, None);
        let result = if let Some(revision) = previous {
            op.wait(async {
                Ok(signer
                    .host
                    .observe_block_list(session.account.clone(), session.generation, revision)
                    .await?)
            })
            .await
        } else {
            op.limited_to(session.options.deadline())
                .wait(async {
                    Ok(signer
                        .host
                        .block_list(session.account.clone(), session.generation)
                        .await?)
                })
                .await
        };
        let result = match result {
            Ok(snapshot) => {
                let revision = snapshot.revision;
                if previous.is_some_and(|previous| previous >= revision) {
                    Err(SocialError::IdentityUnavailable)
                } else {
                    session
                        .with_store(&op, |store| {
                            if store.moderation.update_host(snapshot)? {
                                if store.moderation.host_mute_list.is_none() {
                                    store
                                        .lists
                                        .0
                                        .remove(&Coordinate::new(Kind::MuteList, signer.account));
                                }
                                store.notify_moderation();
                            }
                            Ok(())
                        })
                        .await
                        .map(|()| revision)
                }
            }
            Err(error) => Err(error),
        };
        let result = match result {
            Ok(revision) => refresh_mutes(session, &op).await.map(|()| revision),
            Err(error) => Err(error),
        };
        match result {
            Ok(revision) => previous = Some(revision),
            Err(SocialError::Cancelled | SocialError::Retired) => break,
            Err(_) => {
                previous = None;
                let _ = session
                    .with_store(&op, |store| {
                        let was_ready = store.moderation.ready();
                        if store.moderation.blocks.is_some()
                            || store.moderation.host_mute_list.is_some()
                        {
                            store.moderation.deactivate();
                        }
                        if was_ready {
                            store.notify_moderation();
                        }
                        Ok(())
                    })
                    .await;
                tokio::select! {
                    () = stop.cancelled() => break,
                    () = tokio::time::sleep(Duration::from_secs(2)) => {}
                }
            }
        }
    }
}

pub(crate) async fn refresh_mutes(
    session: &SocialSession,
    operation: &Operation,
) -> Result<(), SocialError> {
    let signer = session.account_signer()?;
    let coordinate = Coordinate::new(Kind::MuteList, signer.account);
    let (head, needs_private, revision) = session
        .with_store(operation, |store| {
            if store.moderation.host_mute_list.is_some() {
                return Ok((
                    None,
                    false,
                    store.moderation_revision.load(Ordering::Acquire),
                ));
            }
            let head = crate::lists::visible_private_head(store, &coordinate)?;
            let changed = store.moderation.mute_head != head.as_ref().map(|event| event.id)
                || !store.moderation.mutes_ready
                || store
                    .moderation
                    .mute_expiration
                    .is_some_and(|expiration| expiration <= crate::time::now());
            if changed {
                if head.as_ref().is_none_or(|head| head.content.is_empty()) {
                    store.moderation.set_mutes(head.as_ref(), &[], true);
                    store.lists.0.remove(&coordinate);
                    store.notify_moderation();
                } else if store.moderation.mute_head != head.as_ref().map(|head| head.id) {
                    store.moderation.mute_head = head.as_ref().map(|head| head.id);
                    store.moderation.mutes_ready = false;
                    store.lists.0.remove(&coordinate);
                    store.notify_moderation();
                }
            }
            let needs_private = !store.moderation.mutes_ready
                && head.as_ref().is_some_and(|head| !head.content.is_empty());
            Ok((
                head,
                needs_private,
                store.moderation_revision.load(Ordering::Acquire),
            ))
        })
        .await?;
    if !needs_private {
        return Ok(());
    }
    let Some(head) = head else { return Ok(()) };
    let tags = operation
        .wait(crate::lists::decrypt(&signer, &head))
        .await?;
    session
        .with_store(operation, |store| {
            if store.moderation.ready() {
                return Ok(());
            }
            let current = crate::lists::retained_head(
                &store.private,
                &coordinate,
                store.read_view()?.latest(&coordinate)?,
            )?;
            if store.moderation.host_mute_list.is_none()
                && store.moderation.mute_head == Some(head.id)
                && store.moderation_revision.load(Ordering::Acquire) == revision
                && current
                    .as_ref()
                    .is_some_and(|current| current.id == head.id && !current.is_expired())
                && !store.withdrawn(&head)?
            {
                store.moderation.set_mutes(Some(&head), &tags, true);
                store.lists.insert(coordinate, head.id, tags);
                store.notify_moderation();
                return Ok(());
            }
            Err(SocialError::ModerationUnavailable)
        })
        .await
}

#[cfg(test)]
mod tests {
    use super::*;
    use nostr::prelude::{EventBuilder, EventId, FinalizeEvent, Keys, Signature};

    #[test]
    fn fold_uses_full_unicode_case_folding() {
        assert_eq!(crate::content::unicode_fold("Straße"), "strasse");
        assert_eq!(crate::content::unicode_fold("Σς"), "σσ");
    }

    #[test]
    fn sensitive_posts_are_hidden_by_default_and_warn_requires_an_opt_in() {
        let author = Keys::generate();
        let event = EventBuilder::new(Kind::TextNote, "sensitive")
            .tag(Tag::parse(["content-warning", "sensitive"]).unwrap())
            .finalize(&author)
            .unwrap();
        let mut moderation = Moderation {
            blocks: Some(HashSet::new()),
            mutes_ready: true,
            ..Moderation::default()
        };
        assert_eq!(
            moderation.settings.sensitive_media,
            SensitiveMediaPolicy::Hide
        );
        assert_eq!(moderation.decision(&event, None), PostVisibility::Hidden);

        moderation
            .apply(ModerationSettings {
                sensitive_media: SensitiveMediaPolicy::Warn,
                ..ModerationSettings::default()
            })
            .unwrap();
        assert_eq!(moderation.decision(&event, None), PostVisibility::Sensitive);
    }

    #[test]
    fn atomic_mute_updates_preserve_other_settings_and_canonicalize_keys() {
        let muted = Keys::generate();
        let public_key = muted.public_key().to_hex();
        let mut moderation = Moderation::default();
        moderation
            .apply(ModerationSettings {
                max_social_distance: Some(2),
                ..ModerationSettings::default()
            })
            .unwrap();
        moderation
            .apply_change(ModerationChange::ListEntry {
                list: ModerationList::MutedAuthors,
                value: public_key.clone(),
                present: true,
            })
            .unwrap();

        assert_eq!(
            moderation.settings.muted_authors,
            std::slice::from_ref(&public_key)
        );
        assert_eq!(moderation.settings.max_social_distance, Some(2));

        moderation
            .apply_change(ModerationChange::ListEntry {
                list: ModerationList::MutedAuthors,
                value: public_key,
                present: false,
            })
            .unwrap();
        assert!(moderation.settings.muted_authors.is_empty());
        assert_eq!(moderation.settings.max_social_distance, Some(2));
    }

    #[test]
    fn hashtag_mutes_share_unicode_normalization_for_settings_tags_and_content() {
        let keys = Keys::generate();
        let event = EventBuilder::new(
            Kind::TextNote,
            "a #Straße mention, **#STRASSE**, `#Ｓｔｒａｓｓｅ`, https://example.test/#strasse",
        )
        .tag(Tag::parse(["t", "ＳＴＲＡＳＳＥ"]).unwrap())
        .finalize(&keys)
        .unwrap();
        let mut moderation = Moderation {
            blocks: Some(HashSet::new()),
            mutes_ready: true,
            ..Moderation::default()
        };
        moderation
            .apply(ModerationSettings {
                muted_hashtags: vec!["#Ｓｔｒａｓｓｅ".into()],
                ..ModerationSettings::default()
            })
            .unwrap();

        assert_eq!(moderation.settings.muted_hashtags, ["strasse"]);
        assert!(moderation.local.matches(&event, true));
        assert_eq!(
            crate::content::hashtags_in_text(
                "plain #Straße `#ＳＴＲＡＳＳＥ` https://e.test/#strasse"
            ),
            ["strasse", "strasse", "strasse"]
        );
        assert_eq!(moderation.decision(&event, None), PostVisibility::Muted);
    }

    #[test]
    fn spam_limits_mentions_without_hiding_large_contact_lists() {
        let keys = Keys::generate();
        let tags: Vec<_> = (0..64)
            .map(|_| Tag::public_key(Keys::generate().public_key()))
            .collect();
        let moderation = Moderation {
            blocks: Some(HashSet::new()),
            mutes_ready: true,
            ..Moderation::default()
        };
        let event = |kind| {
            EventBuilder::new(kind, "")
                .tags(tags.clone())
                .finalize(&keys)
                .unwrap()
        };
        assert_eq!(
            moderation.decision(&event(Kind::ContactList), None),
            PostVisibility::Visible
        );
        assert_eq!(
            moderation.decision(&event(Kind::TextNote), None),
            PostVisibility::Filtered
        );
    }

    #[test]
    fn authoritative_mutes_replace_expired_fallback_cutoff() {
        let mut moderation = Moderation {
            blocks: Some(HashSet::new()),
            mute_expiration: Some(jiff::Timestamp::UNIX_EPOCH),
            mutes_ready: true,
            ..Moderation::default()
        };
        assert!(!moderation.ready());
        moderation
            .update_host(host_snapshot(
                1,
                Some(crate::HostMuteList {
                    event_id: None,
                    created_at: None,
                    public_tags: Vec::new(),
                    private_tags: Vec::new(),
                }),
            ))
            .unwrap();
        assert!(moderation.ready());
        assert_eq!(moderation.next_expiration(), None);
    }

    #[test]
    fn discovery_excludes_blocks_and_private_author_mutes() {
        let blocked = Keys::generate().public_key();
        let private_muted = Keys::generate().public_key();
        let mut moderation = Moderation::default();
        moderation
            .update_host(crate::HostModerationSnapshot {
                revision: 1,
                blocked: vec![blocked.to_hex()],
                mute_list: Some(crate::HostMuteList {
                    event_id: None,
                    created_at: None,
                    public_tags: Vec::new(),
                    private_tags: vec![vec!["p".into(), private_muted.to_hex()]],
                }),
            })
            .unwrap();

        assert!(!moderation.discovery_allowed(blocked));
        assert!(!moderation.discovery_allowed(private_muted));
        assert!(moderation.discovery_allowed(Keys::generate().public_key()));
    }

    #[test]
    fn unknown_social_distance_fails_closed_when_a_distance_limit_is_set() {
        let author = Keys::generate().public_key();
        let event = Event::new(
            EventId::from_byte_array([0; 32]),
            author,
            Timestamp::from_secs(1),
            Kind::TextNote,
            Vec::new(),
            "post",
            Signature::from_byte_array([0; 64]),
        );
        let mut moderation = Moderation {
            blocks: Some(HashSet::new()),
            mutes_ready: true,
            ..Moderation::default()
        };
        moderation
            .apply(ModerationSettings {
                max_social_distance: Some(1),
                ..ModerationSettings::default()
            })
            .unwrap();

        assert_eq!(
            moderation.decision(&event, None),
            PostVisibility::DistanceUnavailable
        );
        assert_eq!(
            moderation.decision(
                &event,
                Some(&Neighborhood::from([(
                    author,
                    crate::graph::Connection::Direct { mutual: false }
                )]))
            ),
            PostVisibility::Visible
        );
        assert_eq!(
            moderation.decision(
                &event,
                Some(&Neighborhood::from([(
                    author,
                    crate::graph::Connection::Indirect {
                        paths: 1,
                        rank: 0.0
                    }
                )]))
            ),
            PostVisibility::Filtered
        );
    }

    fn host_snapshot(
        revision: u64,
        mute_list: Option<crate::HostMuteList>,
    ) -> crate::HostModerationSnapshot {
        crate::HostModerationSnapshot {
            revision,
            blocked: Vec::new(),
            mute_list,
        }
    }

    #[test]
    fn host_snapshot_without_mute_list_clears_the_previous_host_mutes() {
        let mut moderation = Moderation::default();
        moderation
            .update_host(host_snapshot(
                1,
                Some(crate::HostMuteList {
                    event_id: None,
                    created_at: None,
                    public_tags: Vec::new(),
                    private_tags: vec![vec!["word".into(), "spam".into()]],
                }),
            ))
            .unwrap();
        assert!(moderation.published.words.contains("spam"));

        moderation.update_host(host_snapshot(2, None)).unwrap();

        assert!(moderation.published.words.is_empty());
        assert!(moderation.host_mute_list.is_none());
    }

    #[test]
    fn invalid_host_snapshot_does_not_partially_replace_moderation_state() {
        let mut moderation = Moderation::default();
        moderation
            .update_host(host_snapshot(
                1,
                Some(crate::HostMuteList {
                    event_id: None,
                    created_at: None,
                    public_tags: Vec::new(),
                    private_tags: vec![vec!["word".into(), "spam".into()]],
                }),
            ))
            .unwrap();
        let previous = moderation.published.words.clone();

        assert!(
            moderation
                .update_host(host_snapshot(
                    2,
                    Some(crate::HostMuteList {
                        event_id: Some("bad-id".into()),
                        created_at: Some(1),
                        public_tags: Vec::new(),
                        private_tags: vec![vec!["word".into(), "scam".into()]],
                    }),
                ))
                .is_err()
        );

        assert_eq!(moderation.host_revision, Some(1));
        assert_eq!(moderation.published.words, previous);
        assert!(moderation.host_mute_list.as_ref().is_some_and(|list| {
            list.private_tags == vec![vec!["word".to_owned(), "spam".to_owned()]]
        }));
    }

    #[test]
    fn unavailable_fallback_mutes_are_not_applied_while_reload_is_pending() {
        let mut moderation = Moderation {
            blocks: Some(HashSet::new()),
            published: Mutes {
                words: HashSet::from(["spam".to_owned()]),
                ..Mutes::default()
            },
            mutes_ready: true,
            ..Moderation::default()
        };
        moderation.invalidate_mutes();
        let event = Event::new(
            EventId::from_byte_array([0; 32]),
            Keys::generate().public_key(),
            Timestamp::from_secs(1),
            Kind::TextNote,
            Vec::new(),
            "spam",
            Signature::from_byte_array([0; 64]),
        );

        assert!(!moderation.ready());
        assert!(moderation.published.words.contains("spam"));
        assert_eq!(
            moderation.decision(&event, None),
            PostVisibility::ModerationUnavailable
        );
    }

    #[test]
    fn muted_words_keep_unicode_word_boundaries() {
        let moderation = Moderation {
            local: Mutes {
                words: HashSet::from(["שלום עולם".to_owned()]),
                ..Mutes::default()
            },
            ..Moderation::default()
        };
        let make_event = |content: &str| {
            Event::new(
                EventId::from_byte_array([0; 32]),
                Keys::generate().public_key(),
                Timestamp::from_secs(1),
                Kind::TextNote,
                Vec::new(),
                content,
                Signature::from_byte_array([0; 64]),
            )
        };

        assert!(moderation.local.matches(&make_event("שלום עולם!"), true));
        assert!(!moderation.local.matches(&make_event("השלום עולם!"), true));
    }

    #[test]
    fn published_mute_words_use_settings_normalization() {
        let mut mutes = Mutes::default();
        mutes.add([vec![
            "word".to_owned(),
            "　Straße　 mute phrase　".to_owned(),
        ]]);
        assert!(mutes.words.contains("strasse  mute phrase"));
        assert!(mutes.words_matcher.is_some());
    }
}

#[derive(Clone, Copy, Deserialize, uniffi::Enum)]
#[serde(rename_all = "snake_case")]
pub enum ReportReason {
    Nudity,
    Malware,
    Profanity,
    Illegal,
    Spam,
    Impersonation,
    Other,
}

impl From<ReportReason> for Report {
    fn from(reason: ReportReason) -> Self {
        match reason {
            ReportReason::Nudity => Self::Nudity,
            ReportReason::Malware => Self::Malware,
            ReportReason::Profanity => Self::Profanity,
            ReportReason::Illegal => Self::Illegal,
            ReportReason::Spam => Self::Spam,
            ReportReason::Impersonation => Self::Impersonation,
            ReportReason::Other => Self::Other,
        }
    }
}

#[derive(uniffi::Record)]
pub struct ReportRequest {
    pub author: String,
    pub event_id: Option<String>,
    pub reason: ReportReason,
    pub details: String,
    pub confirmed: bool,
}

#[uniffi::export]
impl SocialSession {
    pub async fn moderation_settings(self: Arc<Self>) -> Result<ModerationSettings, SocialError> {
        self.run(
            SocialCancellation::new(),
            move |session, operation, _| async move {
                session
                    .with_store(&operation, |store| Ok(store.moderation.settings.clone()))
                    .await
            },
        )
        .await
    }

    pub async fn set_moderation_settings(
        self: Arc<Self>,
        settings: ModerationSettings,
    ) -> Result<(), SocialError> {
        self.run(
            SocialCancellation::new(),
            move |session, operation, _| async move {
                let mut next = Moderation::default();
                next.apply(settings)?;
                let document = serde_json::to_string(&next.settings)
                    .map_err(|_| SocialError::PrivateStorage)?;
                session
                    .with_store(&operation, |store| {
                        store
                            .private
                            .execute(
                                "INSERT INTO moderation_settings VALUES(0,?1)
                    ON CONFLICT(id) DO UPDATE SET document=excluded.document",
                                [document],
                            )
                            .map_err(|_| SocialError::PrivateStorage)?;
                        store.moderation.settings = next.settings;
                        store.moderation.local = next.local;
                        store.notify_moderation();
                        Ok(())
                    })
                    .await
            },
        )
        .await
    }

    pub async fn submit_report(
        self: Arc<Self>,
        token: String,
        report: ReportRequest,
        cancellation: Arc<SocialCancellation>,
    ) -> Result<Publication, SocialError> {
        let author = crate::host::parse_account(&report.author)?;
        if !report.confirmed
            || report.details.len() > 1024
            || report.details.contains('\0')
            || crate::content::contains_secret_identifier(&report.details)
        {
            return Err(SocialError::InvalidConfiguration);
        }
        let id = report
            .event_id
            .as_deref()
            .map(EventId::from_hex)
            .transpose()
            .map_err(|_| SocialError::InvalidEvent)?;
        let reason = Report::from(report.reason).to_string();
        self.run(cancellation, move |session, operation, _| async move {
            let request = serde_json::to_string(&(1984u16, author, id, &reason, &report.details))
                .map_err(|_| SocialError::InvalidEvent)?;
            if let Some(existing) = session
                .with_store(&operation, |store| {
                    crate::publication::status_for_request(&store.private, &token, &request)
                })
                .await?
            {
                return Ok(existing);
            }
            let signer = session.account_signer()?;
            let mut authors = vec!["p".into(), author.to_hex()];
            if id.is_none() {
                authors.push(reason.clone());
            }
            let mut tags = vec![Tag::parse(authors).map_err(|_| SocialError::InvalidEvent)?];
            if let Some(id) = id {
                let event = session
                    .with_store(&operation, |store| store.public()?.event(id))
                    .await?
                    .ok_or(SocialError::InvalidEvent)
                    .and_then(|raw| crate::protocol::admit(&raw))?;
                if event.pubkey != author {
                    return Err(SocialError::InvalidEvent);
                }
                tags.push(
                    Tag::parse(["e".to_owned(), id.to_hex(), reason])
                        .map_err(|_| SocialError::InvalidEvent)?,
                );
            }
            let mut unsigned = UnsignedEvent::new(
                signer.account,
                Timestamp::now(),
                Kind::from(1984),
                tags,
                report.details,
            );
            unsigned.ensure_id();
            crate::protocol::validate_unsigned(&unsigned)?;
            session
                .enqueue(&operation, &token, &request, &unsigned)
                .await
        })
        .await
    }
}
