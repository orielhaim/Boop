mod common;

use std::sync::Arc;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::time::Duration;

use boop_social::{
    CoverageState, FeedSource, HostError, HostIdentityRequest, HostSigner, IdentityKind,
    PublicationState, RelayConfig, RelayPublicationState, RequestPriority, SignEventRequest,
    SocialCancellation, SocialEngine, SocialError, SocialSession, SocialWindow, SyncQuery,
    WindowSync, WindowUpdate,
};
use futures::{SinkExt, StreamExt};
use nostr::event::SignEvent;
use nostr::prelude::{
    ClientMessage, Event, Filter, Keys, Kind, MatchEventOptions, RelayMessage, Tag, Timestamp,
    UnsignedEvent,
};
use nostr_sdk::prelude::{Client, LocalRelay};
use rstest::{fixture, rstest};
use tempfile::TempDir;
use tokio::net::TcpListener;
use tokio::sync::mpsc;
use tokio::task::{JoinHandle, JoinSet};
use tokio_tungstenite::{accept_async, tungstenite::Message};

use common::{await_publication, enable, options, root, write_relay};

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

struct TestAccount {
    engine: Arc<SocialEngine>,
    session: Arc<SocialSession>,
    signer: Arc<TestSigner>,
    _root: TempDir,
}

#[fixture]
async fn account(#[default(2500)] timeout_ms: u32, root: TempDir) -> TestAccount {
    let signer = Arc::new(TestSigner(Keys::generate()));
    let engine = SocialEngine::new(options(&root, timeout_ms, true)).unwrap();
    let session = enable(&engine, &signer).await;
    TestAccount {
        engine,
        session,
        signer,
        _root: root,
    }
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

async fn wait_window(
    window: &SocialWindow,
    predicate: impl Fn(&boop_social::WindowSnapshot) -> bool,
) -> boop_social::WindowSnapshot {
    tokio::time::timeout(Duration::from_secs(12), async {
        loop {
            let snapshot = window.snapshot().unwrap();
            if predicate(&snapshot) {
                return snapshot;
            }
            window
                .observe(snapshot.revision, SocialCancellation::new())
                .await
                .unwrap();
        }
    })
    .await
    .expect("expected window state")
}

#[rstest]
#[tokio::test]
async fn following_window_requeries_the_verified_follow_scope(#[future(awt)] account: TestAccount) {
    let TestAccount {
        engine,
        session,
        signer,
        ..
    } = account;
    let alice = Keys::generate();
    let bob = Keys::generate();
    let second = Timestamp::now().as_secs() - 10;
    let alice_note = note(&alice, second, "Alice");
    let bob_note = note(&bob, second, "Bob");
    let follow = |author, time| {
        signer
            .0
            .sign_event(UnsignedEvent::new(
                signer.0.public_key(),
                Timestamp::from(time),
                Kind::ContactList,
                [Tag::public_key(author)],
                "",
            ))
            .unwrap()
    };
    for event in [&alice_note, &bob_note, &follow(alice.public_key(), second)] {
        session
            .clone()
            .ingest_event(event.as_json(), SocialCancellation::new())
            .await
            .unwrap();
    }
    let window = session
        .clone()
        .open_feed(FeedSource::Following, 10, SocialCancellation::new())
        .await
        .unwrap();
    let before = window.snapshot().unwrap();
    assert_eq!(
        before.posts.iter().map(|post| &post.id).collect::<Vec<_>>(),
        [&alice_note.id.to_hex()]
    );
    assert_eq!(before.posts[0].relationship.follows, Some(true));
    session
        .clone()
        .ingest_event(
            follow(bob.public_key(), second + 1).as_json(),
            SocialCancellation::new(),
        )
        .await
        .unwrap();
    let after = wait_window(&window, |snapshot| {
        snapshot
            .posts
            .first()
            .is_some_and(|post| post.id == bob_note.id.to_hex())
    })
    .await;
    assert_eq!(after.posts.len(), 1);
    window.close_window();
    engine.shutdown().await.unwrap();
}

#[rstest]
#[tokio::test]
async fn cached_window_pages_colliding_ids_and_replays_after_cancel_or_gap(
    #[future(awt)] account: TestAccount,
) {
    let TestAccount {
        engine, session, ..
    } = account;
    let author = Keys::generate();
    let second = Timestamp::now().as_secs() - 5;
    let mut ids = Vec::new();
    for index in 0..37 {
        let event = note(&author, second, &format!("same second {index}"));
        ids.push(event.id.to_hex());
        session
            .clone()
            .ingest_event(event.as_json(), SocialCancellation::new())
            .await
            .unwrap();
    }
    ids.sort_unstable_by(|left, right| right.cmp(left));
    let window = session
        .clone()
        .open_feed(
            FeedSource::Profile {
                public_key: author.public_key().to_hex(),
            },
            5,
            SocialCancellation::new(),
        )
        .await
        .unwrap();
    let initial = window.snapshot().unwrap();
    assert_eq!(
        initial
            .posts
            .iter()
            .map(|post| &post.id)
            .collect::<Vec<_>>(),
        ids[..5].iter().collect::<Vec<_>>()
    );
    window
        .clone()
        .set_anchor(initial.revision, ids[2].clone())
        .await
        .unwrap();
    let pinned = wait_window(&window, |snapshot| {
        snapshot.info.sync == WindowSync::Offline
    })
    .await;
    let cancel = SocialCancellation::new();
    {
        let receive = window.observe(pinned.revision, cancel.clone());
        tokio::pin!(receive);
        tokio::select! {
            biased;
            result = &mut receive => panic!("receive unexpectedly completed: {result:?}"),
            () = tokio::task::yield_now() => cancel.cancel(),
        }
        assert!(matches!(receive.await, Err(SocialError::Cancelled)));
    }
    let new = note(&author, second + 1, "live update");
    session
        .clone()
        .ingest_event(new.as_json(), SocialCancellation::new())
        .await
        .unwrap();
    let updated = window
        .observe(pinned.revision, SocialCancellation::new())
        .await
        .unwrap();
    assert!(matches!(updated, WindowUpdate::Delta { delta } if
        delta.upserted.is_empty() && delta.info.as_ref().is_some_and(|info| info.newer_available && info.anchor.as_deref() == Some(&ids[2]))));
    for _ in 0..7 {
        window
            .clone()
            .load_older(window.snapshot().unwrap().revision)
            .await
            .unwrap();
    }
    let last = window.snapshot().unwrap();
    assert_eq!(
        last.posts.iter().map(|post| &post.id).collect::<Vec<_>>(),
        ids.iter().collect::<Vec<_>>()
    );
    assert!(!last.info.older_cached);
    assert!(
        matches!(window.observe(pinned.revision, SocialCancellation::new()).await.unwrap(),
        WindowUpdate::Snapshot { snapshot } if snapshot.revision == last.revision)
    );
    window.clone().jump_to_latest(last.revision).await.unwrap();
    assert_eq!(window.snapshot().unwrap().posts[0].id, new.id.to_hex());
    session.invalidate();
    assert!(matches!(window.snapshot(), Err(SocialError::Closed)));
    engine.shutdown().await.unwrap();
}

#[rstest]
#[tokio::test]
async fn observable_feed_loads_history_live_and_related_data_from_one_relay(
    #[future(awt)] account: TestAccount,
) {
    let TestAccount {
        engine, session, ..
    } = account;
    let author = Keys::generate();
    let now = Timestamp::now().as_secs();
    let old = note(&author, now - 3 * 24 * 60 * 60, "old relay note");
    let live = note(&author, now - 2 * 24 * 60 * 60, "late relay note");
    session
        .clone()
        .ingest_event(live.as_json(), SocialCancellation::new())
        .await
        .unwrap();
    let relay = TestRelay::run(
        History::Live(Arc::new(live.clone())),
        vec![old.clone()],
        false,
    )
    .await;
    session
        .clone()
        .configure_relays(vec![RelayConfig {
            url: relay.url.clone(),
            read: true,
            write: false,
            discovery: false,
        }])
        .await
        .unwrap();
    let window = session
        .clone()
        .open_feed(
            FeedSource::Relay {
                url: relay.url.clone(),
            },
            10,
            SocialCancellation::new(),
        )
        .await
        .unwrap();
    let latest = wait_window(&window, |snapshot| {
        snapshot.info.sync == WindowSync::Current
            && snapshot
                .posts
                .iter()
                .any(|post| post.id == live.id.to_hex())
    })
    .await;
    assert_eq!(latest.posts.len(), 1);
    window.clone().load_older(latest.revision).await.unwrap();
    let past = wait_window(&window, |snapshot| {
        snapshot.posts.iter().any(|post| post.id == old.id.to_hex())
    })
    .await;
    assert_eq!(
        past.posts
            .iter()
            .map(|post| post.id.as_str())
            .collect::<Vec<_>>(),
        [live.id.to_hex(), old.id.to_hex()]
    );
    let profile = author
        .sign_event(UnsignedEvent::new(
            author.public_key(),
            Timestamp::from(now),
            Kind::Metadata,
            [],
            r#"{"name":"updated local profile"}"#,
        ))
        .unwrap();
    session
        .clone()
        .ingest_event(profile.as_json(), SocialCancellation::new())
        .await
        .unwrap();
    let related = wait_window(&window, |snapshot| {
        snapshot
            .posts
            .iter()
            .all(|post| post.author.name.as_deref() == Some("updated local profile"))
    })
    .await;
    assert_eq!(related.posts.len(), 2);
    window.close_window();
    engine.shutdown().await.unwrap();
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

#[rstest]
#[tokio::test]
async fn committed_eose_and_duplicate_history_are_distinct_from_a_disconnect(
    #[future(awt)] account: TestAccount,
) {
    let TestAccount {
        engine, session, ..
    } = account;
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
            write_relay(&complete.url),
            write_relay(&incomplete.url),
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

#[rstest]
#[case::below_limit(127, CoverageState::Complete)]
#[case::at_limit(128, CoverageState::LimitTruncated)]
#[tokio::test]
async fn timestamp_coverage_requires_a_complete_relay_response(
    #[future(awt)] account: TestAccount,
    #[case] count: usize,
    #[case] expected: CoverageState,
) {
    let TestAccount {
        engine, session, ..
    } = account;
    let author = Keys::generate();
    let second = Timestamp::now().as_secs() - 10;
    let event = note(&author, second, "repeated at relay page limit");
    let relay = TestRelay::run(History::Eose, vec![event; count], false).await;
    session
        .clone()
        .configure_relays(vec![write_relay(&relay.url)])
        .await
        .unwrap();
    let report = session
        .clone()
        .synchronize(query(&author, second, second), SocialCancellation::new())
        .await
        .unwrap();
    assert!(!report.is_empty());
    let complete_through = (expected == CoverageState::Complete).then_some(second);
    assert!(
        report
            .iter()
            .all(|coverage| coverage.state == expected
                && coverage.complete_through == complete_through),
        "{report:?}"
    );
    engine.shutdown().await.unwrap();
}

#[rstest]
#[tokio::test]
async fn relay_eose_cannot_checkpoint_an_event_when_the_lmdb_map_is_full(
    #[future(awt)]
    #[with(750)]
    account: TestAccount,
) {
    let TestAccount {
        engine, session, ..
    } = account;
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
        .configure_relays(vec![write_relay(&relay.url)])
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

#[rstest]
#[tokio::test]
async fn subscription_commits_an_event_sent_after_eose_and_cancels(
    #[future(awt)] account: TestAccount,
) {
    let TestAccount {
        engine, session, ..
    } = account;
    let author = Keys::generate();
    let now = Timestamp::now().as_secs();
    let event = Arc::new(note(&author, now, "after EOSE"));
    let relay = TestRelay::run(History::Live(event.clone()), vec![], false).await;
    session
        .clone()
        .configure_relays(vec![write_relay(&relay.url)])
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

#[rstest]
#[tokio::test]
async fn negentropy_download_does_not_republish_cache_only_events(
    #[future(awt)] account: TestAccount,
) {
    let TestAccount {
        engine, session, ..
    } = account;
    let relay = LocalRelay::builder().build();
    relay.run().await.unwrap();
    let url = relay.url().await.to_string();
    session
        .clone()
        .configure_relays(vec![write_relay(&url)])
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

#[rstest]
#[tokio::test]
async fn nip65_discovery_routes_authors_to_their_outbox_as_one_scope(
    #[future(awt)] account: TestAccount,
) {
    let TestAccount {
        engine, session, ..
    } = account;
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

#[rstest]
#[tokio::test]
async fn lost_ack_retries_the_original_signed_event_after_account_reopen(
    #[future(awt)] account: TestAccount,
) {
    let TestAccount {
        engine,
        session,
        signer,
        ..
    } = account;
    let mut stable = TestRelay::run(History::Eose, vec![], false).await;
    let mut unreliable = TestRelay::run(History::Eose, vec![], true).await;
    session
        .clone()
        .configure_relays(vec![write_relay(&stable.url), write_relay(&unreliable.url)])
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
    let uncertain = await_publication(&session, "note-1", Duration::from_secs(15), |status| {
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

    let reopened = enable(&engine, &signer).await;
    assert_eq!(
        enqueue(reopened.clone()).await.unwrap().event_id,
        uncertain.event_id
    );
    let repeated = unreliable.next_published().await;
    assert_eq!(repeated.as_json(), first.as_json());
    let done = await_publication(&reopened, "note-1", Duration::from_secs(15), |status| {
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
    let window = reopened
        .open_feed(
            FeedSource::Profile {
                public_key: signer.0.public_key().to_hex(),
            },
            10,
            SocialCancellation::new(),
        )
        .await
        .unwrap();
    let view = wait_window(&window, |snapshot| {
        snapshot
            .posts
            .iter()
            .any(|post| post.id == repeated.id.to_hex())
    })
    .await;
    assert_eq!(
        view.posts[0].publication,
        Some(PublicationState::Replicated)
    );
    window.close_window();
    engine.shutdown().await.unwrap();
}

#[rstest]
#[tokio::test]
async fn addressable_history_is_preserved_and_withdrawal_requires_the_author(
    #[future(awt)] account: TestAccount,
) {
    let TestAccount {
        engine,
        session,
        signer,
        ..
    } = account;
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
