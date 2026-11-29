use std::future::Future;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};

use futures::StreamExt;
use nostr::event::AsyncSignEvent;
use nostr::prelude::{Coordinate, Event, EventId, Kind, PublicKey, Tag, Timestamp, UnsignedEvent};
use tokio::runtime::Handle;
use tokio::sync::{Mutex as AsyncMutex, Notify, RwLock, Semaphore};
use tokio_util::sync::CancellationToken;
use tokio_util::task::TaskTracker;

use crate::config::MAX_NOTE_BYTES;
use crate::host::AccountSigner;
use crate::publication::{Attempt, AttemptOutcome, Publication};
use crate::relay::{self, Network, RequestPriority};
use crate::runtime::{Operation, spawn};
use crate::storage::{AccountStore, admit_event};
use crate::sync::{self, Scope};
use crate::{
    Coverage, IdentityBase, IdentityChange, IdentityKind, PublicEventInfo, RelayConfig, SyncQuery,
};
use crate::{SessionPolicy, SocialCancellation, SocialError, SocialOptions};
use crate::{identity, protocol, publication, routing};

#[derive(uniffi::Object)]
pub struct SocialSession {
    pub(crate) signer: Mutex<Option<Arc<AccountSigner>>>,
    pub(crate) store: Arc<AsyncMutex<Option<AccountStore>>>,
    pub(crate) cache_readers: Arc<RwLock<()>>,
    pub(crate) cache_generation: Arc<AtomicU64>,
    pub(crate) account: String,
    pub(crate) generation: u64,
    pub(crate) runtime: Handle,
    pub(crate) options: SocialOptions,
    pub(crate) authorization: Mutex<Authorization>,
    pub(crate) purge_policy_state: AtomicBool,
    pub(crate) permit: Arc<Semaphore>,
    pub(crate) dns: Arc<Semaphore>,
    pub(crate) tasks: TaskTracker,
    pub(crate) ingestion: Arc<AsyncMutex<()>>,
    pub(crate) identity_changes: AsyncMutex<()>,
    pub(crate) signing: AsyncMutex<()>,
    pub(crate) worker: AsyncMutex<()>,
    pub(crate) wake: Notify,
    pub(crate) active_send: Mutex<Option<(String, Arc<SocialCancellation>)>>,
    pub(crate) active_search: Mutex<Option<Arc<SocialCancellation>>>,
    pub(crate) windows: Arc<Semaphore>,
}

#[derive(Default)]
pub(crate) struct Authorization {
    pub(crate) retired: bool,
    active: Option<Active>,
}

struct Active {
    token: CancellationToken,
    network: Arc<Network>,
}

#[uniffi::export]
impl SocialSession {
    pub fn account(&self) -> String {
        self.account.clone()
    }

    pub fn generation(&self) -> u64 {
        self.generation
    }

    pub fn set_policy(self: Arc<Self>, policy: SessionPolicy) -> Result<(), SocialError> {
        let mut authorization = self.authorization.lock().unwrap();
        if authorization.retired {
            return Err(SocialError::Retired);
        }
        if policy.permits_operations() {
            if authorization.active.is_none() {
                let token = CancellationToken::new();
                let network = Arc::new(Network::new(
                    token.clone(),
                    self.dns.clone(),
                    self.options.allow_loopback_relay,
                ));
                authorization.active = Some(Active {
                    token: token.clone(),
                    network: network.clone(),
                });
                let session = self.clone();
                let worker_token = token.clone();
                let worker_network = network.clone();
                self.tasks.spawn_on(
                    async move {
                        session.supervise(worker_token, worker_network).await;
                    },
                    &self.runtime,
                );
                let session = self.clone();
                let moderation_token = token.clone();
                self.tasks.spawn_on(
                    async move {
                        crate::moderation::observe_blocks(&session, moderation_token).await;
                    },
                    &self.runtime,
                );
                self.tasks.spawn_on(
                    crate::notifications::observe_inbox(self.clone(), network, token),
                    &self.runtime,
                );
            }
        } else if let Some(active) = authorization.active.take() {
            active.token.cancel();
            self.purge_policy_state.store(true, Ordering::Release);
            let session = self.clone();
            self.tasks.spawn_on(
                async move {
                    let _ = session
                        .with_store_unchecked(|store| {
                            session.clear_policy_state(store);
                            Ok(())
                        })
                        .await;
                },
                &self.runtime,
            );
        }
        Ok(())
    }

    /// Immediately revoke admission and cancel ongoing work. Retirement is terminal.
    pub fn invalidate(&self) {
        let mut authorization = self.authorization.lock().unwrap();
        authorization.retired = true;
        if let Some(active) = authorization.active.take() {
            active.token.cancel();
        }
    }

    pub async fn sign_note(
        self: Arc<Self>,
        content: String,
        cancellation: Arc<SocialCancellation>,
    ) -> Result<String, SocialError> {
        self.run(cancellation, |session, operation, _network| async move {
            let (_, event) = session.sign(content, &operation).await?;
            Ok(event.as_json())
        })
        .await
    }

    pub async fn ingest_event(
        self: Arc<Self>,
        event_json: String,
        cancellation: Arc<SocialCancellation>,
    ) -> Result<String, SocialError> {
        self.run(cancellation, |session, operation, _network| async move {
            session
                .commit_event(admit_event(&event_json)?, &operation)
                .await
                .map(|(event, _)| event.as_json())
        })
        .await
    }

    pub async fn cached_event(self: Arc<Self>, id: String) -> Result<Option<String>, SocialError> {
        self.run(
            SocialCancellation::new(),
            move |session, operation, _network| async move {
                let id = parse_id(&id)?;
                session
                    .with_store(&operation, |store| store.public()?.event(id))
                    .await
            },
        )
        .await
    }

    pub async fn recent_notes(self: Arc<Self>, limit: u32) -> Result<Vec<String>, SocialError> {
        self.run(
            SocialCancellation::new(),
            move |session, operation, _network| async move {
                session
                    .with_store(&operation, |store| store.public()?.recent(limit))
                    .await
            },
        )
        .await
    }

    pub async fn retained_signed_event(
        self: Arc<Self>,
        id: String,
    ) -> Result<Option<String>, SocialError> {
        self.run(
            SocialCancellation::new(),
            move |session, operation, _network| async move {
                let id = parse_id(&id)?;
                session
                    .with_store(&operation, |store| store.signed(id))
                    .await
            },
        )
        .await
    }

    pub async fn reset_cache(self: Arc<Self>) -> Result<(), SocialError> {
        self.run(
            SocialCancellation::new(),
            move |session, operation, _network| async move {
                let cache_mib = session.options.cache_mib;
                session
                    .maintain_cache(&operation, move |store, _| store.reset_cache(cache_mib))
                    .await
            },
        )
        .await
    }

    pub async fn compact_public_cache(
        self: Arc<Self>,
        cancellation: Arc<SocialCancellation>,
    ) -> Result<(), SocialError> {
        self.run(cancellation, move |session, operation, _| async move {
            let cache_mib = session.options.cache_mib;
            session
                .maintain_cache(&operation, move |store, operation| {
                    store.compact_cache(cache_mib, operation)
                })
                .await
        })
        .await
    }
}

impl SocialSession {
    async fn maintain_cache(
        self: Arc<Self>,
        operation: &Operation,
        action: impl FnOnce(&mut AccountStore, &Operation) -> Result<(), SocialError> + Send + 'static,
    ) -> Result<(), SocialError> {
        let cache = operation
            .wait(async { Ok(self.cache_readers.clone().write_owned().await) })
            .await?;
        let ingestion = operation
            .wait(async { Ok(self.ingestion.clone().lock_owned().await) })
            .await?;
        let mut guard = operation
            .wait(async { Ok(self.store.clone().lock_owned().await) })
            .await?;
        let work = operation.clone();
        let task = tokio::task::spawn_blocking(move || {
            let _cache = cache;
            let _ingestion = ingestion;
            work.check()?;
            let store = guard.as_mut().ok_or(SocialError::Retired)?;
            self.clear_policy_state(store);
            action(store, &work)
        });
        operation
            .wait(async { task.await.map_err(|_| SocialError::Runtime)? })
            .await
    }

    pub(crate) fn view_access(&self) -> Result<(CancellationToken, Arc<Network>), SocialError> {
        let authorization = self.authorization.lock().unwrap();
        if authorization.retired {
            return Err(SocialError::Retired);
        }
        let active = authorization
            .active
            .as_ref()
            .ok_or(SocialError::Unauthorized)?;
        Ok((active.token.clone(), active.network.clone()))
    }

    pub(crate) async fn close(&self) {
        self.invalidate();
        self.tasks.close();
        self.tasks.wait().await;
        let _permit = self
            .permit
            .acquire_many(16)
            .await
            .expect("session semaphore is never closed");
        drop(self.signer.lock().unwrap().take());
        let _cache = self.cache_readers.write().await;
        let store = self.store.lock().await.take();
        if store.is_some() {
            let _ = tokio::task::spawn_blocking(move || drop(store)).await;
        }
    }

    pub(crate) async fn run<T, F, Fut>(
        self: Arc<Self>,
        cancellation: Arc<SocialCancellation>,
        action: F,
    ) -> Result<T, SocialError>
    where
        T: Send + 'static,
        F: FnOnce(Arc<Self>, Operation, Arc<Network>) -> Fut + Send + 'static,
        Fut: Future<Output = Result<T, SocialError>> + Send + 'static,
    {
        let budget = self.options.deadline();
        self.run_with_budget(cancellation, Some(budget), action)
            .await
    }

    pub(crate) async fn run_with_budget<T, F, Fut>(
        self: Arc<Self>,
        cancellation: Arc<SocialCancellation>,
        budget: Option<std::time::Duration>,
        action: F,
    ) -> Result<T, SocialError>
    where
        T: Send + 'static,
        F: FnOnce(Arc<Self>, Operation, Arc<Network>) -> Fut + Send + 'static,
        Fut: Future<Output = Result<T, SocialError>> + Send + 'static,
    {
        let dropped = CancellationToken::new();
        let _on_drop = dropped.clone().drop_guard();
        let runtime = self.runtime.clone();
        spawn(&runtime, async move {
            let (permit, token, network) = {
                let authorization = self.authorization.lock().unwrap();
                if authorization.retired {
                    return Err(SocialError::Retired);
                }
                let active = authorization
                    .active
                    .as_ref()
                    .ok_or(SocialError::Unauthorized)?;
                let permit = self
                    .permit
                    .clone()
                    .try_acquire_owned()
                    .map_err(|_| SocialError::Busy)?;
                (permit, active.token.clone(), active.network.clone())
            };
            let _permit = permit;
            let operation = Operation::new(token, cancellation, dropped, budget);
            operation.check()?;
            let result = action(self, operation.clone(), network).await?;
            operation.check()?;
            Ok(result)
        })
        .await
    }

    pub(crate) async fn with_store<T>(
        &self,
        operation: &Operation,
        action: impl FnOnce(&mut AccountStore) -> Result<T, SocialError>,
    ) -> Result<T, SocialError> {
        let mut guard = operation
            .wait(async { Ok(self.store.lock().await) })
            .await?;
        // Database calls are synchronous. Only the lock holder leaves the Tokio scheduler.
        tokio::task::block_in_place(|| {
            let store = guard.as_mut().ok_or(SocialError::Retired)?;
            operation.check()?;
            self.clear_policy_state(store);
            action(store)
        })
    }

    pub(crate) fn cache_epoch_matches(&self, epoch: u64) -> bool {
        self.cache_generation.load(Ordering::Acquire) == epoch
    }

    async fn with_store_unchecked<T>(
        &self,
        action: impl FnOnce(&mut AccountStore) -> Result<T, SocialError>,
    ) -> Result<T, SocialError> {
        let mut guard = self.store.lock().await;
        tokio::task::block_in_place(|| action(guard.as_mut().ok_or(SocialError::Retired)?))
    }

    fn clear_policy_state(&self, store: &mut AccountStore) {
        if self.purge_policy_state.swap(false, Ordering::AcqRel) {
            store.lists.0.clear();
            store.moderation.deactivate();
            store.notify_moderation();
        }
    }

    async fn sign(
        &self,
        content: String,
        operation: &Operation,
    ) -> Result<(Arc<AccountSigner>, Event), SocialError> {
        validate_note(&content)?;
        let _signing = self.signing.try_lock().map_err(|_| SocialError::Busy)?;
        let signer = self.account_signer()?;
        let unsigned = UnsignedEvent::new(
            signer.account,
            Timestamp::now(),
            Kind::TextNote,
            [],
            content,
        );
        let event = operation.wait(signer.sign_event_async(unsigned)).await?;
        admit_event(&event.as_json())?;
        Ok((signer, event))
    }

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
        let observed = self
            .with_store(operation, |store| {
                // The signed identity event is authoritative independently of the public cache.
                // Persist it before enqueueing across the asynchronous NostrDB writer boundary.
                if store.retain_identity_event(&event)? {
                    if matches!(event.kind, Kind::MuteList | Kind::EventDeletion) {
                        store.moderation.invalidate_mutes();
                        store.notify_moderation();
                    } else {
                        store.notify_views();
                    }
                }
                store.public()?.typed_event(id)
            })
            .await?;
        let previously_observed = observed.is_some();
        let committed = if let Some(json) = observed {
            json
        } else {
            let mut stream = self
                .with_store(operation, |store| {
                    let stream = store.public()?.subscribe_event(id)?;
                    if store.public()?.typed_event(id)?.is_none() {
                        store.collect_view_commits();
                        store.public()?.enqueue_from(&event, relay)?;
                    }
                    Ok(stream)
                })
                .await?;
            // A retry can race a commit from a cancelled operation. Check once after subscribing
            // to cover that gap, then use the native stream to wait for the writer.
            match self
                .with_store(operation, |store| store.public()?.typed_event(id))
                .await?
            {
                Some(json) => json,
                None => {
                    let notification = operation.wait(async { Ok(stream.next().await) }).await;
                    match notification {
                        Ok(_) => {}
                        Err(SocialError::Deadline) => return Err(SocialError::CommitUnconfirmed),
                        Err(error) => return Err(error),
                    }
                    let observed = self
                        .with_store(operation, |store| store.public()?.typed_event(id))
                        .await?;
                    observed.ok_or(SocialError::CommitUnconfirmed)?
                }
            }
        };
        if committed.id != id {
            return Err(SocialError::PublicStorage);
        }
        protocol::validate_cached_payload(&committed).map_err(|_| SocialError::PublicStorage)?;
        committed.verify().map_err(|_| SocialError::PublicStorage)?;
        self.with_store(operation, |store| {
            if !previously_observed {
                store.observe_graph_commit(event.kind);
            }
            store.process_notification_commit(&event)
        })
        .await?;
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
        if event.kind == Kind::RelayList {
            self.with_store(operation, |store| {
                routing::record_declaration(&store.private, &event)
            })
            .await?;
        }
        Ok((committed, previously_observed))
    }
}

fn parse_id(id: &str) -> Result<EventId, SocialError> {
    EventId::from_hex(id).map_err(|_| SocialError::InvalidEvent)
}
fn validate_note(content: &str) -> Result<(), SocialError> {
    if content.trim().is_empty() || content.len() > MAX_NOTE_BYTES || content.contains('\0') {
        Err(SocialError::InvalidEvent)
    } else {
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn cache_maintenance_does_not_block_cancellation_or_runtime_workers() {
        use nostr::prelude::Keys;
        use std::time::Duration;
        use tokio::sync::oneshot;
        use zeroize::Zeroizing;

        let runtime = crate::runtime::runtime().unwrap();
        let root = tempfile::tempdir().unwrap();
        let account = Keys::generate().public_key().to_hex();
        let store =
            AccountStore::open(root.path(), &account, Zeroizing::new(vec![7; 32]), 16).unwrap();
        let session = Arc::new(SocialSession {
            account,
            generation: 1,
            signer: Mutex::new(None),
            cache_generation: store.cache_generation.clone(),
            store: Arc::new(AsyncMutex::new(Some(store))),
            cache_readers: Default::default(),
            runtime: runtime.handle().clone(),
            options: SocialOptions {
                storage_root: root.path().to_str().unwrap().to_owned(),
                operation_timeout_ms: 2_500,
                cache_mib: 16,
                allow_loopback_relay: false,
            },
            authorization: Default::default(),
            purge_policy_state: Default::default(),
            permit: Arc::new(Semaphore::new(16)),
            dns: Arc::new(Semaphore::new(1)),
            tasks: Default::default(),
            ingestion: Default::default(),
            identity_changes: Default::default(),
            signing: Default::default(),
            worker: Default::default(),
            wake: Default::default(),
            active_send: Default::default(),
            active_search: Default::default(),
            windows: Arc::new(Semaphore::new(1)),
        });
        let operation = |cancel| {
            Operation::new(
                CancellationToken::new(),
                cancel,
                CancellationToken::new(),
                None,
            )
        };
        let (started, running) = oneshot::channel();
        let (release, blocked) = std::sync::mpsc::channel();
        let maintenance = session.clone();
        let maintenance_cancel = SocialCancellation::new();
        let work = operation(maintenance_cancel.clone());
        let worker = runtime.spawn(async move {
            maintenance
                .maintain_cache(&work, move |_, operation| {
                    started.send(()).unwrap();
                    blocked.recv_timeout(Duration::from_secs(5)).unwrap();
                    operation.check()
                })
                .await
        });
        running.await.unwrap();
        let cancellation = SocialCancellation::new();
        let readers = (0..2)
            .map(|_| {
                let reader = session.clone();
                let work = operation(cancellation.clone());
                runtime.spawn(async move { reader.with_store(&work, |_| Ok(())).await })
            })
            .collect::<Vec<_>>();
        runtime.spawn(async move {
            tokio::task::yield_now().await;
            cancellation.cancel();
        });
        let results =
            tokio::time::timeout(Duration::from_secs(2), futures::future::join_all(readers)).await;
        maintenance_cancel.cancel();
        let stopped = tokio::time::timeout(Duration::from_secs(2), worker).await;
        release.send(()).unwrap();
        assert!(
            results
                .unwrap()
                .into_iter()
                .all(|result| matches!(result.unwrap(), Err(SocialError::Cancelled)))
        );
        assert!(matches!(
            stopped.unwrap().unwrap(),
            Err(SocialError::Cancelled)
        ));
        session.close().await;
        runtime.shutdown_background();
    }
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
                        routing::configure(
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
                    .with_store(&operation, |store| routing::relays(&store.private))
                    .await
            },
        )
        .await
    }

    pub async fn event_info(
        self: Arc<Self>,
        id: String,
    ) -> Result<Option<PublicEventInfo>, SocialError> {
        self.run(
            SocialCancellation::new(),
            |session, operation, _| async move {
                session
                    .with_store(&operation, |store| {
                        let public = store.public()?;
                        public
                            .event(parse_id(&id)?)?
                            .map(|json| {
                                let event = admit_event(&json)?;
                                let mut info = PublicEventInfo::from_verified(
                                    &event,
                                    session.options.allow_loopback_relay,
                                )?;
                                info.withdrawn = store.withdrawn(&event)?;
                                Ok(info)
                            })
                            .transpose()
                    })
                    .await
            },
        )
        .await
    }

    pub async fn current_identity(
        self: Arc<Self>,
        author: String,
        kind: IdentityKind,
    ) -> Result<Option<String>, SocialError> {
        self.replacement(author, kind.event_kind().as_u16(), String::new())
            .await
    }

    pub async fn replacement(
        self: Arc<Self>,
        author: String,
        kind: u16,
        identifier: String,
    ) -> Result<Option<String>, SocialError> {
        let kind = Kind::from(kind);
        protocol::classify(kind)?;
        if !kind.is_addressable() && (!kind.is_replaceable() || !identifier.is_empty())
            || identifier.len() > 4096
            || identifier.contains('\0')
        {
            return Err(SocialError::InvalidEvent);
        }
        let coordinate =
            Coordinate::new(kind, crate::host::parse_account(&author)?).identifier(identifier);
        self.run(
            SocialCancellation::new(),
            |session, operation, _| async move {
                session
                    .with_store(&operation, |store| {
                        Ok(store
                            .public()?
                            .latest(&coordinate)?
                            .map(|event| event.as_json()))
                    })
                    .await
            },
        )
        .await
    }

    pub async fn synchronize(
        self: Arc<Self>,
        query: SyncQuery,
        cancellation: Arc<SocialCancellation>,
    ) -> Result<Vec<Coverage>, SocialError> {
        self.run(cancellation, |session, operation, network| async move {
            let scopes = session.scopes(&query, &operation, &network).await?;
            let work = operation.reserve(std::time::Duration::from_millis(25));
            let reports = futures::stream::iter(scopes)
                .map(|(url, scope)| {
                    let network = &network;
                    let operation = &work;
                    let session = &session;
                    async move {
                        let mut unavailable = sync::unavailable(url.clone(), &scope);
                        let Ok(_slot) = network.slot(query.priority, operation).await else {
                            unavailable.state = crate::CoverageState::Interrupted;
                            return (None, vec![unavailable]);
                        };
                        let connect = operation.limited_to(std::time::Duration::from_secs(2));
                        let Ok(peer) = network.peer(&url, &connect).await else {
                            return (None, vec![unavailable]);
                        };
                        if peer.connect(&connect).await.is_err() {
                            return (None, vec![unavailable]);
                        }
                        let incomplete =
                            |error: &SocialError| sync::incomplete(url.clone(), &scope, error);
                        sync::history(session, &peer, &url, &scope, operation)
                            .await
                            .map(|(epoch, reports)| (Some(epoch), reports))
                            .unwrap_or_else(|error| (None, vec![incomplete(&error)]))
                    }
                })
                .buffered(6)
                .collect::<Vec<_>>()
                .await;
            let current = session
                .with_store(&operation, |store| Ok(store.cache_epoch()))
                .await?;
            Ok(reports
                .into_iter()
                .flat_map(|(epoch, reports)| {
                    reports.into_iter().map(move |mut report| {
                        if epoch.is_some_and(|epoch| epoch != current) {
                            report.state = crate::CoverageState::Uncommitted;
                            report.complete_through = None;
                        }
                        report
                    })
                })
                .collect())
        })
        .await
    }

    pub async fn subscribe_live(
        self: Arc<Self>,
        query: SyncQuery,
        cancellation: Arc<SocialCancellation>,
    ) -> Result<(), SocialError> {
        if query.until.is_some() {
            return Err(SocialError::InvalidConfiguration);
        }
        self.run_with_budget(
            cancellation,
            None,
            |session, operation, network| async move {
                let connection_budget = session.options.deadline();
                let scopes = session
                    .scopes(&query, &operation.limited_to(connection_budget), &network)
                    .await?;
                if scopes.len() > 4 {
                    return Err(SocialError::InvalidConfiguration);
                }
                let operation = operation.child();
                let reports = futures::stream::iter(scopes)
                    .map(|(url, scope)| {
                        let network = &network;
                        let operation = &operation;
                        let session = &session;
                        async move {
                            let mut since = scope.range.since;
                            let mut retry = std::time::Duration::from_secs(1);
                            loop {
                                let result = async {
                                    let _slot = network.live_slot(operation).await?;
                                    let setup = operation.limited_to(connection_budget);
                                    let peer = network.peer(&url, &setup).await?;
                                    peer.connect(&setup).await?;
                                    let lease =
                                        operation.limited_to(std::time::Duration::from_secs(10));
                                    sync::live(session, &peer, &url, &scope, &mut since, &lease)
                                        .await
                                }
                                .await;
                                match result {
                                    Err(
                                        SocialError::Relay
                                        | SocialError::Busy
                                        | SocialError::Deadline,
                                    ) => {
                                        operation
                                            .wait(async {
                                                tokio::time::sleep(retry).await;
                                                Ok(())
                                            })
                                            .await?;
                                        retry = (retry * 2).min(std::time::Duration::from_secs(30));
                                    }
                                    Ok(()) => retry = std::time::Duration::from_secs(1),
                                    result => return result,
                                }
                            }
                        }
                    })
                    .buffer_unordered(4);
                futures::pin_mut!(reports);
                let mut first_error = None;
                while let Some(result) = reports.next().await {
                    if let Err(error) = result {
                        first_error.get_or_insert(error);
                        operation.policy_token().cancel();
                    }
                }
                first_error.map_or(Ok(()), Err)
            },
        )
        .await
    }

    pub async fn enqueue_note(
        self: Arc<Self>,
        token: String,
        content: String,
        cancellation: Arc<SocialCancellation>,
    ) -> Result<Publication, SocialError> {
        self.enqueue_public_event(token, 1, content, Vec::new(), cancellation)
            .await
    }

    pub async fn enqueue_public_event(
        self: Arc<Self>,
        token: String,
        kind: u16,
        content: String,
        tags: Vec<Vec<String>>,
        cancellation: Arc<SocialCancellation>,
    ) -> Result<Publication, SocialError> {
        if !protocol::publishable_post(Kind::from(kind)) || tags.len() > 128 {
            return Err(SocialError::InvalidEvent);
        }
        validate_note_content(kind, &content)?;
        let tags = tags
            .into_iter()
            .map(Tag::parse)
            .collect::<Result<Vec<_>, _>>()
            .map_err(|_| SocialError::InvalidEvent)?;
        self.run(
            cancellation,
            move |session, operation, network| async move {
                let signer = session.account_signer()?;
                let unsigned = UnsignedEvent::new(
                    signer.account,
                    Timestamp::now(),
                    Kind::from(kind),
                    tags,
                    content,
                );
                protocol::validate_unsigned(&unsigned)?;
                let request = serde_json::to_string(&(kind, &unsigned.content, &unsigned.tags))
                    .map_err(|_| SocialError::InvalidEvent)?;
                if let Some(existing) = session
                    .with_store(&operation, |store| {
                        publication::status_for_request(&store.private, &token, &request)
                    })
                    .await?
                {
                    return Ok(existing);
                }
                session
                    .discover(&network, &[signer.account], &operation)
                    .await?;
                session
                    .enqueue(&operation, &token, &request, &unsigned)
                    .await
            },
        )
        .await
    }

    pub async fn publication_status(
        self: Arc<Self>,
        token: String,
    ) -> Result<Option<Publication>, SocialError> {
        self.run(
            SocialCancellation::new(),
            |session, operation, _| async move {
                session
                    .with_store(&operation, |store| {
                        publication::status(&store.private, &token)
                    })
                    .await
            },
        )
        .await
    }

    /// Release receipts the caller has permanently retired. Pending and uncertain work is protected.
    pub async fn release_publication_receipts(
        self: Arc<Self>,
        tokens: Vec<String>,
    ) -> Result<(), SocialError> {
        if !(1..=128).contains(&tokens.len()) {
            return Err(SocialError::InvalidConfiguration);
        }
        self.run(
            SocialCancellation::new(),
            move |session, operation, _| async move {
                session
                    .with_store(&operation, |store| {
                        publication::release_receipts(&mut store.private, &tokens)?;
                        store.notify_views();
                        Ok(())
                    })
                    .await?;
                session.wake.notify_one();
                Ok(())
            },
        )
        .await
    }

    pub async fn cancel_publication(
        self: Arc<Self>,
        token: String,
    ) -> Result<Publication, SocialError> {
        self.run(
            SocialCancellation::new(),
            |session, operation, _| async move {
                let publication = session
                    .with_store(&operation, |store| {
                        let publication = publication::cancel(&mut store.private, &token)?;
                        store.notify_views();
                        Ok(publication)
                    })
                    .await?;
                if let Some((active_token, cancellation)) =
                    session.active_send.lock().unwrap().as_ref()
                    && active_token == &token
                {
                    cancellation.cancel();
                }
                Ok(publication)
            },
        )
        .await
    }

    pub async fn mutate_identity(
        self: Arc<Self>,
        token: String,
        base: IdentityBase,
        change: IdentityChange,
        cancellation: Arc<SocialCancellation>,
    ) -> Result<Option<Publication>, SocialError> {
        self.run(cancellation, |session, operation, network| async move {
            let _mutation = operation
                .wait(async { Ok(session.identity_changes.lock().await) })
                .await?;
            change.validate(session.options.allow_loopback_relay)?;
            let signer = session.account_signer()?;
            let kind = change.kind();
            let owned = operation.wait(signer.identity_owned(kind)).await?;
            let request = format!("identity:{base:?}:{change:?}");
            if owned
                && session
                    .resolve_host_receipt(&operation, &token, &request, &signer, (&base, &change))
                    .await?
            {
                return Ok(None);
            }
            if owned && kind == IdentityKind::Mutes {
                let base_head = session
                    .with_store(&operation, |store| {
                        let coordinate = Coordinate::new(Kind::MuteList, signer.account);
                        crate::lists::authoritative_head(
                            &store.private,
                            &coordinate,
                            store.public()?.latest(&coordinate)?,
                        )
                    })
                    .await?;
                session
                    .delegate_identity(
                        &operation,
                        &token,
                        &request,
                        &signer,
                        Some(signer.identity_request(change, base, None)),
                        base_head.as_ref(),
                    )
                    .await?;
                return Ok(None);
            }
            if !owned
                && let Some(existing) = session
                    .with_store(&operation, |store| {
                        publication::status_for_request(&store.private, &token, &request)
                    })
                    .await?
            {
                return Ok(Some(existing));
            }
            let coordinate = Coordinate::new(kind.event_kind(), signer.account);
            let latest = session
                .identity_head(&network, &coordinate, &operation)
                .await?;
            let unsigned = identity::prepare(signer.account, &base, latest.as_ref(), &change)?;
            if owned {
                if unsigned.is_none() {
                    session
                        .verify_host_identity_noop(
                            &operation,
                            &signer,
                            &base,
                            &change,
                            latest.as_ref(),
                        )
                        .await?;
                    return Ok(None);
                }
                session
                    .delegate_identity(
                        &operation,
                        &token,
                        &request,
                        &signer,
                        unsigned.map(|event| signer.identity_request(change, base, Some(event))),
                        latest.as_ref(),
                    )
                    .await?;
                return Ok(None);
            }
            match unsigned {
                Some(unsigned) => session
                    .enqueue(&operation, &token, &request, &unsigned)
                    .await
                    .map(Some),
                None => Ok(None),
            }
        })
        .await
    }
}

fn validate_note_content(kind: u16, content: &str) -> Result<(), SocialError> {
    if kind == 1 {
        return validate_note(content);
    }
    if content.len() > MAX_NOTE_BYTES || content.contains('\0') {
        return Err(SocialError::InvalidEvent);
    }
    Ok(())
}
impl SocialSession {
    pub(crate) async fn identity_head(
        &self,
        network: &Network,
        coordinate: &Coordinate,
        operation: &Operation,
    ) -> Result<Option<Event>, SocialError> {
        let filter = protocol::replacement_filter(coordinate);
        self.discover(network, &[coordinate.public_key], operation)
            .await?;
        let routes = self
            .with_store(operation, |store| {
                routing::Routing::load(&store.private, &[coordinate.public_key])
            })
            .await?;
        let configured = self
            .with_store(operation, |store| routing::relays(&store.private))
            .await?;
        let mut targets: Vec<_> = configured
            .into_iter()
            .filter(|relay| relay.read || relay.write)
            .map(|relay| relay.url)
            .collect();
        targets.extend(
            routes
                .write_routes(
                    &coordinate.public_key,
                    &[],
                    self.options.allow_loopback_relay,
                )
                .await?,
        );
        targets.sort_unstable();
        targets.dedup();
        if targets.is_empty() || targets.len() > 16 {
            return Err(SocialError::IdentityUnavailable);
        }
        let mut latest = None;
        {
            let responses = futures::stream::iter(targets)
                .map(|url| {
                    let filter = filter.clone();
                    let session = self;
                    async move {
                        let _slot = network
                            .slot(RequestPriority::Interactive, operation)
                            .await?;
                        let peer = network.peer(&url, operation).await?;
                        peer.connect(operation)
                            .await
                            .map_err(|_| SocialError::IdentityUnavailable)?;
                        sync::identity_snapshot(session, &peer, &url, filter, operation).await
                    }
                })
                .buffer_unordered(4)
                .collect::<Vec<_>>()
                .await;
            for response in responses {
                if let Some(event) = response?
                    && latest
                        .as_ref()
                        .is_none_or(|previous| protocol::wins(&event, previous))
                {
                    latest = Some(event);
                }
            }
        }
        let cached = self
            .with_store(operation, |store| {
                let cached = store.public()?.latest(coordinate)?;
                if crate::lists::is_list(coordinate.kind) {
                    crate::lists::authoritative_head(&store.private, coordinate, cached)
                } else {
                    Ok(cached)
                }
            })
            .await?;
        if cached.as_ref().map(|event| event.id) != latest.as_ref().map(|event| event.id) {
            return Err(SocialError::IdentityUnavailable);
        }
        Ok(latest)
    }

    pub(crate) async fn resolve_host_receipt(
        &self,
        operation: &Operation,
        token: &str,
        request: &str,
        signer: &AccountSigner,
        (base, change): (&IdentityBase, &IdentityChange),
    ) -> Result<bool, SocialError> {
        use identity::HostReceipt;
        match self
            .with_store(operation, |store| {
                identity::host_receipt(&store.private, token, request)
            })
            .await?
        {
            HostReceipt::Missing => return Ok(false),
            HostReceipt::Confirmed => return Ok(true),
            HostReceipt::Uncertain { .. } => {}
        }
        let receipt_order = self
            .with_store(operation, |store| {
                identity::host_receipt(&store.private, token, request)
            })
            .await?;
        let HostReceipt::Uncertain {
            base_event_id,
            base_created_at,
        } = receipt_order
        else {
            return Err(SocialError::HostIdentityMutation);
        };
        let observed = operation
            .wait(async {
                signer.authorize().await?;
                let account = signer.account.to_hex();
                let kind = change.kind();
                let observed = if kind == IdentityKind::Mutes {
                    let head = signer.host.block_list(account, signer.generation).await?;
                    let cached = self
                        .with_store(operation, |store| {
                            let coordinate = Coordinate::new(Kind::MuteList, signer.account);
                            let event = crate::lists::authoritative_head(
                                &store.private,
                                &coordinate,
                                store.public()?.latest(&coordinate)?,
                            )?;
                            Ok(event.filter(|event| {
                                head.mute_list
                                    .as_ref()
                                    .and_then(|mute| mute.event_id.as_deref())
                                    == Some(event.id.to_hex().as_str())
                            }))
                        })
                        .await?;
                    match head.mute_list {
                        Some(head) => identity::mute_change_observed(
                            head,
                            base_event_id.as_deref(),
                            base_created_at,
                            cached.as_ref(),
                            change,
                        )?,
                        None => false,
                    }
                } else {
                    match signer
                        .host
                        .authoritative_identity(account, signer.generation, kind)
                        .await?
                    {
                        Some(raw) => {
                            let event = admit_event(&raw)?;
                            !event.is_expired()
                                && identity::ranks_after_base(
                                    base_event_id.as_deref(),
                                    base_created_at,
                                    &event,
                                )
                                && identity::change_observed(signer.account, &event, base, change)
                        }
                        None => false,
                    }
                };
                signer.authorize().await?;
                Ok(observed)
            })
            .await?;
        if observed {
            self.with_store(operation, |store| {
                identity::finish_host_receipt(&store.private, token, &Ok(()), true)
            })
            .await?;
            return Ok(true);
        }
        Err(SocialError::HostIdentityMutation)
    }

    pub(crate) async fn delegate_identity(
        &self,
        operation: &Operation,
        token: &str,
        request: &str,
        signer: &AccountSigner,
        mutation: Option<crate::HostIdentityRequest>,
        base_head: Option<&Event>,
    ) -> Result<(), SocialError> {
        self.with_store(operation, |store| {
            let mutation = mutation.as_ref().ok_or(SocialError::HostIdentityMutation)?;
            identity::claim_host_receipt(&store.private, token, request, &mutation.base, base_head)
        })
        .await?;
        let mut dispatched = false;
        let mut host_result = None;
        let result = operation
            .wait(async {
                if let Some(mutation) = mutation {
                    if !signer.identity_owned(mutation.change.kind()).await? {
                        return Err(SocialError::Unauthorized);
                    }
                    operation.check()?;
                    dispatched = true;
                    host_result = Some(
                        signer
                            .host
                            .mutate_identity(mutation)
                            .await
                            .map_err(SocialError::from),
                    );
                }
                Ok(())
            })
            .await;
        let result = host_result.unwrap_or(result);
        self.with_store_unchecked(|store| {
            identity::finish_host_receipt(&store.private, token, &result, dispatched)
        })
        .await
        .map_err(|_| SocialError::HostIdentityMutation)?;
        match result {
            Err(
                SocialError::IdentityUnavailable
                | SocialError::IdentityConflict
                | SocialError::Unauthorized
                | SocialError::IdentityMismatch,
            )
            | Ok(()) => result,
            Err(_) if !dispatched => result,
            Err(_) => Err(SocialError::HostIdentityMutation),
        }
    }

    pub(crate) fn account_signer(&self) -> Result<Arc<AccountSigner>, SocialError> {
        self.signer
            .lock()
            .unwrap()
            .clone()
            .ok_or(SocialError::Retired)
    }

    pub(crate) async fn discover(
        &self,
        network: &Network,
        authors: &[PublicKey],
        operation: &Operation,
    ) -> Result<(), SocialError> {
        let targets = self
            .with_store(operation, |store| {
                routing::discovery_targets(&store.private, authors)
            })
            .await?;
        for (url, authors) in targets {
            let _slot = network.slot(RequestPriority::Discovery, operation).await?;
            // Reserve only the batch we are about to attempt. Marking all returned batches
            // before taking a slot could cool down work skipped by a deadline or cancellation.
            self.with_store(operation, |store| {
                routing::mark_discovered(&store.private, &url, &authors, false)
            })
            .await?;
            let result = async {
                let peer = network.peer(&url, operation).await?;
                peer.connect(operation).await?;
                sync::discover(self, &peer, authors.clone(), operation).await
            }
            .await;
            if matches!(result, Ok(())) {
                self.with_store(operation, |store| {
                    routing::mark_discovered(&store.private, &url, &authors, true)
                })
                .await?;
            }
            operation.check()?;
        }
        Ok(())
    }

    async fn verify_host_identity_noop(
        &self,
        operation: &Operation,
        signer: &AccountSigner,
        base: &IdentityBase,
        change: &IdentityChange,
        expected: Option<&Event>,
    ) -> Result<(), SocialError> {
        let raw = operation
            .wait(async {
                signer.authorize().await?;
                let raw = signer
                    .host
                    .authoritative_identity(
                        signer.account.to_hex(),
                        signer.generation,
                        change.kind(),
                    )
                    .await?;
                signer.authorize().await?;
                Ok(raw)
            })
            .await?;
        let observed = raw.as_deref().map(admit_event).transpose()?;
        if observed.as_ref().map(|event| event.id) != expected.map(|event| event.id)
            || identity::prepare(signer.account, base, observed.as_ref(), change)?.is_some()
        {
            return Err(SocialError::HostIdentityMutation);
        }
        Ok(())
    }

    async fn scopes(
        &self,
        query: &SyncQuery,
        operation: &Operation,
        network: &Network,
    ) -> Result<Vec<(String, Scope)>, SocialError> {
        let (authors, kinds, range) = query.parse()?;
        self.discover(network, &authors, operation).await?;
        let routing = self
            .with_store(operation, |store| {
                routing::Routing::load(&store.private, &authors)
            })
            .await?;
        let routes = routing
            .read_routes(
                &authors,
                &query.relay_hints,
                self.options.allow_loopback_relay,
            )
            .await?;
        let routed: std::collections::HashSet<_> = routes.values().flatten().copied().collect();
        if authors.iter().any(|author| !routed.contains(author)) {
            return Err(SocialError::Relay);
        }
        Ok(routes
            .into_iter()
            .flat_map(|(url, authors)| {
                authors
                    .chunks(sync::AUTHORS_PER_FILTER)
                    .map(|authors| {
                        (
                            url.clone(),
                            Scope::new(
                                nostr::prelude::Filter::new()
                                    .authors(authors.iter().copied())
                                    .kinds(kinds.iter().copied()),
                                range,
                            ),
                        )
                    })
                    .collect::<Vec<_>>()
            })
            .collect())
    }

    pub(crate) async fn enqueue(
        &self,
        operation: &Operation,
        token: &str,
        request: &str,
        unsigned: &UnsignedEvent,
    ) -> Result<Publication, SocialError> {
        self.enqueue_to(
            operation,
            token,
            request,
            unsigned,
            std::collections::BTreeSet::new(),
        )
        .await
    }

    pub(crate) async fn enqueue_to(
        &self,
        operation: &Operation,
        token: &str,
        request: &str,
        unsigned: &UnsignedEvent,
        destinations: std::collections::BTreeSet<String>,
    ) -> Result<Publication, SocialError> {
        let recipients = if protocol::publishable_post(unsigned.kind) {
            unsigned
                .tags
                .public_keys()
                .filter(|key| *key != unsigned.pubkey)
                .collect::<std::collections::BTreeSet<_>>()
                .into_iter()
                .take(16)
                .collect::<Vec<_>>()
        } else {
            Vec::new()
        };
        let mut authors = vec![unsigned.pubkey];
        authors.extend(&recipients);
        let routing = self
            .with_store(operation, |store| {
                routing::Routing::load(&store.private, &authors)
            })
            .await?;
        let mut urls: Vec<_> = destinations.into_iter().collect();
        let routed = routing
            .write_routes(
                &unsigned.pubkey,
                &recipients,
                self.options.allow_loopback_relay,
            )
            .await?;
        for url in routed {
            if urls.len() == 16 {
                break;
            }
            if !urls.contains(&url) {
                urls.push(url);
            }
        }
        if unsigned.kind == Kind::RelayList {
            for tag in unsigned.tags.iter() {
                let [name, url, rest @ ..] = tag.as_slice() else {
                    continue;
                };
                if name == "r"
                    && rest.first().is_none_or(|role| role == "write")
                    && let Ok(url) = relay::canonical_url(url, self.options.allow_loopback_relay)
                    && !urls.contains(&url)
                    && urls.len() < 16
                {
                    urls.push(url);
                }
            }
        }
        let publication = self
            .with_store(operation, |store| {
                if identity::has_host_receipt(&store.private, token)? {
                    return Err(SocialError::PublicationConflict);
                }
                publication::enqueue(&mut store.private, token, request, unsigned, &urls)
            })
            .await?;
        self.wake.notify_one();
        Ok(publication)
    }

    async fn supervise(&self, token: CancellationToken, network: Arc<Network>) {
        {
            let _worker = self.worker.lock().await;
            let mut recover = true;
            loop {
                if token.is_cancelled() {
                    break;
                }
                let operation = Operation::new(
                    token.clone(),
                    SocialCancellation::new(),
                    CancellationToken::new(),
                    Some(self.options.deadline()),
                );
                let recovery = if recover {
                    self.with_store(&operation, |store| publication::recover(&mut store.private))
                        .await
                } else {
                    Ok(())
                };
                let step = match recovery {
                    Ok(()) => {
                        recover = false;
                        self.worker_step(&token, &network, &operation).await
                    }
                    Err(error) => Err(error),
                };
                let delay = match step {
                    Ok(true) => continue,
                    Ok(false) => {
                        self.with_store(&operation, |store| publication::retry_wait(&store.private))
                            .await
                    }
                    Err(error) => Err(error),
                };
                let delay = match delay {
                    Ok(delay) => delay,
                    Err(error) => {
                        recover = true;
                        tracing::warn!(category = ?std::mem::discriminant(&error), "publication worker could not complete a step");
                        Some(std::time::Duration::from_secs(5))
                    }
                };
                tokio::select! {
                    () = token.cancelled() => break,
                    () = self.wake.notified() => {},
                    () = async {
                        if let Some(delay) = delay {
                            tokio::time::sleep(delay).await;
                        } else {
                            std::future::pending().await
                        }
                    } => {},
                }
            }
        }
        network.shutdown().await;
    }

    async fn worker_step(
        &self,
        policy: &CancellationToken,
        network: &Network,
        operation: &Operation,
    ) -> Result<bool, SocialError> {
        let local = self
            .with_store(operation, |store| {
                publication::claim_local_ingestion(&mut store.private)
            })
            .await?;
        if let Some(local) = local {
            let result = self
                .commit_from(local.event.clone(), Some(&local.relay_url), operation)
                .await;
            self.with_store_unchecked(|store| {
                publication::finish_local_ingestion(&store.private, &local, result.is_ok())?;
                store.notify_views();
                Ok(())
            })
            .await?;
            if let Err(error) = result {
                tracing::debug!(
                    category = ?std::mem::discriminant(&error),
                    "acknowledged event local ingestion deferred"
                );
            }
            return Ok(true);
        }

        let signer = self.account_signer()?;
        let mut signed = false;
        let pending = self
            .with_store(operation, |store| {
                publication::pending_signatures(&store.private)
            })
            .await?;
        if let Some(token) = pending.first() {
            let _signing = operation
                .wait(async { Ok(self.signing.lock().await) })
                .await?;
            let unsigned = self
                .with_store(operation, |store| {
                    publication::claim_signing(&store.private, token)
                })
                .await?;
            if let Some(unsigned) = unsigned {
                let result = operation
                    .wait(signer.sign_event_async(unsigned))
                    .await
                    .and_then(|event| protocol::validate(&event).map(|_| event));
                signed = self
                    .with_store_unchecked(|store| {
                        let db = &mut store.private;
                        match result {
                            Ok(event) => {
                                if let Err(error) = publication::finish_signing(db, token, &event) {
                                    publication::release_signing(db, token)?;
                                    return Err(error);
                                }
                                Ok(true)
                            }
                            Err(
                                SocialError::InvalidSignature
                                | SocialError::InvalidEvent
                                | SocialError::IdentityMismatch,
                            ) => {
                                publication::reject_signing(db, token)?;
                                Ok(true)
                            }
                            Err(error) => {
                                publication::release_signing(db, token)?;
                                tracing::debug!(
                                    category = ?std::mem::discriminant(&error),
                                    "publication signing deferred"
                                );
                                Ok(false)
                            }
                        }
                    })
                    .await?;
            }
        }
        let due = self
            .with_store(operation, |store| publication::retry_wait(&store.private))
            .await?;
        if due.is_none_or(|delay| !delay.is_zero()) {
            return Ok(signed);
        }
        let _slot = network
            .slot(RequestPriority::Interactive, operation)
            .await?;
        let attempt = self
            .with_store(operation, |store| {
                let attempt = publication::claim_attempt(&mut store.private)?;
                if attempt.is_some() {
                    store.notify_views();
                }
                Ok(attempt)
            })
            .await?;
        let Some(attempt) = attempt else {
            return Ok(signed);
        };
        let cancellation = SocialCancellation::new();
        {
            let mut sending = self.active_send.lock().unwrap();
            *sending = Some((attempt.token.clone(), cancellation.clone()));
        }
        let operation = Operation::new(
            policy.clone(),
            cancellation,
            CancellationToken::new(),
            Some(self.options.deadline()),
        );
        let outcome = self
            .send_attempt(network, &signer, &attempt, &operation)
            .await;
        self.active_send.lock().unwrap().take();
        self.with_store_unchecked(|store| {
            publication::finish_attempt(&mut store.private, &attempt, outcome)?;
            store.notify_views();
            Ok(())
        })
        .await?;
        Ok(true)
    }

    async fn send_attempt(
        &self,
        network: &Network,
        signer: &AccountSigner,
        attempt: &Attempt,
        operation: &Operation,
    ) -> AttemptOutcome {
        if attempt.event.pubkey != signer.account {
            return AttemptOutcome::Rejected;
        }
        let Ok(url) = relay::canonical_url(&attempt.relay_url, self.options.allow_loopback_relay)
        else {
            return AttemptOutcome::Rejected;
        };
        let Ok(peer) = network.peer(&url, operation).await else {
            return AttemptOutcome::Retry;
        };
        if peer.connect(operation).await.is_err() {
            return AttemptOutcome::Retry;
        }
        let mut exposed = false;
        let result = peer
            .send(&attempt.event, operation, async {
                if !self
                    .with_store(operation, |store| {
                        publication::attempt_is_active(&store.private, attempt)
                    })
                    .await?
                {
                    return Err(SocialError::Cancelled);
                }
                signer.authorize().await?;
                exposed = true;
                Ok(())
            })
            .await;
        match result {
            Ok((true, _)) => AttemptOutcome::Accepted,
            Ok((false, message)) if message.starts_with("duplicate:") => {
                match peer.fetch_exact(attempt.event.id, operation).await {
                    Ok(event) if protocol::validate(&event).is_ok() => AttemptOutcome::Accepted,
                    _ => AttemptOutcome::Unknown,
                }
            }
            Ok((false, message))
                if message.starts_with("rate-limited:") || message.starts_with("error:") =>
            {
                AttemptOutcome::Retry
            }
            Ok((false, _)) => AttemptOutcome::Rejected,
            Err(_) if exposed => AttemptOutcome::Unknown,
            Err(_) => AttemptOutcome::Retry,
        }
    }
}
