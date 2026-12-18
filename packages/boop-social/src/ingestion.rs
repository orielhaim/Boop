use std::sync::atomic::Ordering;

use futures::StreamExt;
use nostr::prelude::{Event, Filter, Kind};
use nostrdb::SubscriptionStream;

use crate::runtime::Operation;
use crate::storage::PageAdmission;
use crate::{SocialError, SocialSession};

// Bound the number of live commit subscriptions and release the account
// ingestion lock between groups so foreground requests and cache resets can run.
pub(crate) const COMMIT_BATCH: usize = 16;

enum Write {
    Committed(Event),
    Pending(SubscriptionStream),
}

impl SocialSession {
    pub(crate) async fn commit_event(
        &self,
        event: Event,
        operation: &Operation,
    ) -> Result<(Event, bool), SocialError> {
        self.commit_from(event, None, operation).await
    }

    pub(crate) async fn commit_from(
        &self,
        event: Event,
        relay: Option<&str>,
        operation: &Operation,
    ) -> Result<(Event, bool), SocialError> {
        let _ingest = operation
            .wait(async { Ok(self.ingestion.lock().await) })
            .await?;
        self.commit(&event, relay, None, operation).await
    }

    pub(crate) async fn commit_batch(
        &self,
        events: &[Event],
        relay: &str,
        history: Option<(u64, Option<&PageAdmission>)>,
        operation: &Operation,
    ) -> Result<Vec<(Event, bool)>, SocialError> {
        debug_assert!(events.len() <= COMMIT_BATCH);
        let _ingest = operation
            .wait(async { Ok(self.ingestion.lock().await) })
            .await?;
        // Relay reads already deduplicate by ID. Let NostrDB ingest several
        // verified events together, preserving the independent commit and relay
        // provenance checks, input order, and one cancellation boundary.
        futures::future::try_join_all(
            events
                .iter()
                .map(|event| self.commit(event, Some(relay), history, operation)),
        )
        .await
    }

    async fn commit(
        &self,
        event: &Event,
        relay: Option<&str>,
        history: Option<(u64, Option<&PageAdmission>)>,
        operation: &Operation,
    ) -> Result<(Event, bool), SocialError> {
        let id = event.id;
        let write = self
            .with_store(operation, |store| {
                if history.is_some_and(|(epoch, _)| epoch != store.cache_epoch()) {
                    return Err(SocialError::CommitUnconfirmed);
                }
                // Identity and withdrawal evidence must survive a cache reset before
                // the asynchronous writer confirms a commit.
                if store.retain_identity_event(event)? {
                    if matches!(event.kind, Kind::MuteList | Kind::EventDeletion) {
                        store.moderation.invalidate_mutes();
                        store.notify_moderation();
                    } else {
                        store.notify_views();
                    }
                }
                if let Some(observed) = store.public()?.typed_event(id)? {
                    store.committed_post(id)?;
                    return Ok(Write::Committed(observed));
                }
                let stream = store.public()?.subscribe_event(id)?;
                if let Some(observed) = store.public()?.typed_event(id)? {
                    store.committed_post(id)?;
                    return Ok(Write::Committed(observed));
                }
                store.collect_view_commits();
                store.enqueue_event(event, relay, history.and_then(|(_, page)| page))?;
                Ok(Write::Pending(stream))
            })
            .await?;
        let (committed, previously_observed) = match write {
            Write::Committed(event) => (event, true),
            Write::Pending(mut stream) => {
                let unconfirmed = |error| match error {
                    SocialError::Deadline => {
                        self.public_write_stalled.store(true, Ordering::Release);
                        SocialError::CommitUnconfirmed
                    }
                    error => error,
                };
                operation
                    .wait(async { Ok(stream.next().await) })
                    .await
                    .map_err(unconfirmed)?;
                let event = self
                    .with_store(operation, |store| {
                        let observed = store.public()?.typed_event(id)?;
                        if observed.is_some() {
                            store.committed_post(id)?;
                        }
                        Ok(observed)
                    })
                    .await
                    .map_err(unconfirmed)?
                    .ok_or(SocialError::CommitUnconfirmed)?;
                (event, false)
            }
        };
        if committed.id != id {
            return Err(SocialError::PublicStorage);
        }
        committed.verify().map_err(|_| SocialError::PublicStorage)?;
        if let Some(relay) = relay {
            let added = self
                .with_store(operation, |store| {
                    let public = store.public()?;
                    if public.seen_on_relay(id, relay)? {
                        return Ok(false);
                    }
                    public.enqueue_from(event, Some(relay))?;
                    Ok(true)
                })
                .await?;
            if added {
                // NostrDB does not notify subscriptions for metadata-only commits.
                let mut seen = false;
                for delay in [2, 8, 32, 128] {
                    operation
                        .wait(async {
                            tokio::time::sleep(std::time::Duration::from_millis(delay)).await;
                            Ok(())
                        })
                        .await?;
                    seen = self
                        .with_store(operation, |store| {
                            if store.public()?.seen_on_relay(id, relay)? {
                                store.relay_observed(id, relay)?;
                                return Ok(true);
                            }
                            Ok(false)
                        })
                        .await?;
                    if seen {
                        break;
                    }
                }
                if !seen {
                    return Err(SocialError::CommitUnconfirmed);
                }
            }
        }
        if previously_observed && let Some((epoch, Some(page))) = history {
            self.with_store(operation, |store| {
                if store.cache_epoch() != epoch {
                    return Err(SocialError::CommitUnconfirmed);
                }
                page.admit_cached(
                    store,
                    relay.expect("history has a relay"),
                    &Filter::new().id(id),
                    operation,
                )
            })
            .await?;
        }
        Ok((committed, previously_observed))
    }
}
