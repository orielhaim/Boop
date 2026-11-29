use std::collections::{BTreeMap, BTreeSet};
use std::num::NonZeroUsize;
use std::sync::Arc;
use std::time::Duration;

use crate::relay::{Network, RequestPriority};
use crate::runtime::Operation;
use crate::{SocialCancellation, SocialSession, sync};

use nostr::prelude::{Coordinate, Event, Kind, PublicKey};
use nostr_gossip::{BestRelaySelection, GossipAllowedRelays, NostrGossip};
use nostr_gossip_memory::prelude::NostrGossipMemory;
use rusqlite::{Connection, params};

use crate::SocialError;
use crate::relay::canonical_url;
use crate::storage::{AccountStore, private_error as private_storage_error};
use crate::time;
use jiff::SignedDuration;

const MAX_CONFIGURED_RELAYS: usize = 64;
const MAX_DISCOVERY_ATTEMPTS: i64 = 50_000;
const MAX_DISCOVERY_AUTHORS_PER_RELAY: usize = 96;

/// A relay selected by the account for public social traffic.
#[derive(Debug, Clone, PartialEq, Eq, uniffi::Record)]
pub struct RelayConfig {
    pub url: String,
    pub read: bool,
    pub write: bool,
    pub discovery: bool,
}

/// Create account relay preferences and discovery cooldown state.
pub(crate) fn migrate(conn: &Connection) -> Result<(), SocialError> {
    conn.execute_batch(
        "CREATE TABLE relay_config (
             url TEXT PRIMARY KEY NOT NULL,
             read INTEGER NOT NULL CHECK (read IN (0, 1)),
             write INTEGER NOT NULL CHECK (write IN (0, 1)),
             discovery INTEGER NOT NULL CHECK (discovery IN (0, 1))
         ) WITHOUT ROWID;
         CREATE TABLE discovery_attempts (
             relay TEXT NOT NULL, author TEXT NOT NULL, expires INTEGER NOT NULL,
             PRIMARY KEY(relay, author)
         ) WITHOUT ROWID;",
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

pub(crate) fn clear_discovery(conn: &Connection) -> Result<(), SocialError> {
    conn.execute("DELETE FROM discovery_attempts", [])
        .map_err(private_storage_error)?;
    Ok(())
}

pub(crate) struct Routing {
    configured: Vec<RelayConfig>,
    declarations: Vec<Event>,
}

impl Routing {
    pub(crate) fn load(store: &AccountStore, authors: &[PublicKey]) -> Result<Self, SocialError> {
        let configured = relays(&store.private)?;
        if authors.is_empty() {
            return Ok(Self {
                configured,
                declarations: Vec::new(),
            });
        }
        let coordinates = authors
            .iter()
            .map(|key| Coordinate::new(Kind::RelayList, *key))
            .collect::<Vec<_>>();
        let read = store.read_view()?;
        let mut declarations: Vec<_> = read.latest_many(&coordinates)?.into_values().collect();
        let withdrawn = read.withdrawals(&declarations.iter().collect::<Vec<_>>())?;
        let now = time::to_nostr(time::now());
        declarations.retain(|event| !event.is_expired_at(now) && !withdrawn.contains(&event.id));
        Ok(Self {
            configured,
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
        let mut routes = BTreeMap::<String, Vec<PublicKey>>::new();
        for author in authors.iter().copied().collect::<BTreeSet<_>>() {
            let mut selected = best(
                &gossip,
                &author,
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
            for url in selected {
                routes.entry(url).or_default().push(author);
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

#[uniffi::export]
impl SocialSession {
    pub async fn configure_relays(
        self: Arc<Self>,
        relays: Vec<RelayConfig>,
    ) -> Result<(), SocialError> {
        self.run(
            SocialCancellation::new(),
            |session, operation, _| async move {
                session
                    .with_store(&operation, |store| {
                        configure(
                            &store.private,
                            &relays,
                            session.options.allow_loopback_relay,
                        )?;
                        store.notify_views();
                        Ok(())
                    })
                    .await
            },
        )
        .await
    }

    pub async fn configured_relays(self: Arc<Self>) -> Result<Vec<RelayConfig>, SocialError> {
        self.run(
            SocialCancellation::new(),
            |session, operation, _| async move {
                session
                    .with_store(&operation, |store| relays(&store.private))
                    .await
            },
        )
        .await
    }
}

pub(crate) enum DiscoveryFallback<'a> {
    None,
    Read(&'a [String]),
    Write(PublicKey),
    Identity,
}

impl SocialSession {
    pub(crate) async fn discover(
        &self,
        network: &Network,
        authors: &[PublicKey],
        operation: &Operation,
        fallback: DiscoveryFallback<'_>,
    ) -> Result<(), SocialError> {
        let (targets, cache_epoch, configured_fallback, cached_write) = self
            .with_store(operation, |store| {
                let configured = relays(&store.private)?;
                let targets = discovery_targets(&store.private, authors, &configured)?;
                let configured_fallback = match fallback {
                    DiscoveryFallback::None => false,
                    DiscoveryFallback::Read(hints) => {
                        configured.iter().any(|relay| relay.read)
                            || !canonical_candidates(hints, self.options.allow_loopback_relay)
                                .is_empty()
                    }
                    DiscoveryFallback::Write(_) => configured.iter().any(|relay| relay.write),
                    DiscoveryFallback::Identity => {
                        configured.iter().any(|relay| relay.read || relay.write)
                    }
                };
                let cached_write = if let DiscoveryFallback::Write(author) = fallback
                    && !configured_fallback
                    && !targets.is_empty()
                {
                    Some((author, Routing::load(store, &[author])?))
                } else {
                    None
                };
                Ok((
                    targets,
                    store.cache_epoch(),
                    configured_fallback,
                    cached_write,
                ))
            })
            .await?;
        let has_fallback = if let Some((author, routing)) = cached_write {
            !operation
                .wait(routing.write_routes(&author, &[], self.options.allow_loopback_relay))
                .await?
                .is_empty()
        } else {
            configured_fallback
        };
        if !has_fallback {
            return self
                .discover_batches(network, operation, targets, cache_epoch)
                .await;
        }
        let child = operation
            .reserve(Duration::from_millis(500) + sync::SUBSCRIPTION_CLOSE_TIMEOUT)
            .limited_to(Duration::from_millis(750));
        let result = self
            .discover_batches(network, &child, targets, cache_epoch)
            .await;
        operation.check()?;
        match result {
            Err(SocialError::Deadline) => Ok(()),
            result => result,
        }
    }

    async fn discover_batches(
        &self,
        network: &Network,
        operation: &Operation,
        targets: Vec<(String, Vec<PublicKey>)>,
        cache_epoch: u64,
    ) -> Result<(), SocialError> {
        for (url, authors) in targets {
            let _slot = network.slot(RequestPriority::Discovery, operation).await?;
            // Reserve only the batch we are about to attempt. Marking all returned batches
            // before taking a slot could cool down work skipped by a deadline or cancellation.
            let reserved = self
                .with_store(operation, |store| {
                    if store.cache_epoch() != cache_epoch {
                        return Ok(false);
                    }
                    mark_discovered(&store.private, &url, &authors, false)?;
                    Ok(true)
                })
                .await?;
            if !reserved {
                break;
            }
            let result = async {
                let peer = network.peer(&url, operation).await?;
                peer.connect(operation).await?;
                sync::discover(self, &peer, authors.clone(), operation).await
            }
            .await;
            operation.check()?;
            if matches!(result, Ok(())) {
                self.with_store(operation, |store| {
                    if store.cache_epoch() != cache_epoch {
                        return Ok(());
                    }
                    mark_discovered(&store.private, &url, &authors, true)
                })
                .await?;
            }
        }
        Ok(())
    }
}

fn discovery_targets(
    conn: &Connection,
    authors: &[PublicKey],
    configured: &[RelayConfig],
) -> Result<Vec<(String, Vec<PublicKey>)>, SocialError> {
    let now = time::now().as_second();
    let mut result = Vec::new();
    let mut statement = conn
        .prepare_cached(
            "SELECT 1 FROM discovery_attempts WHERE relay=?1 AND author=?2 AND expires>?3",
        )
        .map_err(private_storage_error)?;
    let relays: Vec<_> = configured.iter().filter(|relay| relay.discovery).collect();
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
             ON CONFLICT(relay,author) DO UPDATE
                 SET expires=max(discovery_attempts.expires, excluded.expires)",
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

#[cfg(test)]
mod tests {
    use nostr::prelude::{EventBuilder, FinalizeEvent, Keys, Tag};

    use super::*;

    #[test]
    fn failed_retry_does_not_shorten_a_complete_discovery_cooldown() {
        let db = Connection::open_in_memory().unwrap();
        migrate(&db).unwrap();
        let author = Keys::generate().public_key();
        let relay = "wss://relay.example";

        mark_discovered(&db, relay, &[author], true).unwrap();
        let complete_expiry: i64 = db
            .query_row(
                "SELECT expires FROM discovery_attempts WHERE relay=?1 AND author=?2",
                (relay, author.to_hex()),
                |row| row.get(0),
            )
            .unwrap();
        mark_discovered(&db, relay, &[author], false).unwrap();
        let retry_expiry: i64 = db
            .query_row(
                "SELECT expires FROM discovery_attempts WHERE relay=?1 AND author=?2",
                (relay, author.to_hex()),
                |row| row.get(0),
            )
            .unwrap();

        assert_eq!(retry_expiry, complete_expiry);
    }

    #[tokio::test]
    async fn read_routes_keep_authors_across_more_than_sixty_four_relays() {
        let declarations = (0..96)
            .map(|index| {
                let url = format!("wss://relay-{index}.example");
                EventBuilder::new(Kind::RelayList, "")
                    .tag(Tag::parse(["r", &url, "write"]).unwrap())
                    .finalize(&Keys::generate())
                    .unwrap()
            })
            .collect::<Vec<_>>();
        let authors = declarations
            .iter()
            .map(|event| event.pubkey)
            .collect::<Vec<_>>();
        let router = Routing {
            configured: Vec::new(),
            declarations,
        };
        let routes = router.read_routes(&authors, &[], false).await.unwrap();

        assert_eq!(routes.len(), 96);
        assert_eq!(
            routes.values().flatten().collect::<BTreeSet<_>>().len(),
            authors.len()
        );
    }
}
