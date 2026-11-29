use std::collections::{BTreeMap, BTreeSet};
use std::num::NonZeroUsize;

use jiff::SignedDuration;
use nostr::prelude::{Event, Kind, PublicKey};
use nostr_gossip::{BestRelaySelection, GossipAllowedRelays, NostrGossip};
use nostr_gossip_memory::prelude::NostrGossipMemory;
use rusqlite::{Connection, OptionalExtension, params};

use crate::SocialError;
use crate::relay::canonical_url;
use crate::storage::private_error as private_storage_error;
use crate::time;

const MAX_CONFIGURED_RELAYS: usize = 64;
const MAX_NIP65_DECLARATIONS: i64 = 20_000;
const MAX_DISCOVERY_ATTEMPTS: i64 = 50_000;
const MAX_DISCOVERY_AUTHORS_PER_RELAY: usize = 96;
const MAX_READ_ROUTES: usize = 64;

/// A relay selected by the account for public social traffic.
#[derive(Debug, Clone, PartialEq, Eq, uniffi::Record)]
pub struct RelayConfig {
    pub url: String,
    pub read: bool,
    pub write: bool,
    pub discovery: bool,
}

/// Create the encrypted-account tables used for relay configuration and verified NIP-65 data.
pub(crate) fn migrate(conn: &Connection) -> Result<(), SocialError> {
    conn.execute_batch(
        "CREATE TABLE IF NOT EXISTS relay_config (
             url TEXT PRIMARY KEY NOT NULL,
             read INTEGER NOT NULL CHECK (read IN (0, 1)),
             write INTEGER NOT NULL CHECK (write IN (0, 1)),
             discovery INTEGER NOT NULL CHECK (discovery IN (0, 1))
         ) WITHOUT ROWID;
         CREATE TABLE IF NOT EXISTS nip65_declarations (
             author TEXT PRIMARY KEY NOT NULL,
             created_at INTEGER NOT NULL,
             event_id TEXT NOT NULL,
             event TEXT NOT NULL
         ) WITHOUT ROWID;
         CREATE TABLE discovery_attempts (
             relay TEXT NOT NULL, author TEXT NOT NULL, expires INTEGER NOT NULL,
             PRIMARY KEY(relay, author)
         ) WITHOUT ROWID;
         CREATE INDEX IF NOT EXISTS nip65_declarations_created_at
             ON nip65_declarations(created_at, author);",
    )
    .map_err(private_storage_error)
}

/// Read the account's configured relays in canonical URL order.
pub(crate) fn relays(conn: &Connection) -> Result<Vec<RelayConfig>, SocialError> {
    let mut statement = conn
        .prepare("SELECT url, read, write, discovery FROM relay_config ORDER BY url")
        .map_err(private_storage_error)?;
    let rows = statement
        .query_map([], |row| {
            Ok(RelayConfig {
                url: row.get(0)?,
                read: row.get(1)?,
                write: row.get(2)?,
                discovery: row.get(3)?,
            })
        })
        .map_err(private_storage_error)?;
    rows.collect::<Result<Vec<_>, _>>()
        .map_err(private_storage_error)
}

/// Replace the account's relay configuration after canonicalizing and validating every URL.
pub(crate) fn configure(
    conn: &Connection,
    relays: &[RelayConfig],
    allow_loopback: bool,
) -> Result<(), SocialError> {
    if relays.len() > MAX_CONFIGURED_RELAYS {
        return Err(SocialError::InvalidConfiguration);
    }

    let mut canonical = BTreeMap::new();
    for relay in relays {
        if !relay.read && !relay.write && !relay.discovery {
            return Err(SocialError::InvalidConfiguration);
        }
        let url = canonical_url(&relay.url, allow_loopback)?;
        let entry = RelayConfig {
            url: url.clone(),
            read: relay.read,
            write: relay.write,
            discovery: relay.discovery,
        };
        if canonical.insert(url, entry).is_some() {
            return Err(SocialError::InvalidConfiguration);
        }
    }

    let transaction = conn
        .unchecked_transaction()
        .map_err(private_storage_error)?;
    transaction
        .execute("DELETE FROM relay_config", [])
        .map_err(private_storage_error)?;
    for relay in canonical.values() {
        transaction
            .execute(
                "INSERT INTO relay_config (url, read, write, discovery) VALUES (?1, ?2, ?3, ?4)",
                params![relay.url, relay.read, relay.write, relay.discovery],
            )
            .map_err(private_storage_error)?;
    }
    transaction.commit().map_err(private_storage_error)
}

pub(crate) fn record_declaration(conn: &Connection, event: &Event) -> Result<(), SocialError> {
    debug_assert_eq!(event.kind, Kind::RelayList);
    conn.execute(
        "INSERT INTO nip65_declarations (author, created_at, event_id, event) VALUES (?1,?2,?3,?4)
         ON CONFLICT(author) DO UPDATE SET created_at=excluded.created_at, event_id=excluded.event_id, event=excluded.event
         WHERE excluded.created_at > created_at OR (excluded.created_at = created_at AND excluded.event_id < event_id)",
        params![event.pubkey.to_hex(), event.created_at.as_secs() as i64, event.id.to_hex(), event.as_json()],
    ).map_err(private_storage_error)?;
    conn.execute(
        "DELETE FROM nip65_declarations
         WHERE author IN (
             SELECT author FROM nip65_declarations
             ORDER BY created_at ASC, author ASC
             LIMIT max((SELECT count(*) FROM nip65_declarations) - ?1, 0)
         )",
        [MAX_NIP65_DECLARATIONS],
    )
    .map_err(private_storage_error)?;
    Ok(())
}

pub(crate) struct Routing {
    configured: Vec<RelayConfig>,
    declarations: Vec<Event>,
}

impl Routing {
    pub(crate) fn load(conn: &Connection, authors: &[PublicKey]) -> Result<Self, SocialError> {
        let mut statement = conn
            .prepare_cached("SELECT event FROM nip65_declarations WHERE author=?1")
            .map_err(private_storage_error)?;
        let mut declarations = Vec::new();
        for author in authors {
            let raw: Option<String> = statement
                .query_row([author.to_hex()], |row| row.get(0))
                .optional()
                .map_err(private_storage_error)?;
            if let Some(raw) = raw {
                declarations.push(Event::from_json(raw).map_err(|_| SocialError::PrivateStorage)?);
            }
        }
        Ok(Self {
            configured: relays(conn)?,
            declarations,
        })
    }

    async fn gossip(&self) -> Result<NostrGossipMemory, SocialError> {
        let gossip =
            NostrGossipMemory::bounded(NonZeroUsize::new(self.declarations.len().max(1)).unwrap());
        // Seed only the verified winner. The SDK store accumulates flags across lists
        // and cannot by itself remove an obsolete declaration's relay hints.
        for event in &self.declarations {
            gossip
                .process(event, None)
                .await
                .map_err(|_| SocialError::Relay)?;
        }
        Ok(gossip)
    }

    pub(crate) async fn read_routes(
        &self,
        authors: &[PublicKey],
        hints: &[String],
        allow_loopback: bool,
    ) -> Result<BTreeMap<String, Vec<PublicKey>>, SocialError> {
        let gossip = self.gossip().await?;
        let fallback = self
            .configured
            .iter()
            .filter(|relay| relay.read)
            .map(|relay| relay.url.clone())
            .collect::<Vec<_>>();
        let hints = canonical_candidates(hints, allow_loopback);
        let mut candidates = BTreeMap::<PublicKey, Vec<String>>::new();
        for author in authors {
            let mut selected = best(
                &gossip,
                author,
                BestRelaySelection::Write { limit: 128 },
                allow_loopback,
            )
            .await?;
            selected.truncate(4);
            if selected.is_empty() {
                // Hints can identify useful read relays, while configured relays
                // remain the account's fallback when a hint is stale or sparse.
                selected.extend(hints.iter().take(2).cloned());
                for url in &fallback {
                    if selected.len() == 4 {
                        break;
                    }
                    if !selected.contains(url) {
                        selected.push(url.clone());
                    }
                }
                for url in hints.iter().skip(2) {
                    if selected.len() == 4 {
                        break;
                    }
                    if !selected.contains(url) {
                        selected.push(url.clone());
                    }
                }
                selected.truncate(4);
            }
            selected.sort();
            selected.dedup();
            if !selected.is_empty() {
                candidates.entry(*author).or_insert(selected);
            }
        }

        let mut routes = BTreeMap::<String, Vec<PublicKey>>::new();
        for (author, urls) in &candidates {
            routes.entry(urls[0].clone()).or_default().push(*author);
        }
        if routes.len() > MAX_READ_ROUTES {
            routes.clear();
            let mut uncovered: BTreeSet<_> = candidates.keys().copied().collect();
            while !uncovered.is_empty() && routes.len() < MAX_READ_ROUTES {
                let mut by_url = BTreeMap::<_, Vec<_>>::new();
                for author in &uncovered {
                    for url in &candidates[author] {
                        by_url.entry(url).or_default().push(*author);
                    }
                }
                let (url, covered) = by_url
                    .into_iter()
                    .max_by_key(|(_, covered)| covered.len())
                    .ok_or(SocialError::Busy)?;
                for author in &covered {
                    uncovered.remove(author);
                }
                routes.insert(url.clone(), covered);
            }
            if !uncovered.is_empty() {
                return Err(SocialError::Busy);
            }
        }
        // Keep every author on one relay, then spend the remaining route budget on
        // additional mirrors. This bounds the mixed union without losing coverage.
        for (author, urls) in &candidates {
            for url in urls {
                if !routes.contains_key(url) && routes.len() == MAX_READ_ROUTES {
                    continue;
                }
                let route = routes.entry(url.clone()).or_default();
                if !route.contains(author) {
                    route.push(*author);
                }
            }
        }
        Ok(routes)
    }

    pub(crate) async fn write_routes(
        &self,
        author: &PublicKey,
        recipients: &[PublicKey],
        allow_loopback: bool,
    ) -> Result<Vec<String>, SocialError> {
        let gossip = self.gossip().await?;
        let mut urls = best(
            &gossip,
            author,
            BestRelaySelection::Write { limit: 128 },
            allow_loopback,
        )
        .await?;
        if urls.is_empty() {
            urls.extend(
                self.configured
                    .iter()
                    .filter(|relay| relay.write)
                    .map(|relay| relay.url.clone()),
            );
        }
        let own = urls.len().min(12);
        urls.truncate(own);
        let mut unique: BTreeSet<String> = urls.iter().cloned().collect();
        for recipient in recipients {
            for url in best(
                &gossip,
                recipient,
                BestRelaySelection::Read { limit: 128 },
                allow_loopback,
            )
            .await?
            .into_iter()
            .take(2)
            {
                if unique.insert(url.clone()) {
                    urls.push(url);
                    if urls.len() == 16 {
                        return Ok(urls);
                    }
                }
            }
        }
        Ok(urls)
    }
}

async fn best(
    gossip: &NostrGossipMemory,
    author: &PublicKey,
    selection: BestRelaySelection,
    allow_loopback: bool,
) -> Result<Vec<String>, SocialError> {
    let urls = gossip
        .get_best_relays(
            author,
            selection,
            GossipAllowedRelays {
                onion: false,
                local: allow_loopback,
                without_tls: allow_loopback,
            },
        )
        .await
        .map_err(|_| SocialError::Relay)?;
    Ok(urls
        .iter()
        .filter_map(|url| canonical_url(url.as_str(), allow_loopback).ok())
        .collect::<BTreeSet<_>>()
        .into_iter()
        .collect())
}

fn canonical_candidates(candidates: &[String], allow_loopback: bool) -> BTreeSet<String> {
    candidates
        .iter()
        .filter_map(|candidate| canonical_url(candidate, allow_loopback).ok())
        .collect()
}

pub(crate) fn discovery_targets(
    conn: &Connection,
    authors: &[PublicKey],
) -> Result<Vec<(String, Vec<PublicKey>)>, SocialError> {
    let now = time::now().as_second();
    let mut result = Vec::new();
    let mut statement = conn
        .prepare_cached(
            "SELECT 1 FROM discovery_attempts WHERE relay=?1 AND author=?2 AND expires>?3",
        )
        .map_err(private_storage_error)?;
    let relays: Vec<_> = relays(conn)?
        .into_iter()
        .filter(|relay| relay.discovery)
        .collect();
    let rotation = now.max(0) as usize / 30;
    let relay_start = rotation * 3 % relays.len().max(1);
    for relay in relays
        .iter()
        .cycle()
        .skip(relay_start)
        .take(relays.len().min(3))
    {
        let mut unknown = Vec::new();
        let start = if authors.is_empty() {
            0
        } else {
            rotation.wrapping_mul(MAX_DISCOVERY_AUTHORS_PER_RELAY) % authors.len()
        };
        for author in authors.iter().cycle().skip(start).take(authors.len()) {
            if !statement
                .exists((&relay.url, author.to_hex(), now))
                .map_err(private_storage_error)?
            {
                unknown.push(*author);
                if unknown.len() == MAX_DISCOVERY_AUTHORS_PER_RELAY {
                    break;
                }
            }
        }
        for authors in unknown.chunks(crate::sync::AUTHORS_PER_FILTER) {
            result.push((relay.url.clone(), authors.to_vec()));
        }
    }
    Ok(result)
}

pub(crate) fn mark_discovered(
    conn: &Connection,
    relay: &str,
    authors: &[PublicKey],
    complete: bool,
) -> Result<(), SocialError> {
    let now = time::now();
    let ttl = if complete {
        SignedDuration::from_mins(15)
    } else {
        SignedDuration::from_secs(30)
    };
    let expires = time::shift(now, ttl).as_second();
    let transaction = conn
        .unchecked_transaction()
        .map_err(private_storage_error)?;
    transaction
        .execute(
            "DELETE FROM discovery_attempts WHERE expires <= ?1",
            [now.as_second()],
        )
        .map_err(private_storage_error)?;
    for author in authors {
        transaction
            .execute(
                "INSERT INTO discovery_attempts(relay,author,expires) VALUES (?1,?2,?3)
             ON CONFLICT(relay,author) DO UPDATE SET expires=excluded.expires",
                (relay, author.to_hex(), expires),
            )
            .map_err(private_storage_error)?;
    }
    transaction
        .execute(
            "DELETE FROM discovery_attempts
             WHERE (relay, author) IN (
                 SELECT relay, author FROM discovery_attempts
                 ORDER BY expires ASC, relay ASC, author ASC
                 LIMIT max((SELECT count(*) FROM discovery_attempts) - ?1, 0)
             )",
            [MAX_DISCOVERY_ATTEMPTS],
        )
        .map_err(private_storage_error)?;
    transaction.commit().map_err(private_storage_error)
}
