use std::path::PathBuf;
use std::sync::{Arc, Mutex};

use tokio::runtime::{Handle, Runtime};
use tokio::sync::{Mutex as AsyncMutex, Semaphore, watch};
use zeroize::Zeroizing;

use crate::host::{AccountSigner, parse_account};
use crate::runtime::{runtime, spawn};
use crate::storage::{AccountStore, lock_root, remove_directory};
use crate::{HostSigner, SocialError, SocialOptions, SocialSession};

#[derive(uniffi::Object)]
pub struct SocialEngine {
    runtime: Mutex<Option<Runtime>>,
    storage_lock: Mutex<Option<std::fs::File>>,
    handle: Handle,
    options: SocialOptions,
    restrict_relays: bool,
    state: AsyncMutex<State>,
    shutdown_started: Mutex<bool>,
    shutdown_finished: watch::Sender<bool>,
    dns: Arc<Semaphore>,
}

#[derive(Default)]
struct State {
    closed: bool,
    generation: u64,
    active: Option<Arc<SocialSession>>,
}

impl SocialEngine {
    fn open(options: SocialOptions, restrict_relays: bool) -> Result<Arc<Self>, SocialError> {
        options.validate()?;
        let storage_lock = lock_root(std::path::Path::new(&options.storage_root))?;
        let runtime = runtime()?;
        Ok(Arc::new(Self {
            handle: runtime.handle().clone(),
            runtime: Mutex::new(Some(runtime)),
            storage_lock: Mutex::new(Some(storage_lock)),
            options,
            restrict_relays,
            state: AsyncMutex::new(State::default()),
            shutdown_started: Mutex::new(false),
            shutdown_finished: watch::channel(false).0,
            dns: Arc::new(Semaphore::new(1)),
        }))
    }
}

#[uniffi::export]
impl SocialEngine {
    #[uniffi::constructor]
    pub fn new(options: SocialOptions) -> Result<Arc<Self>, SocialError> {
        Self::open(options, false)
    }

    /// Keep every network operation within the host's configured relay roles.
    /// No network routes are admitted until the host configures the active session.
    #[uniffi::constructor]
    pub fn new_restricted(options: SocialOptions) -> Result<Arc<Self>, SocialError> {
        Self::open(options, true)
    }

    /// Activate a new, initially inactive generation. The host enables it after binding it.
    pub async fn activate(
        self: Arc<Self>,
        account: String,
        signer: Arc<dyn HostSigner>,
        storage_key: Vec<u8>,
    ) -> Result<Arc<SocialSession>, SocialError> {
        let key = Zeroizing::new(storage_key);
        if key.len() != 32 {
            return Err(SocialError::InvalidStorageKey);
        }
        let public_key = parse_account(&account)?;
        let handle = self.handle.clone();
        spawn(&handle, async move {
            let mut state = self.state.try_lock().map_err(|_| SocialError::Busy)?;
            if state.closed {
                return Err(SocialError::Closed);
            }
            state.retire().await;
            state.generation = state
                .generation
                .checked_add(1)
                .ok_or(SocialError::Runtime)?;
            let root = PathBuf::from(&self.options.storage_root);
            let directory = account.clone();
            let cache_mib = self.options.cache_mib;
            let restrict_relays = self.restrict_relays;
            let store = tokio::task::spawn_blocking(move || {
                let mut store = AccountStore::open(&root, &directory, key, cache_mib)?;
                store.restrict_relays = restrict_relays;
                Ok::<_, SocialError>(store)
            })
            .await
            .map_err(|_| SocialError::Runtime)??;
            let session = Arc::new(SocialSession {
                account,
                generation: state.generation,
                signer: Mutex::new(Some(Arc::new(AccountSigner {
                    account: public_key,
                    generation: state.generation,
                    host: signer,
                }))),
                cache_generation: store.cache_generation.clone(),
                public_write_stalled: Default::default(),
                store: Arc::new(AsyncMutex::new(Some(store))),
                runtime: self.handle.clone(),
                options: self.options.clone(),
                authorization: Mutex::default(),
                relay_access: crate::relay::RelayAccess::new(restrict_relays),
                purge_policy_state: Default::default(),
                permit: Arc::new(Semaphore::new(16)),
                dns: self.dns.clone(),
                tasks: Default::default(),
                ingestion: Default::default(),
                identity_changes: Default::default(),
                signing: Default::default(),
                worker: Default::default(),
                wake: Default::default(),
                network_changes: tokio::sync::watch::channel(0).0,
                active_search: Default::default(),
                windows: Arc::new(Semaphore::new(8)),
                history_gates: Default::default(),
                read_samples: Default::default(),
                personalization_dwells: Default::default(),
            });
            state.active = Some(session.clone());
            Ok(session)
        })
        .await
    }

    pub async fn retire(self: Arc<Self>, generation: u64) -> Result<(), SocialError> {
        let handle = self.handle.clone();
        spawn(&handle, async move {
            let mut state = self.state.try_lock().map_err(|_| SocialError::Busy)?;
            if state
                .active
                .as_ref()
                .is_some_and(|session| session.generation == generation)
            {
                state.retire().await;
            }
            Ok(())
        })
        .await
    }

    pub async fn remove_account(self: Arc<Self>, account: String) -> Result<(), SocialError> {
        self.clear_account_files(account, false).await
    }

    /// Recover a closed account's cache independently of its encrypted database.
    pub async fn reset_closed_account_cache(
        self: Arc<Self>,
        account: String,
    ) -> Result<(), SocialError> {
        self.clear_account_files(account, true).await
    }

    pub async fn shutdown(self: Arc<Self>) -> Result<(), SocialError> {
        let mut finished = self.shutdown_finished.subscribe();
        {
            let mut started = self.shutdown_started.lock().unwrap();
            if !*started {
                let engine = self.clone();
                std::thread::Builder::new()
                    .name("boop-social-shutdown".to_owned())
                    .spawn(move || {
                        let runtime = engine.runtime.lock().unwrap().take().unwrap();
                        runtime.block_on(async {
                            let mut state = engine.state.lock().await;
                            state.closed = true;
                            state.retire().await;
                        });
                        runtime.shutdown_background();
                        drop(engine.storage_lock.lock().unwrap().take());
                        engine.shutdown_finished.send_replace(true);
                    })
                    .map_err(|_| SocialError::Runtime)?;
                *started = true;
            }
        }
        finished
            .wait_for(|finished| *finished)
            .await
            .map_err(|_| SocialError::Runtime)?;
        Ok(())
    }
}

impl SocialEngine {
    async fn clear_account_files(
        self: Arc<Self>,
        account: String,
        cache_only: bool,
    ) -> Result<(), SocialError> {
        parse_account(&account)?;
        let handle = self.handle.clone();
        spawn(&handle, async move {
            let mut state = self.state.try_lock().map_err(|_| SocialError::Busy)?;
            if state.closed {
                return Err(SocialError::Closed);
            }
            if state
                .active
                .as_ref()
                .is_some_and(|session| session.account == account)
            {
                state.retire().await;
            }
            let root = PathBuf::from(&self.options.storage_root);
            tokio::task::spawn_blocking(move || {
                let directory = root.join(account);
                if cache_only {
                    if !directory
                        .symlink_metadata()
                        .is_ok_and(|meta| meta.file_type().is_dir())
                    {
                        return Err(SocialError::Filesystem);
                    }
                    crate::storage::clear_public_files(&directory)?;
                    remove_directory(&directory.join(crate::media_cache::DIRECTORY))
                } else {
                    remove_directory(&directory)
                }
            })
            .await
            .map_err(|_| SocialError::Runtime)?
        })
        .await
    }
}

impl State {
    async fn retire(&mut self) {
        if let Some(session) = self.active.take() {
            session.close().await;
        }
    }
}

impl Drop for SocialEngine {
    fn drop(&mut self) {
        if let Some(runtime) = self.runtime.get_mut().unwrap().take() {
            if let Some(session) = self.state.get_mut().active.take() {
                session.invalidate();
                // Runtime drop may occur from an async executor. Drain away from that executor.
                let lock = self.storage_lock.get_mut().unwrap().take();
                std::thread::spawn(move || {
                    runtime.block_on(session.close());
                    drop(lock);
                    runtime.shutdown_background();
                });
            } else {
                runtime.shutdown_background();
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn cancelling_shutdown_wait_does_not_keep_the_storage_root_locked() {
        let root = tempfile::tempdir().unwrap();
        let options = SocialOptions {
            storage_root: root.path().to_str().unwrap().to_owned(),
            cache_mib: 16,
            operation_timeout_ms: 2_500,
            allow_loopback_relay: false,
        };
        let engine = SocialEngine::new(options.clone()).unwrap();
        let active = engine.state.lock().await;
        {
            let mut shutdown = Box::pin(engine.clone().shutdown());
            assert!(futures::poll!(&mut shutdown).is_pending());
        }
        assert!(matches!(
            SocialEngine::new(options.clone()),
            Err(SocialError::Busy)
        ));
        drop(active);
        let mut finished = engine.shutdown_finished.subscribe();
        tokio::time::timeout(
            std::time::Duration::from_secs(3),
            finished.wait_for(|finished| *finished),
        )
        .await
        .unwrap()
        .unwrap();
        SocialEngine::new(options)
            .unwrap()
            .shutdown()
            .await
            .unwrap();
    }
}
