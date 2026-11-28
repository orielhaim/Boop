use std::sync::Arc;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::time::Duration;

use boop_social::{
    CoverageState, HostError, HostIdentityRequest, HostSigner, IdentityKind, Publication,
    PublicationState, RelayConfig, RelayPublicationState, RequestPriority, SessionPolicy,
    SignEventRequest, SocialCancellation, SocialEngine, SocialError, SocialOptions, SocialSession,
    SyncQuery,
};
use futures::{SinkExt, StreamExt};
use nostr::event::SignEvent;
use nostr::prelude::{
    ClientMessage, Event, Filter, Keys, Kind, MatchEventOptions, RelayMessage, Tag, Timestamp,
    UnsignedEvent,
};
use nostr_sdk::prelude::{Client, LocalRelay};
use tempfile::TempDir;
use tokio::net::TcpListener;
use tokio::sync::mpsc;
use tokio::task::{JoinHandle, JoinSet};
use tokio_tungstenite::{accept_async, tungstenite::Message};

const ENABLED: SessionPolicy = SessionPolicy {
    enabled: true,
    foreground: true,
    unlocked: true,
};

struct TestSigner(Keys);

#[async_trait::async_trait]
impl HostSigner for TestSigner {
    async fn authorize(&self, account: String, generation: u64) -> Result<(), HostError> {
        assert!(generation > 0);
        assert_eq!(account, self.0.public_key().to_hex());
        Ok(())
    }

    async fn public_key(&self) -> Result<String, HostError> {
        Ok(self.0.public_key().to_hex())
    }

    async fn sign_event(&self, request: SignEventRequest) -> Result<String, HostError> {
        self.authorize(request.account, request.generation).await?;
        let event = self
            .0
            .sign_event(UnsignedEvent::from_json(request.unsigned_json).unwrap())
            .unwrap();
        Ok(event.sig.to_hex())
    }

    async fn identity_owned(&self, _: String, _: u64, _: IdentityKind) -> Result<bool, HostError> {
        Ok(false)
    }

    async fn mutate_identity(&self, _: HostIdentityRequest) -> Result<(), HostError> {
        Err(HostError::Unauthorized)
    }
}

fn engine(root: &TempDir) -> Arc<SocialEngine> {
    engine_with_timeout(root, 2500)
}

fn engine_with_timeout(root: &TempDir, operation_timeout_ms: u32) -> Arc<SocialEngine> {
    SocialEngine::new(SocialOptions {
        storage_root: root.path().to_str().unwrap().into(),
        cache_mib: 16,
        operation_timeout_ms,
        allow_loopback_relay: true,
    })
    .unwrap()
}

async fn activate(engine: &Arc<SocialEngine>, signer: &Arc<TestSigner>) -> Arc<SocialSession> {
    let session = engine
        .clone()
        .activate(
            signer.0.public_key().to_hex(),
            signer.clone(),
            vec![0x3a; 32],
        )
        .await
        .unwrap();
    session.clone().set_policy(ENABLED).unwrap();
    session
}

fn note(keys: &Keys, time: u64, content: &str) -> Event {
    keys.sign_event(UnsignedEvent::new(
        keys.public_key(),
        Timestamp::from(time),
        Kind::TextNote,
        [],
        content,
    ))
    .unwrap()
}

#[derive(Clone)]
enum History {
    Eose,
    Disconnect,
    Live(Arc<Event>),
}

struct TestRelay {
    url: String,
    received: mpsc::Receiver<Event>,
    task: JoinHandle<()>,
}

impl TestRelay {
    async fn run(history: History, stored: Vec<Event>, lose_first_ack: bool) -> Self {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("ws://{}", listener.local_addr().unwrap());
        let (sender, received) = mpsc::channel(32);
        let stored = Arc::new(stored);
        let attempts = Arc::new(AtomicUsize::new(0));
        let task = tokio::spawn(async move {
            let mut connections = JoinSet::new();
            loop {
                let stream = tokio::select! {
                    result = listener.accept() => result.unwrap().0,
                    completed = connections.join_next(), if !connections.is_empty() => {
                        completed.unwrap().unwrap();
                        continue;
                    }
                };
                let stored = stored.clone();
                let attempts = attempts.clone();
                let sender = sender.clone();
                let history = history.clone();
                connections.spawn(async move {
                    let Ok(mut socket) = accept_async(stream).await else {
                        return;
                    };
                    while let Some(Ok(frame)) = socket.next().await {
                        let Message::Text(text) = frame else { continue };
                        let message = ClientMessage::from_json(text.as_str()).unwrap();
                        let reply = match message {
                            ClientMessage::Event(event) => {
                                sender.send((*event).clone()).await.unwrap();
                                if lose_first_ack && attempts.fetch_add(1, Ordering::Relaxed) == 0 {
                                    return;
                                }
                                RelayMessage::ok(event.id, true, "")
                            }
                            ClientMessage::Req {
                                subscription_id,
                                filters,
                            } => {
                                for filter in filters {
                                    for event in stored
                                        .iter()
                                        .filter(|event| {
                                            filter.match_event(event, MatchEventOptions::default())
                                        })
                                        .take(filter.limit.unwrap_or(usize::MAX))
                                    {
                                        let event = RelayMessage::event(
                                            (*subscription_id).clone(),
                                            event.clone(),
                                        );
                                        if socket
                                            .send(Message::text(event.as_json()))
                                            .await
                                            .is_err()
                                        {
                                            return;
                                        }
                                    }
                                }
                                match &history {
                                    History::Eose => RelayMessage::eose((*subscription_id).clone()),
                                    History::Disconnect => return,
                                    History::Live(event) => {
                                        let eose = RelayMessage::eose((*subscription_id).clone());
                                        if socket.send(Message::text(eose.as_json())).await.is_err()
                                        {
                                            return;
                                        }
                                        RelayMessage::event(
                                            (*subscription_id).clone(),
                                            (**event).clone(),
                                        )
                                    }
                                }
                            }
                            ClientMessage::NegOpen {
                                subscription_id, ..
                            } => {
                                // A relay without NIP-77 support should drive the historical REQ fallback.
                                let error = format!(
                                    r#"["NEG-ERR","{}","unsupported: test relay"]"#,
                                    subscription_id.as_str()
                                );
                                if socket.send(Message::text(error)).await.is_err() {
                                    return;
                                }
                                continue;
                            }
                            ClientMessage::Auth(_) => panic!("public traffic authenticated"),
                            _ => continue,
                        };
                        if socket.send(Message::text(reply.as_json())).await.is_err() {
                            return;
                        }
                    }
                });
            }
        });
        Self {
            url,
            received,
            task,
        }
    }

    async fn next_published(&mut self) -> Event {
        tokio::time::timeout(Duration::from_secs(15), self.received.recv())
            .await
            .unwrap()
            .unwrap()
    }
}

impl Drop for TestRelay {
    fn drop(&mut self) {
        self.task.abort();
    }
}

fn relay_config(url: &str) -> RelayConfig {
    RelayConfig {
        url: url.into(),
        read: true,
        write: true,
        discovery: false,
    }
}

fn query(author: &Keys, since: u64, until: u64) -> SyncQuery {
    SyncQuery {
        authors: vec![author.public_key().to_hex()],
        kinds: vec![1],
        since,
        until: Some(until),
        relay_hints: vec![],
        priority: RequestPriority::Interactive,
    }
}

#[tokio::test]
async fn committed_eose_and_duplicate_history_are_distinct_from_a_disconnect() {
    let root = tempfile::tempdir().unwrap();
    let engine = engine(&root);
    let session = activate(&engine, &Arc::new(TestSigner(Keys::generate()))).await;
    let author = Keys::generate();
    let now = Timestamp::now().as_secs();
    let repeated = note(&author, now - 20, "repeated event");
    let interrupted = note(&author, now - 10, "received before abrupt disconnect");
    let complete = TestRelay::run(
        History::Eose,
        vec![repeated.clone(), repeated.clone()],
        false,
    )
    .await;
    let incomplete = TestRelay::run(History::Disconnect, vec![interrupted.clone()], false).await;
    session
        .clone()
        .configure_relays(vec![
            relay_config(&complete.url),
            relay_config(&incomplete.url),
        ])
        .await
        .unwrap();

    let scope = query(&author, now - 30, now);
    let report = session
        .clone()
        .synchronize(scope.clone(), SocialCancellation::new())
        .await
        .unwrap();
    let good = report
        .iter()
        .find(|coverage| coverage.relay_url.trim_end_matches('/') == complete.url)
        .unwrap_or_else(|| panic!("complete relay missing from {report:?}"));
    assert_eq!(good.state, CoverageState::Complete);
    assert_eq!(good.complete_through, Some(now));
    assert_eq!(good.received, 1);
    assert!(!good.used_negentropy);
    let lost = report
        .iter()
        .find(|coverage| coverage.relay_url.trim_end_matches('/') == incomplete.url)
        .unwrap_or_else(|| panic!("disconnected relay missing from {report:?}"));
    assert_eq!(lost.state, CoverageState::Interrupted);
    assert_eq!(lost.complete_through, None);
    for event in [repeated, interrupted] {
        let cached = session
            .clone()
            .cached_event(event.id.to_hex())
            .await
            .unwrap()
            .unwrap();
        assert_eq!(Event::from_json(cached).unwrap(), event);
    }

    let next = session
        .clone()
        .synchronize(scope, SocialCancellation::new())
        .await
        .unwrap();
    let good = next
        .iter()
        .find(|coverage| coverage.relay_url.trim_end_matches('/') == complete.url)
        .unwrap();
    assert_eq!(good.previously_observed, 1);
    assert_eq!(good.received, 0);
    assert_eq!(good.complete_through, Some(now));
    engine.shutdown().await.unwrap();
}

#[tokio::test]
async fn saturated_timestamp_window_cannot_advance_coverage() {
    let root = tempfile::tempdir().unwrap();
    let engine = engine(&root);
    let session = activate(&engine, &Arc::new(TestSigner(Keys::generate()))).await;
    let author = Keys::generate();
    let second = Timestamp::now().as_secs() - 10;
    let event = note(&author, second, "repeated at relay page limit");
    let relay = TestRelay::run(History::Eose, vec![event; 128], false).await;
    session
        .clone()
        .configure_relays(vec![relay_config(&relay.url)])
        .await
        .unwrap();
    let report = session
        .clone()
        .synchronize(query(&author, second, second), SocialCancellation::new())
        .await
        .unwrap();
    assert!(!report.is_empty());
    assert!(
        report
            .iter()
            .all(|coverage| coverage.state == CoverageState::LimitTruncated
                && coverage.complete_through.is_none()),
        "{report:?}"
    );
    engine.shutdown().await.unwrap();
}

#[tokio::test]
async fn relay_eose_cannot_checkpoint_an_event_when_the_lmdb_map_is_full() {
    let root = tempfile::tempdir().unwrap();
    let engine = engine_with_timeout(&root, 750);
    let session = activate(&engine, &Arc::new(TestSigner(Keys::generate()))).await;
    let filler = Keys::generate();
    let now = Timestamp::now().as_secs();
    let body = "x".repeat(31_000);
    let mut filled = None;
    for sequence in 0..700 {
        let event = note(&filler, now - 10, &format!("{sequence}{body}"));
        match session
            .clone()
            .ingest_event(event.as_json(), SocialCancellation::new())
            .await
        {
            Ok(_) => {}
            Err(SocialError::CommitUnconfirmed | SocialError::PublicStorage) => {
                filled = Some(event);
                assert!(sequence >= 256, "map failed before reaching capacity");
                break;
            }
            Err(error) => panic!("unexpected cache fill failure: {error}"),
        }
    }
    let uncommitted = filled.expect("pressure did not reach the 16 MiB LMDB limit");
    let relay = TestRelay::run(History::Eose, vec![uncommitted.clone()], false).await;
    session
        .clone()
        .configure_relays(vec![relay_config(&relay.url)])
        .await
        .unwrap();
    let report = session
        .clone()
        .synchronize(query(&filler, now - 10, now), SocialCancellation::new())
        .await
        .unwrap();
    assert_eq!(report.len(), 1);
    assert_eq!(report[0].state, CoverageState::Uncommitted);
    assert_eq!(report[0].complete_through, None);
    assert!(
        session
            .cached_event(uncommitted.id.to_hex())
            .await
            .unwrap()
            .is_none()
    );
    engine.shutdown().await.unwrap();
}

#[tokio::test]
async fn subscription_commits_an_event_sent_after_eose_and_cancels() {
    let root = tempfile::tempdir().unwrap();
    let engine = engine(&root);
    let session = activate(&engine, &Arc::new(TestSigner(Keys::generate()))).await;
    let author = Keys::generate();
    let now = Timestamp::now().as_secs();
    let event = Arc::new(note(&author, now, "after EOSE"));
    let relay = TestRelay::run(History::Live(event.clone()), vec![], false).await;
    session
        .clone()
        .configure_relays(vec![relay_config(&relay.url)])
        .await
        .unwrap();
    let mut scope = query(&author, now - 10, now);
    scope.until = None;
    let cancellation = SocialCancellation::new();
    let subscription = tokio::spawn(session.clone().subscribe_live(scope, cancellation.clone()));
    let observed = tokio::time::timeout(Duration::from_secs(2), async {
        let mut interval = tokio::time::interval(Duration::from_millis(20));
        loop {
            interval.tick().await;
            if let Some(event) = session
                .clone()
                .cached_event(event.id.to_hex())
                .await
                .unwrap()
            {
                return Event::from_json(event).unwrap();
            }
        }
    })
    .await
    .unwrap();
    assert_eq!(observed, *event);
    cancellation.cancel();
    assert!(matches!(
        subscription.await.unwrap(),
        Err(SocialError::Cancelled)
    ));
    engine.shutdown().await.unwrap();
}

#[tokio::test]
async fn negentropy_download_does_not_republish_cache_only_events() {
    let root = tempfile::tempdir().unwrap();
    let engine = engine(&root);
    let session = activate(&engine, &Arc::new(TestSigner(Keys::generate()))).await;
    let relay = LocalRelay::builder().build();
    relay.run().await.unwrap();
    let url = relay.url().await.to_string();
    session
        .clone()
        .configure_relays(vec![relay_config(&url)])
        .await
        .unwrap();

    let author = Keys::generate();
    let now = Timestamp::now().as_secs();
    let cached = note(&author, now - 20, "cache only");
    let remote = note(&author, now - 10, "relay only");
    session
        .clone()
        .ingest_event(cached.as_json(), SocialCancellation::new())
        .await
        .unwrap();
    assert!(relay.add_event(remote.clone()).await.unwrap().is_success());
    let report = session
        .clone()
        .synchronize(query(&author, now - 30, now), SocialCancellation::new())
        .await
        .unwrap();
    assert_eq!(report.len(), 1);
    assert!(report[0].used_negentropy, "{report:?}");
    assert_eq!(report[0].state, CoverageState::Complete);
    assert_eq!(report[0].complete_through, Some(now));
    let received = session
        .cached_event(remote.id.to_hex())
        .await
        .unwrap()
        .unwrap();
    assert_eq!(Event::from_json(received).unwrap(), remote);

    let client = Client::new();
    client.add_relay(url.as_str()).await.unwrap();
    client
        .try_connect_relay(url.as_str(), Duration::from_secs(2))
        .await
        .unwrap();
    let observed = client
        .relay(url.as_str())
        .await
        .unwrap()
        .unwrap()
        .fetch_events(Filter::new().author(author.public_key()))
        .timeout(Duration::from_secs(2))
        .await
        .unwrap();
    assert_eq!(
        observed
            .into_iter()
            .map(|event| event.id)
            .collect::<Vec<_>>(),
        [remote.id]
    );
    client.shutdown().await;
    engine.shutdown().await.unwrap();
}

#[tokio::test]
async fn nip65_discovery_routes_authors_to_their_outbox_as_one_scope() {
    let root = tempfile::tempdir().unwrap();
    let engine = engine(&root);
    let session = activate(&engine, &Arc::new(TestSigner(Keys::generate()))).await;
    let authors = [Keys::generate(), Keys::generate()];
    let now = Timestamp::now().as_secs();
    let expected = authors
        .iter()
        .map(|author| note(author, now - 20, "from outbox"))
        .collect::<Vec<_>>();
    let outbox = TestRelay::run(History::Eose, expected.clone(), false).await;
    let inbox = TestRelay::run(History::Eose, vec![], false).await;
    let declarations = authors
        .iter()
        .map(|author| {
            author
                .sign_event(UnsignedEvent::new(
                    author.public_key(),
                    Timestamp::from(now - 30),
                    Kind::RelayList,
                    [
                        Tag::parse(["r", inbox.url.as_str(), "read"]).unwrap(),
                        Tag::parse(["r", outbox.url.as_str(), "write"]).unwrap(),
                    ],
                    "",
                ))
                .unwrap()
        })
        .collect();
    let discovery = TestRelay::run(History::Eose, declarations, false).await;
    session
        .clone()
        .configure_relays(vec![RelayConfig {
            url: discovery.url.clone(),
            read: true,
            write: false,
            discovery: true,
        }])
        .await
        .unwrap();
    let mut scope = query(&authors[0], now - 40, now);
    scope.authors.push(authors[1].public_key().to_hex());
    let reports = session
        .clone()
        .synchronize(scope, SocialCancellation::new())
        .await
        .unwrap();
    assert_eq!(reports.len(), 1);
    assert_eq!(reports[0].relay_url.trim_end_matches('/'), outbox.url);
    assert_eq!(reports[0].received, 2);
    for event in expected {
        assert!(
            session
                .clone()
                .cached_event(event.id.to_hex())
                .await
                .unwrap()
                .is_some()
        );
    }
    engine.shutdown().await.unwrap();
}

async fn await_publication(
    session: &Arc<SocialSession>,
    token: &str,
    reached: impl Fn(&Publication) -> bool,
) -> Publication {
    let mut interval = tokio::time::interval(Duration::from_millis(50));
    tokio::time::timeout(Duration::from_secs(15), async {
        loop {
            interval.tick().await;
            let status = session
                .clone()
                .publication_status(token.into())
                .await
                .unwrap()
                .unwrap();
            if reached(&status) {
                return status;
            }
        }
    })
    .await
    .expect("publication did not reach the expected relay state")
}

#[tokio::test]
async fn lost_ack_retries_the_original_signed_event_after_account_reopen() {
    let root = tempfile::tempdir().unwrap();
    let engine = engine(&root);
    let signer = Arc::new(TestSigner(Keys::generate()));
    let session = activate(&engine, &signer).await;
    let mut stable = TestRelay::run(History::Eose, vec![], false).await;
    let mut unreliable = TestRelay::run(History::Eose, vec![], true).await;
    session
        .clone()
        .configure_relays(vec![
            relay_config(&stable.url),
            relay_config(&unreliable.url),
        ])
        .await
        .unwrap();
    let enqueue = |active: Arc<SocialSession>| {
        active.enqueue_note(
            "note-1".into(),
            "durable note".into(),
            SocialCancellation::new(),
        )
    };
    enqueue(session.clone()).await.unwrap();
    let first = unreliable.next_published().await;
    assert_eq!(stable.next_published().await.as_json(), first.as_json());
    let uncertain = await_publication(&session, "note-1", |status| {
        status
            .relays
            .iter()
            .any(|relay| relay.state == RelayPublicationState::PossiblyPublished)
            && status
                .relays
                .iter()
                .any(|relay| relay.state == RelayPublicationState::Acknowledged)
    })
    .await;
    assert_eq!(uncertain.state, PublicationState::PartiallyReplicated);
    assert_eq!(
        uncertain.event_id.as_deref(),
        Some(first.id.to_hex().as_str())
    );
    session.clone().reset_cache().await.unwrap();
    engine.clone().retire(session.generation()).await.unwrap();
    assert!(matches!(enqueue(session).await, Err(SocialError::Retired)));

    let reopened = activate(&engine, &signer).await;
    assert_eq!(
        enqueue(reopened.clone()).await.unwrap().event_id,
        uncertain.event_id
    );
    let repeated = unreliable.next_published().await;
    assert_eq!(repeated.as_json(), first.as_json());
    let done = await_publication(&reopened, "note-1", |status| {
        status.state == PublicationState::Replicated
    })
    .await;
    assert_eq!(
        done.relays
            .iter()
            .find(|relay| relay.url.trim_end_matches('/') == stable.url)
            .unwrap()
            .attempts,
        1
    );
    assert_eq!(
        done.relays
            .iter()
            .find(|relay| relay.url.trim_end_matches('/') == unreliable.url)
            .unwrap()
            .attempts,
        2
    );
    engine.shutdown().await.unwrap();
}

#[tokio::test]
async fn addressable_history_is_preserved_and_withdrawal_requires_the_author() {
    let root = tempfile::tempdir().unwrap();
    let engine = engine(&root);
    let signer = Arc::new(TestSigner(Keys::generate()));
    let session = activate(&engine, &signer).await;
    let now = Timestamp::now();
    let article = |identifier: &str, content: &str| {
        signer
            .0
            .sign_event(UnsignedEvent::new(
                signer.0.public_key(),
                now,
                Kind::LongFormTextNote,
                [Tag::identifier(identifier)],
                content,
            ))
            .unwrap()
    };
    let left = article("first", "left");
    let right = article("first", "right");
    let other = article("other", "other");
    let (winner, loser) = if left.id < right.id {
        (left, right)
    } else {
        (right, left)
    };
    for event in [&loser, &other, &winner, &loser] {
        session
            .clone()
            .ingest_event(event.as_json(), SocialCancellation::new())
            .await
            .unwrap();
    }
    assert_eq!(
        session
            .clone()
            .replacement(
                signer.0.public_key().to_hex(),
                Kind::LongFormTextNote.as_u16(),
                "first".into()
            )
            .await
            .unwrap(),
        Some(winner.as_json())
    );
    assert_eq!(
        session
            .clone()
            .cached_event(loser.id.to_hex())
            .await
            .unwrap(),
        Some(loser.as_json())
    );

    let deletion = |keys: &Keys| {
        keys.sign_event(UnsignedEvent::new(
            keys.public_key(),
            now,
            Kind::EventDeletion,
            [Tag::event(winner.id)],
            "",
        ))
        .unwrap()
    };
    let outsider = Keys::generate();
    session
        .clone()
        .ingest_event(deletion(&outsider).as_json(), SocialCancellation::new())
        .await
        .unwrap();
    assert!(
        !session
            .clone()
            .event_info(winner.id.to_hex())
            .await
            .unwrap()
            .unwrap()
            .withdrawn
    );
    session
        .clone()
        .ingest_event(deletion(&signer.0).as_json(), SocialCancellation::new())
        .await
        .unwrap();
    assert!(
        session
            .clone()
            .event_info(winner.id.to_hex())
            .await
            .unwrap()
            .unwrap()
            .withdrawn
    );
    assert_eq!(
        session
            .clone()
            .cached_event(winner.id.to_hex())
            .await
            .unwrap(),
        Some(winner.as_json())
    );
    engine.shutdown().await.unwrap();
}
