//! Local Discover ranking over verified, policy-filtered public candidates.
use std::collections::{BTreeMap, BTreeSet, HashSet};

use bitcoin_hashes::sha256;
use nostr::prelude::{Coordinate, Event, Filter, Kind, PublicKey};
use serde::Serialize;
use unicode_normalization::UnicodeNormalization;
use unicode_segmentation::UnicodeSegmentation;

use crate::SocialError;
use crate::feed::Key;
use crate::personalization::Personalization;
use crate::presentation::{ReadView, RecommendationEngagement};

const ROOT_KINDS: [u16; 9] = [1, 20, 21, 22, 1068, 1111, 30023, 34235, 34236];
pub(crate) const SAMPLE_LIMIT: usize = 192;
pub(crate) const SCAN_LIMIT: usize = 768;
const MAX_PER_AUTHOR: usize = 2;
const MAX_TOPICS_PER_POST: usize = 8;

pub(crate) fn post_filter() -> Filter {
    Filter::new().kinds(ROOT_KINDS.map(Kind::from))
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

struct Entry {
    index: usize,
    author: PublicKey,
    fingerprint: String,
    topics: Vec<String>,
    score: f64,
    redundancy: f64,
    unfamiliar: bool,
    negative: bool,
}

fn eligible(read: &ReadView<'_>, event: &Event, engagement: RecommendationEngagement) -> bool {
    read.in_close_circle(event.pubkey) || engagement.qualifies()
}

pub(crate) fn retain_eligible(
    read: &ReadView<'_>,
    rows: &mut Vec<(Key, Event)>,
) -> Result<(), SocialError> {
    let engagement = read.recommendation_engagement(
        rows.iter()
            .map(|(_, event)| event)
            .filter(|event| !read.in_close_circle(event.pubkey)),
        false,
    )?;
    rows.retain(|(_, event)| {
        eligible(
            read,
            event,
            engagement.get(&event.id).copied().unwrap_or_default(),
        )
    });
    Ok(())
}

pub(crate) fn rank(
    read: &ReadView<'_>,
    rows: Vec<(Key, Event)>,
    interests: &Personalization,
    count: usize,
) -> Result<Vec<(Key, Event)>, SocialError> {
    let engagement =
        read.recommendation_engagement(rows.iter().map(|(_, event)| event), interests.enabled())?;
    let now = crate::time::to_nostr(crate::time::now()).as_secs();
    let mut entries = Vec::new();
    for (index, (_, event)) in rows.iter().enumerate() {
        let observed = engagement.get(&event.id).copied().unwrap_or_default();
        if interests.hidden(event.id) || !eligible(read, event, observed) {
            continue;
        }
        let topics = interest_features(event);
        let age = now.saturating_sub(event.created_at.as_secs()) as f64 / 3600.0;
        let freshness = 0.3 / (1.0 + age / 18.0).sqrt();
        let fingerprint = fingerprint(event);
        let size = fingerprint.chars().count() as f64;
        let quality = (size / 45.0).ln_1p().min(1.6);
        let distance = interests
            .enabled()
            .then(|| read.social_distance(event.pubkey))
            .flatten();
        let graph = match distance {
            Some(1) => 0.95,
            Some(2) => 0.65,
            _ => 0.0,
        };
        let affinity = interests.affinity(event, &topics, now).clamp(-3.0, 3.0);
        entries.push(Entry {
            index,
            author: event.pubkey,
            fingerprint,
            topics,
            score: quality
                + observed.score.ln_1p() * 2.5
                + f64::from(observed.likes + observed.replies).ln_1p() * 1.5
                + graph
                + affinity
                + freshness,
            redundancy: 0.0,
            unfamiliar: graph == 0.0 && affinity < 0.5,
            negative: affinity < -0.5,
        });
    }

    // Greedy marginal relevance with an exploration slot every four positions.
    // Only use that slot when the candidate did not receive negative feedback.
    let mut selected: Vec<Entry> = Vec::new();
    let mut authors = BTreeMap::new();
    let mut duplicates = HashSet::new();
    while selected.len() < count {
        let wants_exploration = selected.len() % 4 == 3;
        let mut best = None;
        let mut explore = None;
        for (index, candidate) in entries.iter().enumerate() {
            let repeats = authors.get(&candidate.author).copied().unwrap_or(0);
            if repeats >= MAX_PER_AUTHOR
                || (candidate.topics.len() >= 7 && candidate.redundancy >= 0.95)
                || (candidate.fingerprint.len() >= 12
                    && duplicates.contains(&candidate.fingerprint))
            {
                continue;
            }
            let score = candidate.score - 0.7 * candidate.redundancy - 0.85 * repeats as f64;
            if best.is_none_or(|(_, prior)| score > prior) {
                best = Some((index, score));
            }
            if wants_exploration
                && candidate.unfamiliar
                && !candidate.negative
                && explore.is_none_or(|(_, prior)| score > prior)
            {
                explore = Some((index, score));
            }
        }
        let Some((index, _)) = explore.or(best) else {
            break;
        };
        let entry = entries.remove(index);
        *authors.entry(entry.author).or_insert(0) += 1;
        duplicates.insert(entry.fingerprint.clone());
        for candidate in &mut entries {
            let common = entry
                .topics
                .iter()
                .filter(|topic| candidate.topics.contains(topic))
                .count();
            let total = entry.topics.len() + candidate.topics.len() - common;
            candidate.redundancy = candidate
                .redundancy
                .max(common as f64 / total.max(1) as f64);
        }
        selected.push(entry);
    }
    let mut rows: Vec<_> = rows.into_iter().map(Some).collect();
    Ok(selected
        .into_iter()
        .filter_map(|entry| rows[entry.index].take())
        .collect())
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
