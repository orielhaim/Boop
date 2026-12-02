use std::collections::HashMap;
use std::future::Future;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex, Weak};
use std::time::Duration;

use nostr::prelude::{Coordinate, EventId, Kind};
use tokio::runtime::Handle;
use tokio::sync::{Mutex as AsyncMutex, Notify, Semaphore, watch};
use tokio_util::sync::CancellationToken;
use tokio_util::task::TaskTracker;

use crate::PublicEventInfo;
use crate::host::AccountSigner;
use crate::protocol;
use crate::relay::Network;
use crate::runtime::{Operation, spawn};
use crate::storage::AccountStore;
use crate::{SessionPolicy, SocialCancellation, SocialError, SocialOptions};

#[derive(uniffi::Object)]
pub struct SocialSession {
    pub(crate) signer: Mutex<Option<Arc<AccountSigner>>>,
    pub(crate) store: Arc<AsyncMutex<Option<AccountStore>>>,
    pub(crate) cache_generation: Arc<AtomicU64>,
    pub(crate) public_write_stalled: AtomicBool,
    pub(crate) account: String,
    pub(crate) generation: u64,
    pub(crate) runtime: Handle,
    pub(crate) options: SocialOptions,
    pub(crate) authorization: Mutex<Authorization>,
    pub(crate) relay_access: crate::relay::RelayAccess,
    pub(crate) purge_policy_state: AtomicBool,
    pub(crate) permit: Arc<Semaphore>,
    pub(crate) dns: Arc<Semaphore>,
    pub(crate) tasks: TaskTracker,
    pub(crate) ingestion: Arc<AsyncMutex<()>>,
    pub(crate) identity_changes: AsyncMutex<()>,
    pub(crate) signing: AsyncMutex<()>,
    pub(crate) worker: AsyncMutex<()>,
    pub(crate) wake: Notify,
    pub(crate) network_changes: watch::Sender<u64>,
    pub(crate) active_search: Mutex<Option<Arc<SocialCancellation>>>,
    pub(crate) windows: Arc<Semaphore>,
    pub(crate) history_gates: Mutex<HashMap<String, Weak<AsyncMutex<()>>>>,
    pub(crate) read_samples: Mutex<HashMap<String, tokio::time::Instant>>,
    pub(crate) personalization_dwells: Mutex<HashMap<String, tokio::time::Instant>>,
}

#[derive(Default)]
pub(crate) struct Authorization {
    pub(crate) retired: bool,
    active: Option<Arc<Network>>,
}

impl SocialSession {
    pub(crate) fn history_gate(&self, key: String) -> Arc<AsyncMutex<()>> {
        let mut gates = self.history_gates.lock().unwrap();
        gates.retain(|_, gate| gate.strong_count() > 0);
        if let Some(gate) = gates.get(&key).and_then(Weak::upgrade) {
            return gate;
        }
        let gate = Arc::new(AsyncMutex::new(()));
        gates.insert(key, Arc::downgrade(&gate));
        gate
    }

    pub(crate) fn read_sample_cached(&self, key: &str, now: tokio::time::Instant) -> bool {
        let mut samples = self.read_samples.lock().unwrap();
        samples.retain(|_, expires| *expires > now);
        samples.contains_key(key)
    }

    pub(crate) fn remember_read_sample(&self, key: String, expires: tokio::time::Instant) {
        let mut samples = self.read_samples.lock().unwrap();
        samples.retain(|_, expiration| *expiration > tokio::time::Instant::now());
        if samples.len() >= 512
            && let Some(oldest) = samples
                .iter()
                .min_by_key(|(_, expiration)| **expiration)
                .map(|(key, _)| key.clone())
        {
            samples.remove(&oldest);
        }
        samples.insert(key, expires);
    }

    pub(crate) fn reserve_personalization_dwell(&self, event_id: &str) -> bool {
        let now = tokio::time::Instant::now();
        let mut dwells = self.personalization_dwells.lock().unwrap();
        dwells.retain(|_, expires| *expires > now);
        if dwells.contains_key(event_id) {
            return false;
        }
        if dwells.len() >= 512
            && let Some(oldest) = dwells
                .iter()
                .min_by_key(|(_, expiration)| **expiration)
                .map(|(key, _)| key.clone())
        {
            dwells.remove(&oldest);
        }
        dwells.insert(
            event_id.to_owned(),
            now + std::time::Duration::from_secs(8 * 60 * 60),
        );
        true
    }

    pub(crate) fn forget_personalization_dwell(&self, event_id: &str) {
        self.personalization_dwells.lock().unwrap().remove(event_id);
    }

    pub(crate) fn network_changes(&self) -> watch::Receiver<u64> {
        self.network_changes.subscribe()
    }

    pub(crate) fn notify_network_change(&self) {
        self.network_changes
            .send_modify(|revision| *revision = revision.wrapping_add(1));
    }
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
                let network = Arc::new(Network::with_access(
                    token.clone(),
                    self.dns.clone(),
                    self.options.allow_loopback_relay,
                    self.relay_access.clone(),
                ));
                authorization.active = Some(network.clone());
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
                    crate::media_cache::maintain(self.clone(), token.clone()),
                    &self.runtime,
                );
                self.tasks.spawn_on(
                    crate::notifications::observe_inbox(self.clone(), network, token),
                    &self.runtime,
                );
            }
        } else if let Some(active) = authorization.active.take() {
            active.policy.cancel();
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
            active.policy.cancel();
        }
    }

    pub async fn ingest_event(
        self: Arc<Self>,
        event_json: String,
        cancellation: Arc<SocialCancellation>,
    ) -> Result<String, SocialError> {
        self.run(cancellation, |session, operation, _network| async move {
            session
                .commit_event(protocol::admit(&event_json)?, &operation)
                .await
                .map(|(event, _)| event.as_json())
        })
        .await
    }

    /// Diagnostic read of verified public wire JSON. Use windows and search for moderated content.
    pub async fn cached_event_json(
        self: Arc<Self>,
        id: String,
    ) -> Result<Option<String>, SocialError> {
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

    /// Diagnostic read of recent cached note JSON without presentation or moderation.
    pub async fn recent_cached_notes_json(
        self: Arc<Self>,
        limit: u32,
    ) -> Result<Vec<String>, SocialError> {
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

    /// Diagnostic read of signed wire JSON retained by the publication ledger.
    pub async fn retained_signed_event_json(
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
    pub(crate) async fn maintain_public_cache_if_needed(
        self: Arc<Self>,
        policy: &CancellationToken,
    ) -> Result<(), SocialError> {
        let operation = Operation::background(policy, Some(Duration::from_secs(20)));
        let cache_mib = self.options.cache_mib;
        let pressure = self
            .with_store(&operation, |store| {
                let now = tokio::time::Instant::now();
                if store.cache_pressure_due.is_some_and(|due| due > now) {
                    return Ok(None);
                }
                let stalled = self.public_write_stalled.swap(false, Ordering::AcqRel);
                let pressure = store
                    .public_cache_under_pressure(cache_mib)
                    .unwrap_or(stalled);
                store.cache_pressure_due =
                    Some(now + Duration::from_secs(if pressure { 60 } else { 10 }));
                Ok(pressure.then(|| store.cache_epoch()))
            })
            .await?;
        if let Some(cache_epoch) = pressure {
            self.maintain_cache(&operation, move |store, operation| {
                if store.cache_epoch() == cache_epoch {
                    store.compact_cache_under_pressure(cache_mib, operation)?;
                }
                Ok(())
            })
            .await?;
        }
        Ok(())
    }

    async fn maintain_cache(
        self: Arc<Self>,
        operation: &Operation,
        action: impl FnOnce(&mut AccountStore, &Operation) -> Result<(), SocialError> + Send + 'static,
    ) -> Result<(), SocialError> {
        let ingestion = operation
            .wait(async { Ok(self.ingestion.clone().lock_owned().await) })
            .await?;
        let mut guard = operation
            .wait(async { Ok(self.store.clone().lock_owned().await) })
            .await?;
        let work = operation.clone();
        let task = tokio::task::spawn_blocking(move || {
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
        Ok((active.policy.clone(), active.clone()))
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
                (permit, active.policy.clone(), active.clone())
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

    pub(crate) async fn with_store_unchecked<T>(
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
}

fn parse_id(id: &str) -> Result<EventId, SocialError> {
    EventId::from_hex(id).map_err(|_| SocialError::InvalidEvent)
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
            public_write_stalled: AtomicBool::default(),
            store: Arc::new(AsyncMutex::new(Some(store))),
            runtime: runtime.handle().clone(),
            options: SocialOptions {
                storage_root: root.path().to_str().unwrap().to_owned(),
                operation_timeout_ms: 2_500,
                cache_mib: 16,
                allow_loopback_relay: false,
            },
            authorization: Default::default(),
            relay_access: crate::relay::RelayAccess::new(false),
            purge_policy_state: Default::default(),
            permit: Arc::new(Semaphore::new(16)),
            dns: Arc::new(Semaphore::new(1)),
            tasks: Default::default(),
            ingestion: Default::default(),
            identity_changes: Default::default(),
            signing: Default::default(),
            worker: Default::default(),
            wake: Default::default(),
            network_changes: watch::channel(0).0,
            active_search: Default::default(),
            windows: Arc::new(Semaphore::new(1)),
            history_gates: Default::default(),
            read_samples: Default::default(),
            personalization_dwells: Default::default(),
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
                            .typed_event(parse_id(&id)?)?
                            .map(|event| {
                                protocol::validate(&event)?;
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
                            .read_view()?
                            .latest(&coordinate)?
                            .map(|event| event.as_json()))
                    })
                    .await
            },
        )
        .await
    }
}

impl SocialSession {
    pub(crate) fn account_signer(&self) -> Result<Arc<AccountSigner>, SocialError> {
        self.signer
            .lock()
            .unwrap()
            .clone()
            .ok_or(SocialError::Retired)
    }
}
