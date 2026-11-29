use futures::StreamExt;
use nostr::prelude::{Event, Kind};
use nostrdb::SubscriptionStream;

use crate::runtime::Operation;
use crate::{SocialError, SocialSession};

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
        let id = event.id;
        let write = self
            .with_store(operation, |store| {
                // Identity and withdrawal evidence must survive a cache reset before
                // the asynchronous writer confirms a commit.
                if store.retain_identity_event(&event)? {
                    if matches!(event.kind, Kind::MuteList | Kind::EventDeletion) {
                        store.moderation.invalidate_mutes();
                        store.notify_moderation();
                    } else {
                        store.notify_views();
                    }
                }
                if let Some(observed) = store.public()?.typed_event(id)? {
                    return Ok(Write::Committed(observed));
                }
                let stream = store.public()?.subscribe_event(id)?;
                if let Some(observed) = store.public()?.typed_event(id)? {
                    return Ok(Write::Committed(observed));
                }
                store.collect_view_commits();
                let public = store.public.as_ref().ok_or(SocialError::PublicStorage)?;
                let staged = store
                    .arrivals
                    .stage(&public.db, id, operation.historical_page)?;
                if let Err(error) = store.public()?.enqueue_from(&event, relay) {
                    if staged {
                        store.arrivals.unstage(id);
                    }
                    return Err(error);
                }
                Ok(Write::Pending(stream))
            })
            .await?;
        let (committed, previously_observed) = match write {
            Write::Committed(event) => (event, true),
            Write::Pending(mut stream) => {
                let unconfirmed = |error| match error {
                    SocialError::Deadline => SocialError::CommitUnconfirmed,
                    error => error,
                };
                operation
                    .wait(async { Ok(stream.next().await) })
                    .await
                    .map_err(unconfirmed)?;
                let event = self
                    .with_store(operation, |store| store.public()?.typed_event(id))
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
                    public.enqueue_from(&event, Some(relay))?;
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
                                store.notify_views();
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
        Ok((committed, previously_observed))
    }
}
