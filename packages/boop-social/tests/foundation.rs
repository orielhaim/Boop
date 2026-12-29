mod common;

use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use boop_social::{
    HostError, HostSigner, IdentityBase, IdentityChange, IdentityKind, ProfileField,
    PublicationState, SessionPolicy, SignEventRequest, SigningPurpose, SocialCancellation,
    SocialEngine, SocialError, SocialSession,
};
use nostr::event::SignEvent;
use nostr::prelude::{
    Event, EventBuilder, FinalizeEvent, Keys, Kind, Tag, Timestamp, UnsignedEvent,
};
use nostr_sdk::prelude::{Client, LocalRelay};
use rstest::rstest;
use tempfile::TempDir;
use tokio::sync::{Notify, watch};

use common::{ENABLED, STORAGE_KEY, await_publication, enable, options, root, write_relay};

#[derive(Clone, Copy)]
enum Signing {
    Correct,
    OtherKey,
    Substituted,
    Pending,
    PauseBeforePublication,
}

struct TestSigner {
    keys: Keys,
    account: String,
    scope: AtomicBool,
    signing: Signing,
    entered: Notify,
    authorizations: AtomicUsize,
    authoritative_profile: Mutex<Option<Event>>,
    blocked: watch::Sender<boop_social::HostModerationSnapshot>,
    delivered: watch::Sender<Vec<String>>,
}

impl TestSigner {
    fn new(signing: Signing) -> Arc<Self> {
        let keys = Keys::generate();
        Arc::new(Self {
            account: keys.public_key().to_hex(),
            keys,
            scope: AtomicBool::new(true),
            signing,
            entered: Notify::new(),
            authorizations: AtomicUsize::new(0),
            authoritative_profile: Mutex::new(None),
            blocked: watch::channel(boop_social::HostModerationSnapshot {
                revision: 0,
                blocked: Vec::new(),
                mute_list: None,
            })
            .0,
            delivered: watch::channel(Vec::new()).0,
        })
    }
}

#[async_trait::async_trait]
impl HostSigner for TestSigner {
    async fn transform_cipher(
        &self,
        _request: boop_social::CipherRequest,
    ) -> Result<String, HostError> {
        Err(HostError::IdentityUnavailable)
    }

    async fn block_list(
        &self,
        _account: String,
        _generation: u64,
    ) -> Result<boop_social::HostModerationSnapshot, HostError> {
        Ok(self.blocked.borrow().clone())
    }

    async fn observe_block_list(
        &self,
        _account: String,
        _generation: u64,
        revision: u64,
    ) -> Result<boop_social::HostModerationSnapshot, HostError> {
        let mut changed = self.blocked.subscribe();
        let current = changed
            .wait_for(|state| state.revision != revision)
            .await
            .map_err(|_| HostError::Cancelled)?;
        Ok(current.clone())
    }

    async fn deliver_notification(
        &self,
        request: boop_social::HostNotification,
    ) -> Result<(), HostError> {
        self.delivered.send_modify(|ids| ids.push(request.id));
        Ok(())
    }

    async fn identity_state(
        &self,
        _: String,
        _: u64,
        kind: IdentityKind,
    ) -> Result<boop_social::HostIdentityState, HostError> {
        if kind != IdentityKind::Profile {
            return Err(HostError::IdentityUnavailable);
        }
        let event = self.authoritative_profile.lock().unwrap().as_ref().cloned();
        Ok(boop_social::HostIdentityState::Document {
            event_json: event.as_ref().map(Event::as_json),
        })
    }

    async fn mutate_identity(
        &self,
        request: boop_social::HostIdentityRequest,
    ) -> Result<(), HostError> {
        if !matches!(request.change, IdentityChange::SetProfileField { .. }) {
            return Err(HostError::Unauthorized);
        }
        let expected = match request.base {
            IdentityBase::Current { event_id } => Some(event_id),
            IdentityBase::Initialize => None,
        };
        assert_eq!(request.version, 2);
        let event = UnsignedEvent::new(
            self.keys.public_key(),
            Timestamp::now(),
            Kind::Metadata,
            request
                .tags
                .into_iter()
                .map(|tag| Tag::parse(tag).unwrap())
                .collect::<Vec<_>>(),
            request.content,
        );
        let event = self.keys.sign_event(event).unwrap();
        let mut profile = self.authoritative_profile.lock().unwrap();
        assert_eq!(profile.as_ref().map(|event| event.id.to_hex()), expected);
        profile.replace(event);
        Err(HostError::SigningFailed)
    }

    async fn authorize(&self, account: String, generation: u64) -> Result<(), HostError> {
        assert!(generation > 0);
        if account != self.account {
            return Err(HostError::IdentityMismatch);
        }
        if !self.scope.load(Ordering::Acquire) {
            return Err(HostError::Unauthorized);
        }
        let count = self.authorizations.fetch_add(1, Ordering::AcqRel);
        if matches!(self.signing, Signing::PauseBeforePublication) && count == 3 {
            self.entered.notify_one();
            return std::future::pending().await;
        }
        Ok(())
    }

    async fn public_key(&self) -> Result<String, HostError> {
        Ok(self.account.clone())
    }

    async fn sign_event(&self, request: SignEventRequest) -> Result<String, HostError> {
        assert_eq!(request.version, 1);
        assert_eq!(request.purpose, SigningPurpose::PublicEvent);
        self.authorize(request.account, request.generation).await?;
        let mut unsigned = UnsignedEvent::from_json(request.unsigned_json).unwrap();
        assert_eq!(unsigned.id, Some(unsigned.compute_id()));
        assert_eq!(unsigned.pubkey, self.keys.public_key());
        assert_eq!(unsigned.kind, Kind::TextNote);
        assert!(unsigned.tags.is_empty());

        let event = match self.signing {
            Signing::Correct | Signing::PauseBeforePublication => {
                self.keys.sign_event(unsigned).unwrap()
            }
            Signing::OtherKey => {
                let other = Keys::generate();
                unsigned.pubkey = other.public_key();
                unsigned.id = None;
                other.sign_event(unsigned).unwrap()
            }
            Signing::Substituted => {
                unsigned.content.push_str(" replaced");
                unsigned.id = None;
                self.keys.sign_event(unsigned).unwrap()
            }
            Signing::Pending => {
                self.entered.notify_one();
                return std::future::pending().await;
            }
        };
        Ok(event.sig.to_hex())
    }
}

async fn queue(
    session: &Arc<SocialSession>,
    token: &str,
) -> Result<boop_social::Publication, SocialError> {
    session
        .clone()
        .publish_post(
            token.into(),
            common::text_post(token),
            SocialCancellation::new(),
        )
        .await
}

async fn writing(session: &Arc<SocialSession>) {
    session
        .clone()
        .configure_relays(vec![write_relay("ws://127.0.0.1:9")])
        .await
        .unwrap();
}

#[rstest]
#[tokio::test]
async fn uncertain_identity_receipt_reconciles_from_authoritative_host_without_dispatch(
    root: TempDir,
) {
    let engine = SocialEngine::new(options(&root, 5_000, true)).unwrap();
    let host = TestSigner::new(Signing::Correct);
    let session = enable(&engine, &host).await;
    let relay = LocalRelay::builder().build();
    relay.run().await.unwrap();
    let base_event = EventBuilder::new(Kind::Metadata, "{}")
        .custom_created_at(Timestamp::from_secs(
            Timestamp::now().as_secs().saturating_sub(10),
        ))
        .finalize(&host.keys)
        .unwrap();
    *host.authoritative_profile.lock().unwrap() = Some(base_event.clone());
    assert!(
        relay
            .add_event(base_event.clone())
            .await
            .unwrap()
            .is_success()
    );
    session
        .clone()
        .configure_relays(vec![write_relay(relay.url().await.to_string())])
        .await
        .unwrap();
    let change = IdentityChange::SetProfileField {
        field: ProfileField::Name,
        value: Some("Profile from authoritative host".to_owned()),
    };
    let mutate = |session: Arc<SocialSession>| {
        session.mutate_identity(
            "profile-write".to_owned(),
            IdentityBase::Current {
                event_id: base_event.id.to_hex(),
            },
            change.clone(),
            SocialCancellation::new(),
        )
    };
    assert!(matches!(
        mutate(session.clone()).await,
        Err(SocialError::IdentityMutationUncertain)
    ));
    engine.clone().retire(session.generation()).await.unwrap();
    let reopened = enable(&engine, &host).await;
    assert!(matches!(
        mutate(reopened).await.unwrap(),
        boop_social::IdentityMutationOutcome::Applied
    ));
    engine.shutdown().await.unwrap();
    relay.shutdown();
}

#[rstest]
#[tokio::test]
async fn local_relay_round_trip_retains_private_state_across_reset_and_reopens(root: TempDir) {
    let signer = TestSigner::new(Signing::Correct);
    let engine = SocialEngine::new(options(&root, 10_000, true)).unwrap();
    let session = enable(&engine, &signer).await;
    let relay = LocalRelay::builder().build();
    relay.run().await.unwrap();
    let relay_url = relay.url().await;

    session
        .clone()
        .configure_relays(vec![write_relay(relay_url.to_string())])
        .await
        .unwrap();
    session
        .clone()
        .publish_post(
            "round-trip".into(),
            common::text_post("local relay round trip"),
            SocialCancellation::new(),
        )
        .await
        .unwrap();
    let job = await_publication(&session, "round-trip", Duration::from_secs(5), |job| {
        !job.local_cache_pending
            && matches!(
                job.state,
                PublicationState::Replicated | PublicationState::Acknowledged
            )
    })
    .await;
    let returned = session
        .clone()
        .retained_signed_event_json(job.event_id.unwrap())
        .await
        .unwrap()
        .unwrap();
    let event = Event::from_json(&returned).unwrap();
    event.verify().unwrap();
    assert_eq!(event.pubkey, signer.keys.public_key());
    assert_eq!(event.content, "local relay round trip");

    let id = event.id.to_hex();
    assert_eq!(
        session.clone().cached_event_json(id.clone()).await.unwrap(),
        Some(returned.clone())
    );
    assert_eq!(
        session.clone().recent_cached_notes_json(10).await.unwrap(),
        vec![returned]
    );
    let private = session
        .clone()
        .retained_signed_event_json(id.clone())
        .await
        .unwrap()
        .unwrap();
    assert_eq!(Event::from_json(private).unwrap(), event);
    let file = root.path().join(&signer.account).join("private.sqlite3");
    let bytes = std::fs::read(&file).unwrap();
    assert!(!bytes.starts_with(b"SQLite format 3\0"));
    assert!(
        !bytes
            .windows(event.content.len())
            .any(|bytes| bytes == event.content.as_bytes())
    );

    session.clone().reset_cache().await.unwrap();
    assert_eq!(
        session.clone().cached_event_json(id.clone()).await.unwrap(),
        None
    );
    assert!(
        session
            .clone()
            .retained_signed_event_json(id.clone())
            .await
            .unwrap()
            .is_some()
    );
    engine.clone().retire(session.generation()).await.unwrap();

    assert!(matches!(
        engine
            .clone()
            .activate(signer.account.clone(), signer.clone(), vec![0x6b; 32])
            .await,
        Err(SocialError::PrivateStorage)
    ));
    let reopened = enable(&engine, &signer).await;
    assert!(
        reopened
            .clone()
            .retained_signed_event_json(id)
            .await
            .unwrap()
            .is_some()
    );
    engine
        .clone()
        .remove_account(signer.account.clone())
        .await
        .unwrap();
    assert!(!file.exists());
    assert!(matches!(
        queue(&reopened, "retired").await,
        Err(SocialError::Retired)
    ));
    engine.shutdown().await.unwrap();
    relay.shutdown();
}

#[rstest]
#[case::other_key(Signing::OtherKey)]
#[case::substituted_content(Signing::Substituted)]
#[tokio::test]
async fn refuses_invalid_signatures(root: TempDir, #[case] signing: Signing) {
    let engine = SocialEngine::new(options(&root, 5000, true)).unwrap();
    let session = enable(&engine, &TestSigner::new(signing)).await;
    writing(&session).await;
    queue(&session, "invalid-signature").await.unwrap();
    let rejected = await_publication(
        &session,
        "invalid-signature",
        Duration::from_secs(5),
        |job| job.state == PublicationState::Rejected,
    )
    .await;
    assert!(rejected.event_id.is_none());
    engine.shutdown().await.unwrap();
}

#[rstest]
#[tokio::test]
async fn refuses_mismatched_identity(root: TempDir) {
    let engine = SocialEngine::new(options(&root, 5000, true)).unwrap();
    let account = TestSigner::new(Signing::Correct);
    let other = TestSigner::new(Signing::Correct);
    let session = engine
        .clone()
        .activate(account.account.clone(), other, STORAGE_KEY.to_vec())
        .await
        .unwrap();
    assert!(matches!(
        queue(&session, "denied").await,
        Err(SocialError::Unauthorized)
    ));
    session.clone().set_policy(ENABLED).unwrap();
    writing(&session).await;
    queue(&session, "denied").await.unwrap();
    let rejected = await_publication(&session, "denied", Duration::from_secs(5), |job| {
        job.state == PublicationState::Rejected
    })
    .await;
    assert!(rejected.event_id.is_none());
    engine.shutdown().await.unwrap();
}

#[rstest]
#[tokio::test]
async fn cancellation_lock_and_switch_revoke_in_flight_signing(root: TempDir) {
    async fn wait_for_signer(signer: &TestSigner) {
        tokio::time::timeout(Duration::from_secs(4), signer.entered.notified())
            .await
            .unwrap();
    }

    let engine = SocialEngine::new(options(&root, 10_000, true)).unwrap();
    let old_signer = TestSigner::new(Signing::Pending);
    let old = enable(&engine, &old_signer).await;
    writing(&old).await;
    queue(&old, "cancel").await.unwrap();
    wait_for_signer(&old_signer).await;
    assert_eq!(
        old.clone()
            .cancel_publication("cancel".into())
            .await
            .unwrap()
            .state,
        PublicationState::Cancelled
    );

    queue(&old, "lock").await.unwrap();
    wait_for_signer(&old_signer).await;
    old.clone()
        .set_policy(SessionPolicy {
            unlocked: false,
            ..ENABLED
        })
        .unwrap();
    assert!(matches!(
        queue(&old, "locked").await,
        Err(SocialError::Unauthorized)
    ));
    old.clone().set_policy(ENABLED).unwrap();

    queue(&old, "switch").await.unwrap();
    wait_for_signer(&old_signer).await;
    let new_signer = TestSigner::new(Signing::Correct);
    let active = enable(&engine, &new_signer).await;
    writing(&active).await;
    assert!(matches!(
        old.clone().set_policy(ENABLED),
        Err(SocialError::Retired)
    ));
    assert!(matches!(
        queue(&old, "old").await,
        Err(SocialError::Retired)
    ));
    engine.clone().retire(old.generation()).await.unwrap();

    queue(&active, "current").await.unwrap();
    let signed = await_publication(&active, "current", Duration::from_secs(5), |job| {
        job.event_id.is_some()
    })
    .await;
    let json = active
        .clone()
        .retained_signed_event_json(signed.event_id.unwrap())
        .await
        .unwrap()
        .unwrap();
    assert_eq!(
        Event::from_json(json).unwrap().pubkey,
        new_signer.keys.public_key()
    );

    active.invalidate();
    assert!(matches!(
        queue(&active, "retired").await,
        Err(SocialError::Retired)
    ));
    engine.shutdown().await.unwrap();
}

#[rstest]
#[tokio::test]
async fn host_deadline_and_mdk_style_authorization_revocation(root: TempDir) {
    let engine = SocialEngine::new(options(&root, 300, true)).unwrap();
    let blocked = TestSigner::new(Signing::Pending);
    let session = enable(&engine, &blocked).await;
    writing(&session).await;
    queue(&session, "deadline").await.unwrap();
    tokio::time::timeout(Duration::from_secs(2), blocked.entered.notified())
        .await
        .unwrap();
    let retry = await_publication(&session, "deadline", Duration::from_secs(3), |job| {
        job.state == PublicationState::RetryPending
    })
    .await;
    assert!(retry.event_id.is_none());
    let signer = TestSigner::new(Signing::Correct);
    let session = enable(&engine, &signer).await;
    signer.scope.store(false, Ordering::Release);
    writing(&session).await;
    queue(&session, "denied").await.unwrap();
    let retry = await_publication(&session, "denied", Duration::from_secs(3), |job| {
        job.state == PublicationState::RetryPending
    })
    .await;
    assert!(retry.event_id.is_none());
    engine.shutdown().await.unwrap();
}

#[rstest]
#[tokio::test]
async fn rejects_private_events_and_requires_opt_in_for_loopback(root: TempDir) {
    let engine = SocialEngine::new(options(&root, 5000, false)).unwrap();
    let signer = TestSigner::new(Signing::Correct);
    let session = enable(&engine, &signer).await;
    for (kind, content) in [(Kind::GiftWrap, "private"), (Kind::Bookmarks, "[]")] {
        let event = EventBuilder::new(kind, content)
            .finalize(&signer.keys)
            .unwrap();
        assert!(matches!(
            session
                .clone()
                .ingest_event(event.as_json(), SocialCancellation::new())
                .await,
            Err(SocialError::InvalidEvent)
        ));
        assert!(
            session
                .clone()
                .cached_event_json(event.id.to_hex())
                .await
                .unwrap()
                .is_none()
        );
    }
    assert!(matches!(
        session
            .clone()
            .configure_relays(vec![write_relay("ws://127.0.0.1:80")])
            .await,
        Err(SocialError::UnsafeRelay)
    ));
    assert!(
        session
            .recent_cached_notes_json(5)
            .await
            .unwrap()
            .is_empty()
    );
    engine.shutdown().await.unwrap();
}

#[rstest]
#[tokio::test]
async fn corrupt_cache_can_be_reset_and_root_lock_releases_after_shutdown(root: TempDir) {
    let signer = TestSigner::new(Signing::Correct);
    let engine = SocialEngine::new(options(&root, 5000, false)).unwrap();
    let duplicate = SocialEngine::new(options(&root, 5000, false));
    assert!(matches!(duplicate, Err(SocialError::Busy)));

    let session = enable(&engine, &signer).await;
    engine.clone().retire(session.generation()).await.unwrap();
    let account_dir = root.path().join(&signer.account);
    std::fs::write(account_dir.join("public/data.mdb"), [0x5a; 4096]).unwrap();
    assert!(matches!(
        engine
            .clone()
            .activate(signer.account.clone(), signer.clone(), STORAGE_KEY.to_vec())
            .await,
        Err(SocialError::PublicStorage)
    ));
    engine
        .clone()
        .reset_closed_account_cache(signer.account.clone())
        .await
        .unwrap();
    assert!(account_dir.join("private.sqlite3").exists());
    let session = enable(&engine, &signer).await;
    assert!(
        session
            .recent_cached_notes_json(20)
            .await
            .unwrap()
            .is_empty()
    );

    engine.clone().shutdown().await.unwrap();
    engine.clone().shutdown().await.unwrap();
    let replacement = SocialEngine::new(options(&root, 5000, false)).unwrap();
    drop(engine);
    let restored = enable(&replacement, &signer).await;
    assert!(
        restored
            .recent_cached_notes_json(20)
            .await
            .unwrap()
            .is_empty()
    );
    replacement.shutdown().await.unwrap();
}

#[rstest]
#[tokio::test]
async fn invalidating_the_session_before_publication_sends_no_event(root: TempDir) {
    let engine = SocialEngine::new(options(&root, 5000, true)).unwrap();
    let signer = TestSigner::new(Signing::PauseBeforePublication);
    let session = enable(&engine, &signer).await;
    let relay = LocalRelay::builder().build();
    relay.run().await.unwrap();
    let url = relay.url().await.to_string();

    session
        .clone()
        .configure_relays(vec![write_relay(url.clone())])
        .await
        .unwrap();
    session
        .clone()
        .publish_post(
            "revoked".into(),
            common::text_post("revoked before publication"),
            SocialCancellation::new(),
        )
        .await
        .unwrap();
    tokio::time::timeout(Duration::from_secs(3), signer.entered.notified())
        .await
        .unwrap();
    session.invalidate();
    engine.clone().retire(session.generation()).await.unwrap();
    assert!(matches!(
        session.clone().publication_status("revoked".into()).await,
        Err(SocialError::Retired)
    ));

    let reader = Client::new();
    reader.add_relay(url.as_str()).await.unwrap();
    reader
        .try_connect_relay(url.as_str(), Duration::from_secs(2))
        .await
        .unwrap();
    let reader_relay = reader.relay(url.as_str()).await.unwrap().unwrap();
    let events = reader_relay
        .fetch_events(nostr::prelude::Filter::new().author(signer.keys.public_key()))
        .timeout(Duration::from_secs(2))
        .await
        .unwrap();
    assert!(events.is_empty());
    reader.shutdown().await;
    engine.shutdown().await.unwrap();
    relay.shutdown();
}

#[rstest]
#[tokio::test]
async fn committed_notifications_use_host_blocks_and_persist_read_state(root: TempDir) {
    let signer = TestSigner::new(Signing::Correct);
    let engine = SocialEngine::new(options(&root, 5_000, false)).unwrap();
    let blocked = Keys::generate();
    let other = Keys::generate();
    signer.blocked.send_modify(|state| {
        state.revision += 1;
        state.blocked = vec![blocked.public_key().to_hex()];
    });
    let session = enable(&engine, &signer).await;
    let alerts = |enabled| match enabled {
        Some(enabled) => {
            serde_json::json!({"kind":"set_notification_device_alerts","enabled":enabled})
        }
        None => serde_json::json!({"kind":"notification_device_alerts"}),
    };
    assert_eq!(
        session
            .clone()
            .action_json(alerts(None).to_string(), SocialCancellation::new())
            .await
            .unwrap(),
        "false"
    );
    let mention = |keys: &Keys, content| {
        keys.sign_event(UnsignedEvent::new(
            keys.public_key(),
            Timestamp::now(),
            Kind::TextNote,
            [Tag::public_key(signer.keys.public_key())],
            content,
        ))
        .unwrap()
    };
    let withheld = mention(&blocked, "suppressed");
    let before_opt_in = mention(&other, "hello while alerts were off");
    session
        .clone()
        .ingest_event(before_opt_in.as_json(), SocialCancellation::new())
        .await
        .unwrap();
    let page = session.clone().notifications(10, None).await.unwrap();
    assert_eq!(page.notifications.len(), 1);
    assert!(signer.delivered.borrow().is_empty());
    assert_eq!(
        session
            .clone()
            .action_json(alerts(Some(true)).to_string(), SocialCancellation::new())
            .await
            .unwrap(),
        "true"
    );
    let visible = mention(&other, "hello");
    let mut observed = signer.delivered.subscribe();
    for event in [&withheld, &visible, &visible] {
        session
            .clone()
            .ingest_event(event.as_json(), SocialCancellation::new())
            .await
            .unwrap();
    }
    let id = visible.id.to_hex();
    tokio::time::timeout(
        Duration::from_secs(5),
        observed.wait_for(|ids| !ids.is_empty()),
    )
    .await
    .unwrap()
    .unwrap();
    assert_eq!(observed.borrow().len(), 1);
    let page = session.clone().notifications(10, None).await.unwrap();
    assert_eq!(page.notifications.len(), 2);
    let item = page
        .notifications
        .iter()
        .find(|item| item.id == id)
        .unwrap();
    assert_eq!(item.kind, boop_social::NotificationKind::Mention);
    assert!(!item.read);
    session
        .clone()
        .mark_notifications_read(vec![id.clone()])
        .await
        .unwrap();
    engine.clone().retire(session.generation()).await.unwrap();
    let reopened = enable(&engine, &signer).await;
    let page = reopened.clone().notifications(10, None).await.unwrap();
    assert_eq!(page.notifications.len(), 2);
    assert!(
        page.notifications
            .iter()
            .find(|item| item.id == id)
            .unwrap()
            .read
    );
    assert_eq!(
        reopened
            .clone()
            .action_json(alerts(None).to_string(), SocialCancellation::new())
            .await
            .unwrap(),
        "true"
    );
    assert_eq!(observed.borrow().len(), 1);
    let window = reopened
        .clone()
        .open_feed(
            boop_social::FeedSource::Profile {
                public_key: other.public_key().to_hex(),
            },
            5,
            SocialCancellation::new(),
        )
        .await
        .unwrap();
    let first = window.snapshot().unwrap();
    assert!(first.posts.iter().any(|post| post.id == id));
    signer.blocked.send_modify(|state| {
        state.revision += 1;
        state.mute_list = Some(boop_social::HostMuteList {
            event_id: Some(id.clone()),
            created_at: Some(1),
            public_tags: vec![],
            private_tags: vec![vec!["word".into(), "HELLO".into()]],
        });
    });
    tokio::time::timeout(Duration::from_secs(5), async {
        let mut snapshot = first;
        while !snapshot.posts.is_empty() {
            window
                .observe(snapshot.revision, SocialCancellation::new())
                .await
                .unwrap();
            snapshot = window.snapshot().unwrap();
        }
    })
    .await
    .unwrap();
    assert!(
        reopened
            .notifications(10, None)
            .await
            .unwrap()
            .notifications
            .is_empty()
    );
    engine.shutdown().await.unwrap();
}
