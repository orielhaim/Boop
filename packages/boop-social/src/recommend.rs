//! Local Discover ranking over verified, policy-filtered public candidates.
use std::cmp::Ordering;
use std::collections::{BTreeMap, BTreeSet, BinaryHeap, HashSet};
use std::sync::Arc;

use bitcoin_hashes::sha256;
use nostr::prelude::{Coordinate, Event, Filter, Kind, PublicKey, Timestamp};
use serde::Serialize;
use unicode_normalization::UnicodeNormalization;
use unicode_segmentation::UnicodeSegmentation;

use crate::DiscoverEngagement;
use crate::SocialError;
use crate::feed::Key;
use crate::personalization::Personalization;
use crate::presentation::{
    ReadView, Target, quote_reference, reaction_label, reaction_target, reply_references,
    repost_reference, valid_reply,
};
use crate::runtime::Operation;

const ROOT_KINDS: [u16; 9] = [1, 20, 21, 22, 1068, 1111, 30023, 34235, 34236];
pub(crate) const SAMPLE_LIMIT: usize = 192;
pub(crate) const SCAN_LIMIT: usize = 768;
pub(crate) const ACTIVITY_TARGET_LIMIT: usize = 16;
const MAX_TOPICS_PER_POST: usize = 8;
const AUTHOR_PENALTY: f64 = 0.9;
const SIMILARITY_PENALTY: f64 = 0.48;
pub(crate) type Fingerprint = [u8; 8];

pub(crate) fn post_filter() -> Filter {
    Filter::new().kinds(ROOT_KINDS.map(Kind::from))
}

pub(crate) fn activity_filter() -> Filter {
    Filter::new().kinds([
        Kind::Reaction,
        Kind::Comment,
        Kind::Repost,
        Kind::GenericRepost,
    ])
}

pub(crate) fn activity_reference(event: &Event) -> Option<(Target, PublicKey, Timestamp)> {
    let target = match event.kind {
        Kind::Reaction if reaction_label(event).is_some_and(|label| label.text == "❤️") => {
            reaction_target(event)
        }
        Kind::TextNote | Kind::Comment => reply_references(event)
            .parent
            .or_else(|| event.tags.iter().take(24).find_map(quote_reference))
            .map(|reference| reference.target),
        Kind::Repost | Kind::GenericRepost => {
            repost_reference(event).map(|reference| reference.target)
        }
        _ => None,
    }?;
    matches!(target, Target::Event(_) | Target::Address(_)).then_some((
        target,
        event.pubkey,
        event.created_at,
    ))
}

pub(crate) fn activity_targets(
    references: impl IntoIterator<Item = (Target, PublicKey, Timestamp)>,
) -> Vec<Target> {
    let mut candidates = BTreeMap::<_, (BTreeSet<_>, _)>::new();
    for (target, author, created_at) in references {
        let (actors, latest) = candidates
            .entry(target)
            .or_insert_with(|| (BTreeSet::new(), created_at));
        actors.insert(author);
        *latest = (*latest).max(created_at);
    }
    let mut candidates: Vec<_> = candidates.into_iter().collect();
    candidates.sort_by_key(|(_, (actors, latest))| std::cmp::Reverse((actors.len(), *latest)));
    candidates
        .into_iter()
        .take(ACTIVITY_TARGET_LIMIT)
        .map(|(target, _)| target)
        .collect()
}

pub(crate) fn supporting_activity(post: &Event, events: Vec<Event>) -> Option<Vec<Event>> {
    let now = crate::time::to_nostr(crate::time::now());
    let mut likes = BTreeSet::new();
    let mut replies = BTreeSet::new();
    let evidence = events
        .into_iter()
        .filter(|event| {
            if event.pubkey == post.pubkey
                || event.created_at < post.created_at
                || event.is_expired_at(now)
            {
                return false;
            }
            match event.kind {
                Kind::Reaction if likes.len() < 32 => activity_reference(event)
                    .is_some_and(|(target, actor, _)| target.matches(post) && likes.insert(actor)),
                Kind::TextNote | Kind::Comment if replies.len() < 16 => {
                    valid_reply(event, post) && replies.insert(event.pubkey)
                }
                _ => false,
            }
        })
        .collect();
    // This is only a public sampling floor. Projection checks the account's
    // own threshold, moderation and withdrawals against committed evidence.
    DiscoverEngagement::Low
        .qualifies(likes.len() as u32, replies.len() as u32)
        .then_some(evidence)
}

pub(crate) fn community_coordinate(value: &str) -> Option<Coordinate> {
    let coordinate = Coordinate::parse(value).ok()?;
    (coordinate.kind == Kind::from(34550)
        && coordinate.public_key.xonly().is_ok()
        && !coordinate.identifier.trim().is_empty()
        && coordinate.identifier.len() <= 120
        && !coordinate.identifier.chars().any(char::is_control)
        && !crate::content::contains_secret_identifier(&coordinate.identifier))
    .then_some(coordinate)
}

fn community(event: &Event) -> Option<Coordinate> {
    event.tags.iter().take(32).find_map(|tag| {
        let [name, value, ..] = tag.as_slice() else {
            return None;
        };
        (name == "a").then(|| community_coordinate(value)).flatten()
    })
}

pub(crate) fn topics(event: &Event) -> Vec<String> {
    event
        .tags
        .iter()
        .take(40)
        .filter_map(|tag| {
            let [name, value, ..] = tag.as_slice() else {
                return None;
            };
            (name == "t")
                .then(|| crate::content::normalize_hashtag(value))
                .flatten()
        })
        .collect::<BTreeSet<_>>()
        .into_iter()
        .take(MAX_TOPICS_PER_POST)
        .collect()
}

pub(crate) fn interest_features(event: &Event) -> Vec<String> {
    let mut features = topics(event);
    if let Some(address) = community(event) {
        let key = sha256::Hash::hash(address.to_string().as_bytes());
        features.push(format!("community:{key}"));
    }
    let mut distinct = HashSet::new();
    for word in event
        .content
        .split_whitespace()
        .take(48)
        .filter(|word| {
            !word.contains("://")
                && !word.contains(':')
                && !word.starts_with(['#', '@'])
                && !crate::content::contains_secret_identifier(word)
        })
        .flat_map(UnicodeSegmentation::unicode_words)
    {
        let length = word.chars().count();
        if !(4..=36).contains(&length) || !word.chars().all(char::is_alphabetic) {
            continue;
        }
        let word: String = word.nfkc().flat_map(char::to_lowercase).collect();
        if matches!(
            word.as_str(),
            "this"
                | "that"
                | "these"
                | "with"
                | "from"
                | "your"
                | "have"
                | "will"
                | "about"
                | "there"
        ) || !distinct.insert(word.clone())
        {
            continue;
        }
        features.push(format!("word:{}", sha256::Hash::hash(word.as_bytes())));
        if distinct.len() == 10 {
            break;
        }
    }
    features
}

pub(crate) fn candidate(event: &Event) -> bool {
    let parent = crate::presentation::reply_references(event).parent;
    let root = match event.kind {
        Kind::Comment => {
            matches!(parent.map(|reference| reference.target), Some(crate::presentation::Target::Address(address))
                if community_coordinate(&address.to_string()).is_some())
        }
        _ => parent.is_none(),
    };
    if !ROOT_KINDS.contains(&event.kind.as_u16()) || !root {
        return false;
    }
    let words = event.content.split_whitespace().take(128);
    let mut links = 0;
    let mut prose = 0;
    let mut distinct = HashSet::new();
    let mut repetitions = 0;
    let mut opaque = false;
    for word in words {
        if word.starts_with("https://") || word.starts_with("http://") {
            links += 1;
        } else if word.len() > 64
            && word.bytes().all(|byte| {
                byte.is_ascii_alphanumeric() || matches!(byte, b'+' | b'/' | b'=' | b'_' | b'-')
            })
        {
            opaque = true;
        } else if let Some(first) = word.chars().next()
            && first != '#'
            && first != '@'
            && !word.starts_with("nostr:")
        {
            prose += word
                .chars()
                .filter(|character| character.is_alphanumeric())
                .count();
            if !distinct.insert(word) {
                repetitions += 1;
            }
        }
    }
    let media = prose < 4
        && (links > 0 || event.tags.iter().take(40).any(|tag| tag.kind() == "imeta"))
        && !crate::media::attachments(event).is_empty();
    (prose >= 4 || media)
        && !opaque
        && links <= 4
        && repetitions <= distinct.len().saturating_mul(2)
        && event
            .tags
            .iter()
            .take(17)
            .filter(|tag| tag.kind() == "t")
            .count()
            <= 12
}

fn fingerprint(event: &Event) -> String {
    event
        .content
        .split_whitespace()
        .take(128)
        .filter(|word| {
            !word.contains("://") && !word.starts_with("nostr:") && !word.starts_with('#')
        })
        .flat_map(str::chars)
        .filter(|character| character.is_alphanumeric())
        .flat_map(char::to_lowercase)
        .take(256)
        .collect()
}

fn hash_fingerprint(normalized: &str) -> Option<Fingerprint> {
    (normalized.len() >= 12).then(|| {
        sha256::Hash::hash(normalized.as_bytes()).as_byte_array()[..8]
            .try_into()
            .expect("eight-byte fingerprint")
    })
}

pub(crate) struct RankedPost {
    pub(crate) row: (Key, Event),
    pub(crate) features: RankingFeatures,
}

#[derive(Clone)]
pub(crate) struct RankingFeatures {
    pub(crate) fingerprint: Option<Fingerprint>,
    topics: Arc<[String]>,
    long_fingerprint: bool,
}

struct Entry {
    index: usize,
    author: PublicKey,
    fingerprint: Option<Fingerprint>,
    long_fingerprint: bool,
    topics: Arc<[String]>,
    score: f64,
    redundancy: f64,
    selection_count: usize,
    unfamiliar: bool,
    negative: bool,
}

impl Entry {
    fn adjusted_score(&self, repeats: usize) -> f64 {
        let exploration = if self.unfamiliar && !self.negative {
            0.2 * (1.0 - self.redundancy)
        } else {
            0.0
        };
        self.score + exploration
            - SIMILARITY_PENALTY * self.redundancy
            - AUTHOR_PENALTY * (repeats as f64).ln_1p()
    }
}

struct RankBound {
    index: usize,
    key: Key,
    score: f64,
}

impl Ord for RankBound {
    fn cmp(&self, other: &Self) -> Ordering {
        let score_order = if self.score == other.score {
            Ordering::Equal
        } else {
            self.score.total_cmp(&other.score)
        };
        // Preserve the original first-candidate tie break for equal keys.
        score_order
            .then_with(|| self.key.cmp(&other.key))
            .then_with(|| other.index.cmp(&self.index))
    }
}

impl PartialOrd for RankBound {
    fn partial_cmp(&self, other: &Self) -> Option<Ordering> {
        Some(self.cmp(other))
    }
}

impl PartialEq for RankBound {
    fn eq(&self, other: &Self) -> bool {
        self.cmp(other).is_eq()
    }
}

impl Eq for RankBound {}

pub(crate) fn eligible(read: &ReadView<'_>, event: &Event) -> Result<bool, SocialError> {
    Ok(read.in_close_circle(event.pubkey)
        || read.discover_eligible(event, read.recommendation_engagement(event)?))
}

pub(crate) fn retain_eligible(
    read: &ReadView<'_>,
    rows: &mut Vec<(Key, Event)>,
    operation: &Operation,
) -> Result<(), SocialError> {
    let mut retained = Vec::with_capacity(rows.len());
    for row in std::mem::take(rows) {
        operation.check()?;
        if eligible(read, &row.1)? {
            retained.push(row);
        }
    }
    *rows = retained;
    Ok(())
}

pub(crate) fn rank(
    read: &ReadView<'_>,
    rows: Vec<(Key, Event)>,
    interests: &Personalization,
    count: usize,
    operation: &Operation,
) -> Result<Vec<(Key, Event)>, SocialError> {
    Ok(rank_after(
        read,
        rows,
        interests,
        count,
        RankingHistory::default(),
        &[],
        operation,
    )?
    .into_iter()
    .map(|post| post.row)
    .collect())
}

#[derive(Default)]
pub(crate) struct RankingHistory<'a> {
    pub(crate) recent: &'a [(Key, Event)],
    pub(crate) duplicates: HashSet<Fingerprint>,
}

pub(crate) fn rank_after(
    read: &ReadView<'_>,
    rows: Vec<(Key, Event)>,
    interests: &Personalization,
    count: usize,
    history: RankingHistory<'_>,
    cached_features: &[Option<RankingFeatures>],
    operation: &Operation,
) -> Result<Vec<RankedPost>, SocialError> {
    let now = crate::time::to_nostr(crate::time::now()).as_secs();
    let mut entries = Vec::new();
    for (index, (_, event)) in rows.iter().enumerate() {
        operation.check()?;
        if interests.hidden(event.id) {
            continue;
        }
        let observed = read.recommendation_engagement(event)?;
        if !read.discover_eligible(event, observed) {
            continue;
        }
        let features = cached_features
            .get(index)
            .and_then(Option::as_ref)
            .cloned()
            .unwrap_or_else(|| {
                let mut topics = interest_features(event);
                topics.sort_unstable();
                let normalized = fingerprint(event);
                RankingFeatures {
                    long_fingerprint: normalized.chars().count() >= 20,
                    fingerprint: hash_fingerprint(&normalized),
                    topics: topics.into(),
                }
            });
        let age = now.saturating_sub(event.created_at.as_secs()) as f64 / 3600.0;
        let distance = read.social_distance(event.pubkey);
        let graph = read.relationship_strength(event.pubkey)
            + match distance {
                Some(0 | 1) => 2.4,
                Some(2) => 0.55,
                _ => 0.0,
            };
        let affinity = interests
            .affinity(event, &features.topics, now)
            .clamp(-3.0, 3.0);
        let activity_age = now.saturating_sub(observed.latest) as f64 / 3600.0;
        let strength = observed.score(interests.enabled());
        let engagement = 3.6 * strength / (1.0 + strength);
        let discussion = f64::from(observed.replies);
        let active_discussion =
            0.5 * discussion / (2.0 + discussion) / (1.0 + activity_age / 36.0).sqrt();
        let freshness = if read.in_close_circle(event.pubkey) {
            1.25
        } else {
            0.65
        } / (1.0 + age / 16.0).sqrt();
        let links = event
            .content
            .split_whitespace()
            .take(96)
            .filter(|word| word.starts_with("https://") || word.starts_with("http://"))
            .count();
        let quality = if features.long_fingerprint {
            0.28
        } else {
            0.12
        } - 0.14 * links.saturating_sub(1) as f64
            - 0.06 * features.topics.len().saturating_sub(10) as f64;
        entries.push(Entry {
            index,
            author: event.pubkey,
            fingerprint: features.fingerprint,
            long_fingerprint: features.long_fingerprint,
            topics: features.topics,
            score: graph + affinity + engagement + active_discussion + freshness + quality,
            redundancy: 0.0,
            selection_count: 0,
            unfamiliar: graph == 0.0 && affinity < 0.5,
            negative: affinity < -0.5,
        });
    }

    rank_entries(
        entries,
        rows,
        count,
        history.recent,
        history.duplicates,
        operation,
    )
}

fn rank_entries(
    mut entries: Vec<Entry>,
    rows: Vec<(Key, Event)>,
    count: usize,
    recent: &[(Key, Event)],
    mut duplicates: HashSet<Fingerprint>,
    operation: &Operation,
) -> Result<Vec<RankedPost>, SocialError> {
    let mut selected: Vec<usize> = Vec::with_capacity(count.min(entries.len()));
    let mut authors = BTreeMap::new();
    for (_, post) in recent {
        *authors.entry(post.pubkey).or_insert(0) += 1;
        let mut topics = interest_features(post);
        topics.sort_unstable();
        for entry in &mut entries {
            // Jaccard similarity is bounded by 1.0, so an entry that already
            // reached that maximum cannot gain anything from later recent
            // posts. Avoid rescanning its topic lists for those posts.
            if entry.redundancy < 1.0 {
                entry.redundancy = entry
                    .redundancy
                    .max(topic_similarity(&entry.topics, &topics));
            }
        }
    }
    let mut pending = BinaryHeap::from(
        entries
            .iter()
            .enumerate()
            .map(|(index, entry)| RankBound {
                index,
                key: rows[entry.index].0,
                score: entry.adjusted_score(authors.get(&entry.author).copied().unwrap_or(0)),
            })
            .collect::<Vec<_>>(),
    );
    while selected.len() < count {
        operation.check()?;
        let Some(mut bound) = pending.pop() else {
            break;
        };
        let entry = &entries[bound.index];
        if entry
            .fingerprint
            .is_some_and(|fingerprint| duplicates.contains(&fingerprint))
        {
            continue;
        }
        // Every new selection can only lower unselected scores. Refresh just
        // the leading bound and accept it when no bound can outrank it.
        if entry.selection_count < selected.len() {
            let mut redundancy = entry.redundancy;
            for &prior in &selected[entry.selection_count..] {
                if redundancy == 1.0 {
                    break;
                }
                redundancy =
                    redundancy.max(topic_similarity(&entry.topics, &entries[prior].topics));
            }
            let entry = &mut entries[bound.index];
            entry.redundancy = redundancy;
            entry.selection_count = selected.len();
            bound.score = entry.adjusted_score(authors.get(&entry.author).copied().unwrap_or(0));
            if pending.peek().is_some_and(|next| next > &bound) {
                pending.push(bound);
                continue;
            }
        }
        let entry = &entries[bound.index];
        *authors.entry(entry.author).or_insert(0) += 1;
        duplicates.extend(entry.fingerprint);
        selected.push(bound.index);
    }
    let mut rows: Vec<_> = rows.into_iter().map(Some).collect();
    Ok(selected
        .into_iter()
        .filter_map(|index| {
            let entry = &entries[index];
            Some(RankedPost {
                row: rows[entry.index].take()?,
                features: RankingFeatures {
                    fingerprint: entry.fingerprint,
                    topics: entry.topics.clone(),
                    long_fingerprint: entry.long_fingerprint,
                },
            })
        })
        .collect())
}

fn topic_similarity(topics: &[String], other: &[String]) -> f64 {
    let (mut left, mut right, mut common) = (0, 0, 0);
    while left < topics.len() && right < other.len() {
        match topics[left].cmp(&other[right]) {
            Ordering::Less => left += 1,
            Ordering::Greater => right += 1,
            Ordering::Equal => {
                common += 1;
                left += 1;
                right += 1;
            }
        }
    }
    common as f64 / (topics.len() + other.len() - common).max(1) as f64
}

#[cfg(test)]
mod ranking_tests {
    use super::*;
    use nostr::prelude::{EventBuilder, FinalizeEvent, Keys};
    use tokio_util::sync::CancellationToken;

    #[test]
    fn lazy_bounds_preserve_the_greedy_ranking() {
        let stop = CancellationToken::new();
        let operation = Operation::background(&stop, None);
        let authors: Vec<_> = (1..=11)
            .map(|index| Keys::parse(&format!("{index:064x}")).unwrap())
            .collect();
        let rows: Vec<_> = (0..192)
            .map(|index| {
                let event = EventBuilder::new(Kind::TextNote, format!("Post {index}"))
                    .custom_created_at(Timestamp::from_secs(100 + (index % 5) as u64))
                    .finalize(&authors[index % authors.len()])
                    .unwrap();
                (
                    Key {
                        time: event.created_at.as_secs(),
                        id: event.id,
                    },
                    event,
                )
            })
            .collect();
        let entries = || {
            rows.iter()
                .enumerate()
                .map(|(index, (_, event))| Entry {
                    index,
                    author: event.pubkey,
                    fingerprint: (index % 5 != 0).then(|| ((index % 87) as u64).to_le_bytes()),
                    long_fingerprint: index % 2 == 0,
                    topics: ["art", "astronomy", "news", "sport", "woodwork"]
                        .into_iter()
                        .enumerate()
                        .filter(|(bit, _)| index & (1 << bit) != 0)
                        .map(|(_, topic)| topic.to_owned())
                        .collect(),
                    score: (index % 13) as f64 / 10.0,
                    redundancy: 0.0,
                    selection_count: 0,
                    unfamiliar: index % 3 == 0,
                    negative: index % 7 == 0,
                })
                .collect::<Vec<_>>()
        };
        let duplicates = HashSet::from([2_u64.to_le_bytes(), 44_u64.to_le_bytes()]);
        let recent = &rows[1..5];
        let mut remaining = entries();
        let mut used_authors = BTreeMap::new();
        for (_, event) in recent {
            *used_authors.entry(event.pubkey).or_insert(0) += 1;
            let mut topics = interest_features(event);
            topics.sort_unstable();
            for entry in &mut remaining {
                entry.redundancy = entry
                    .redundancy
                    .max(topic_similarity(&entry.topics, &topics));
            }
        }
        let mut seen = duplicates.clone();
        let mut expected = Vec::new();
        loop {
            let mut best = None;
            for (index, entry) in remaining.iter().enumerate() {
                if entry.fingerprint.is_some_and(|hash| seen.contains(&hash)) {
                    continue;
                }
                let score = entry.adjusted_score(*used_authors.get(&entry.author).unwrap_or(&0));
                if best.is_none_or(|(prior_index, prior_score): (usize, f64)| {
                    score > prior_score
                        || score == prior_score
                            && rows[entry.index].0 > rows[remaining[prior_index].index].0
                }) {
                    best = Some((index, score));
                }
            }
            let Some((index, _)) = best else { break };
            let entry = remaining.remove(index);
            *used_authors.entry(entry.author).or_insert(0) += 1;
            seen.extend(entry.fingerprint);
            for candidate in &mut remaining {
                candidate.redundancy = candidate
                    .redundancy
                    .max(topic_similarity(&candidate.topics, &entry.topics));
            }
            expected.push(rows[entry.index].0);
        }
        for limit in [1, 30, rows.len()] {
            let actual = rank_entries(
                entries(),
                rows.clone(),
                limit,
                recent,
                duplicates.clone(),
                &operation,
            )
            .unwrap()
            .into_iter()
            .map(|post| post.row.0)
            .collect::<Vec<_>>();
            assert_eq!(actual, expected[..limit.min(expected.len())]);
        }
    }
}

#[derive(Serialize)]
pub(crate) struct Topic {
    hashtag: String,
}

#[derive(Serialize)]
pub(crate) struct Community {
    coordinate: String,
    name: String,
}

pub(crate) struct Suggestions {
    pub(crate) authors: Vec<PublicKey>,
    pub(crate) topics: Vec<Topic>,
    pub(crate) communities: Vec<Community>,
}

pub(crate) fn suggestions(
    read: &ReadView<'_>,
    rows: &[(Key, Event)],
) -> Result<Suggestions, SocialError> {
    let mut authors = Vec::new();
    let mut topics_found = BTreeMap::<String, f64>::new();
    let mut communities = BTreeMap::<Coordinate, f64>::new();
    for (index, (_, event)) in rows.iter().enumerate() {
        if !authors.contains(&event.pubkey) {
            authors.push(event.pubkey);
        }
        let weight = 1.0 / (1.0 + index as f64 / 8.0);
        for topic in topics(event) {
            *topics_found.entry(topic).or_default() += weight;
        }
        if let Some(coordinate) = community(event) {
            *communities.entry(coordinate).or_default() += weight;
        }
    }
    let mut topic_counts: Vec<_> = topics_found.into_iter().collect();
    topic_counts.sort_by(|(_, left), (_, right)| right.total_cmp(left));
    let topics = topic_counts
        .into_iter()
        .take(8)
        .map(|(hashtag, _)| Topic { hashtag })
        .collect();
    let mut community_counts: Vec<_> = communities.into_iter().collect();
    community_counts.sort_by(|(_, left), (_, right)| right.total_cmp(left));
    let coordinates: Vec<_> = community_counts
        .into_iter()
        .take(6)
        .map(|(coordinate, _)| coordinate)
        .collect();
    let metadata = read.latest_many(&coordinates)?;
    let invalid = read.withdrawals(&metadata.values().collect::<Vec<_>>())?;
    let communities = coordinates
        .into_iter()
        .filter_map(|coordinate| {
            let event = metadata.get(&coordinate).filter(|event| {
                !event.is_expired() && !invalid.contains(&event.id) && read.permits_post(event)
            })?;
            let name = event
                .tags
                .iter()
                .find_map(|tag| {
                    let [tag, value, ..] = tag.as_slice() else {
                        return None;
                    };
                    (tag == "name"
                        && !value.trim().is_empty()
                        && value.len() <= 120
                        && !crate::content::contains_secret_identifier(value))
                    .then_some(value)
                })
                .unwrap_or(&coordinate.identifier);
            Some(Community {
                name: crate::content::sanitize_text(name).into_owned(),
                coordinate: coordinate.to_string(),
            })
        })
        .collect();
    authors.truncate(24);
    Ok(Suggestions {
        authors,
        topics,
        communities,
    })
}
