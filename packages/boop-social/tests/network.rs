mod common;
#[path = "network/liked_posts.rs"]
mod liked_posts;
#[path = "network/private_replies.rs"]
mod private_replies;

use std::collections::{BTreeMap, BTreeSet};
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
    ClientMessage, Event, EventBuilder, Filter, FinalizeEvent, Keys, Kind, MatchEventOptions,
    RelayMessage, Tag, Timestamp, UnsignedEvent,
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
    async fn transform_cipher(
        &self,
        request: boop_social::CipherRequest,
    ) -> Result<String, HostError> {
        use nostr::nips::nip44;
        self.authorize(request.account, request.generation).await?;
        let key = self.0.secret_key();
        let owner = nostr::prelude::PublicKey::from_hex(&request.peer)
            .map_err(|_| HostError::Unauthorized)?;
        assert!(request.nip44);
        if request.encrypt {
            nip44::encrypt(key, &owner, request.payload, nip44::Version::V2)
        } else {
            nip44::decrypt(key, &owner, request.payload)
        }
        .map_err(|_| HostError::SigningFailed)
    }

    async fn block_list(
        &self,
        _account: String,
        _generation: u64,
    ) -> Result<boop_social::HostModerationSnapshot, HostError> {
        Ok(boop_social::HostModerationSnapshot {
            revision: 0,
            blocked: Vec::new(),
            mute_list: None,
        })
    }

    async fn observe_block_list(
        &self,
        _account: String,
        _generation: u64,
        _revision: u64,
    ) -> Result<boop_social::HostModerationSnapshot, HostError> {
        std::future::pending().await
    }

    async fn deliver_notification(
        &self,
        _request: boop_social::HostNotification,
    ) -> Result<(), HostError> {
        Ok(())
    }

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

    async fn identity_state(
        &self,
        _: String,
        _: u64,
        kind: IdentityKind,
    ) -> Result<boop_social::HostIdentityState, HostError> {
        if kind == IdentityKind::Mutes {
            return Ok(boop_social::HostIdentityState::Mutes {
                list: boop_social::HostMuteList {
                    event_id: None,
                    created_at: None,
                    public_tags: vec![],
                    private_tags: vec![],
                },
            });
        }
        Err(HostError::IdentityUnavailable)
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

#[tokio::test]
async fn restricted_session_keeps_history_search_and_publication_within_relay_roles() {
    let directory = tempfile::tempdir().unwrap();
    let engine = SocialEngine::new_restricted(options(&directory, 5_000, true)).unwrap();
    let signer = Arc::new(TestSigner(Keys::generate()));
    let session = enable(&engine, &signer).await;
    let author = Keys::generate();
    let now = Timestamp::now().as_secs();
    let allowed_post = note(&author, now - 4, "allowed meadow");
    let outside_post = note(&author, now - 3, "outside meadow");
    let mut outside = TestRelay::run(History::Eose, vec![outside_post.clone()], false).await;
    let declaration = EventBuilder::new(Kind::RelayList, "")
        .tag(Tag::parse(["r", &outside.url, "write"]).unwrap())
        .finalize(&author)
        .unwrap();
    let mut discovery = TestRelay::run(History::Eose, vec![declaration], false).await;
    let mut reader = TestRelay::run(History::Eose, vec![allowed_post.clone()], false).await;
    let mut writer = TestRelay::run(History::Eose, Vec::new(), false).await;

    session
        .clone()
        .configure_relays(vec![
            RelayConfig {
                url: reader.url.clone(),
                read: true,
                write: false,
                discovery: false,
            },
            RelayConfig {
                url: writer.url.clone(),
                read: false,
                write: true,
                discovery: false,
            },
            RelayConfig {
                url: discovery.url.clone(),
                read: false,
                write: false,
                discovery: true,
            },
        ])
        .await
        .unwrap();
    let mut request = query(&author, now - 30, now);
    request.relay_hints = vec![
        outside.url.clone(),
        writer.url.clone(),
        discovery.url.clone(),
    ];
    session
        .clone()
        .synchronize(request, SocialCancellation::new())
        .await
        .unwrap();
    assert!(
        session
            .clone()
            .cached_event_json(allowed_post.id.to_hex())
            .await
            .unwrap()
            .is_some()
    );
    assert!(
        session
            .clone()
            .cached_event_json(outside_post.id.to_hex())
            .await
            .unwrap()
            .is_none()
    );

    use boop_social::{SearchQuery, SearchRequest, SearchScope};
    let search = |relay| SearchRequest {
        query: SearchQuery::Text {
            text: "meadow".into(),
            scope: SearchScope::Posts,
        },
        limit: 10,
        remote_relays: vec![relay],
    };
    for url in [&outside.url, &writer.url, &discovery.url] {
        assert!(matches!(
            session
                .clone()
                .search(search(url.clone()), SocialCancellation::new())
                .await,
            Err(SocialError::Unauthorized)
        ));
    }
    assert_eq!(
        session
            .clone()
            .search(search(reader.url.clone()), SocialCancellation::new())
            .await
            .unwrap()
            .hits
            .len(),
        1
    );

    let owner_declaration = EventBuilder::new(Kind::RelayList, "")
        .tag(Tag::parse(["r", &outside.url, "write"]).unwrap())
        .finalize(&signer.0)
        .unwrap();
    session
        .clone()
        .ingest_event(owner_declaration.as_json(), SocialCancellation::new())
        .await
        .unwrap();
    session
        .clone()
        .publish_post(
            "scoped-post".into(),
            common::text_post("visible on the writer"),
            SocialCancellation::new(),
        )
        .await
        .unwrap();
    await_publication(&session, "scoped-post", Duration::from_secs(6), |result| {
        result.state == PublicationState::Acknowledged
    })
    .await;
    assert_eq!(
        writer.received.try_recv().unwrap().content,
        "visible on the writer"
    );
    assert!(writer.requests.try_recv().is_err());
    assert!(reader.received.try_recv().is_err());
    assert!(discovery.received.try_recv().is_err());
    assert!(outside.requests.try_recv().is_err());
    assert!(outside.received.try_recv().is_err());
    let expected_discovery_kind = BTreeSet::from([Kind::RelayList]);
    assert_eq!(
        discovery.requests.try_recv().unwrap().kinds.unwrap(),
        expected_discovery_kind
    );
    while let Ok(filter) = discovery.requests.try_recv() {
        assert_eq!(filter.kinds.unwrap(), expected_discovery_kind);
    }

    let statuses = session.clone().relay_connection_statuses().await.unwrap();
    assert!(
        statuses
            .iter()
            .any(|relay| relay.url.trim_end_matches('/') == reader.url && relay.connected)
    );
    assert!(
        statuses
            .iter()
            .all(|relay| relay.url.trim_end_matches('/') != outside.url)
    );
    session.clone().configure_relays(Vec::new()).await.unwrap();
    assert!(
        session
            .clone()
            .relay_connection_statuses()
            .await
            .unwrap()
            .is_empty()
    );
    assert!(matches!(
        session
            .publish_post(
                "disabled".into(),
                common::text_post("never sent"),
                SocialCancellation::new()
            )
            .await,
        Err(SocialError::NoWriteRelays)
    ));
    assert!(writer.received.try_recv().is_err());

    engine.shutdown().await.unwrap();
    writer.shutdown().await;
    reader.shutdown().await;
    discovery.shutdown().await;
    outside.shutdown().await;
}

#[rstest]
#[tokio::test]
async fn profile_refresh_discovers_observed_followers_from_configured_read_relays(
    #[future(awt)] account: TestAccount,
) {
    let target = Keys::generate().public_key();
    let follower = Keys::generate();
    let followed = EventBuilder::new(Kind::ContactList, "")
        .tag(Tag::public_key(target))
        .finalize(&follower)
        .unwrap();
    let relay = TestRelay::run(History::Eose, vec![followed], false).await;
    let session = account.session;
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

    let request = |kind| {
        serde_json::json!({
            "kind": kind,
            "public_key": target.to_hex(),
            "direction": "followers",
            "refresh": true,
        })
        .to_string()
    };
    let followers = || async {
        let json = session
            .clone()
            .browse_json(request("connections"), SocialCancellation::new())
            .await
            .unwrap();
        serde_json::from_str::<serde_json::Value>(&json).unwrap()["public_keys"].clone()
    };
    assert_eq!(followers().await, serde_json::json!([]));
    session
        .clone()
        .browse_json(request("profile"), SocialCancellation::new())
        .await
        .unwrap();
    assert_eq!(
        followers().await,
        serde_json::json!([follower.public_key().to_hex()])
    );
    account.engine.shutdown().await.unwrap();
}

#[rstest]
#[tokio::test]
async fn embedded_reference_is_cache_only_and_retires_muted_content(
    #[future(awt)] account: TestAccount,
) {
    let writer = Keys::generate();
    let event = EventBuilder::new(
        Kind::TextNote,
        "A shared public post https://blossom.example/photo.jpg",
    )
    .tag(
        Tag::parse([
            "imeta",
            "url https://blossom.example/photo.jpg",
            "m image/jpeg",
            "x 0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
            "size 120",
        ])
        .unwrap(),
    )
    .finalize(&writer)
    .unwrap();
    let mut relay = TestRelay::run(History::Eose, vec![event.clone()], false).await;
    let session = account.session;
    session
        .clone()
        .configure_relays(vec![write_relay(&relay.url)])
        .await
        .unwrap();
    let target = serde_json::json!({ "Event": { "id": event.id.to_hex() } });
    let read = || async {
        let request = serde_json::json!({ "kind": "reference", "target": target });
        let json = session
            .clone()
            .browse_json(request.to_string(), SocialCancellation::new())
            .await
            .unwrap();
        serde_json::from_str::<serde_json::Value>(&json).unwrap()
    };
    let window = session
        .clone()
        .open_browsing_thread(target.to_string(), 1, SocialCancellation::new())
        .await
        .unwrap();
    assert!(read().await["preview"].is_null());
    session
        .clone()
        .ingest_event(event.as_json(), SocialCancellation::new())
        .await
        .unwrap();
    let published = read().await;
    assert_eq!(published["preview"]["visibility"], "visible");
    assert_eq!(published["preview_attachment"]["mime_type"], "image/jpeg");
    session
        .clone()
        .set_moderation_settings(boop_social::ModerationSettings {
            muted_authors: vec![writer.public_key().to_hex()],
            ..Default::default()
        })
        .await
        .unwrap();
    let muted = read().await;
    assert_eq!(muted["preview"]["visibility"], "muted");
    assert!(muted["preview"]["excerpt"].is_null());
    assert!(muted["preview_attachment"].is_null());
    assert!(
        tokio::time::timeout(Duration::from_millis(100), relay.requests.recv())
            .await
            .is_err()
    );
    window.close_window();
    account.engine.shutdown().await.unwrap();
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

fn discover_reaction(actor: &Keys, post: &Event, content: &str) -> Event {
    EventBuilder::new(Kind::Reaction, content)
        .custom_created_at(post.created_at)
        .tag(Tag::event(post.id))
        .finalize(actor)
        .unwrap()
}

fn discover_likes(post: &Event) -> [Event; 4] {
    std::array::from_fn(|_| discover_reaction(&Keys::generate(), post, "+"))
}

#[rstest]
#[tokio::test]
async fn typed_draft_survives_cache_compaction_and_cannot_republish_its_token(
    #[future(awt)] account: TestAccount,
) {
    use boop_social::{
        ContentTarget, DraftContent, PostAttachment, PostComposition, ProfileLookup,
    };

    let TestAccount {
        engine,
        session,
        signer,
        _root,
    } = account;
    let relay = LocalRelay::builder().build();
    relay.run().await.unwrap();
    session
        .clone()
        .configure_relays(vec![write_relay(relay.url().await.to_string())])
        .await
        .unwrap();
    let now = Timestamp::now().as_secs();
    let writer = Keys::generate();
    let stale = note(&writer, now - 45 * 86400, "evictable post");
    let notification_activity = note(&writer, now - 20 * 86400, "inside the inbox horizon");
    let old_own_post = note(&signer.0, now - 45 * 86400, "old notification target");
    let contacts = signer
        .0
        .sign_event(UnsignedEvent::new(
            signer.0.public_key(),
            Timestamp::from(now - 45 * 86400),
            Kind::ContactList,
            [Tag::public_key(writer.public_key())],
            "",
        ))
        .unwrap();
    let writer_metadata = writer
        .sign_event(UnsignedEvent::new(
            writer.public_key(),
            Timestamp::from(now - 45 * 86400),
            Kind::Metadata,
            [],
            r#"{"name":"active follow"}"#,
        ))
        .unwrap();
    let parent = note(&writer, now, "reply target");
    for event in [
        &stale,
        &parent,
        &contacts,
        &writer_metadata,
        &old_own_post,
        &notification_activity,
    ] {
        session
            .clone()
            .ingest_event(event.as_json(), SocialCancellation::new())
            .await
            .unwrap();
    }
    let hash = bitcoin_hashes::sha256::Hash::hash(b"media").to_string();
    let media_url = format!("https://cdn.example.org/{hash}.png");
    let draft = session
        .clone()
        .create_draft(DraftContent::Reply {
            post: PostComposition {
                text: "draft sentinel מחכה לפרסום".into(),
                hashtags: vec!["נוסטר".into()],
                mentioned_authors: Vec::new(),
                sensitive: false,
                attachments: vec![PostAttachment {
                    url: media_url.clone(),
                    mime_type: "image/png".into(),
                    sha256: hash.clone(),
                    size: 5,
                    width: Some(1),
                    height: Some(1),
                    alt: Some("Draft image".into()),
                    spoiler: true,
                }],
            },
            parent: ContentTarget::Event {
                id: parent.id.to_hex(),
            },
        })
        .await
        .unwrap();
    assert!(
        !std::fs::read(
            _root
                .path()
                .join(signer.0.public_key().to_hex())
                .join("private.sqlite3")
        )
        .unwrap()
        .windows("draft sentinel".len())
        .any(|bytes| bytes == b"draft sentinel")
    );
    session
        .clone()
        .compact_public_cache(SocialCancellation::new())
        .await
        .unwrap();
    assert!(
        session
            .clone()
            .cached_event_json(stale.id.to_hex())
            .await
            .unwrap()
            .is_none()
    );
    for kept in [
        &parent,
        &contacts,
        &writer_metadata,
        &old_own_post,
        &notification_activity,
    ] {
        assert_eq!(
            session
                .clone()
                .cached_event_json(kept.id.to_hex())
                .await
                .unwrap()
                .as_deref(),
            Some(kept.as_json().as_str())
        );
    }
    assert_eq!(
        session.clone().read_draft(draft.id.clone()).await.unwrap(),
        Some(draft.clone())
    );
    assert!(matches!(
        session
            .clone()
            .publish_draft(
                "typed-reply".into(),
                draft.id.clone(),
                draft.revision + 1,
                SocialCancellation::new()
            )
            .await,
        Err(SocialError::DraftConflict)
    ));
    session
        .clone()
        .publish_draft(
            "typed-reply".into(),
            draft.id.clone(),
            draft.revision,
            SocialCancellation::new(),
        )
        .await
        .unwrap();
    let published = await_publication(&session, "typed-reply", Duration::from_secs(8), |state| {
        state.state == PublicationState::Acknowledged && !state.local_cache_pending
    })
    .await;
    session
        .clone()
        .discard_draft(draft.id.clone(), draft.revision)
        .await
        .unwrap();
    let id = published.event_id.unwrap();
    let event = Event::from_json(
        session
            .clone()
            .cached_event_json(id.clone())
            .await
            .unwrap()
            .unwrap(),
    )
    .unwrap();
    assert_eq!(event.kind, Kind::TextNote);
    assert!(event.content.ends_with(&media_url));
    assert!(event.tags.iter().any(|tag| {
        let fields = tag.as_slice();
        fields.first().is_some_and(|name| name == "imeta")
            && fields.contains(&format!("url {media_url}"))
            && fields.contains(&format!("x {hash}"))
    }));
    assert!(event.tags.event_ids().any(|target| target == parent.id));
    assert!(
        event
            .tags
            .public_keys()
            .any(|key| key == writer.public_key())
    );
    let resolved = session
        .clone()
        .profile(
            writer.public_key().to_hex(),
            ProfileLookup::CacheOnly,
            SocialCancellation::new(),
        )
        .await
        .unwrap();
    assert_eq!(resolved.profile.public_key, writer.public_key().to_hex());
    assert_eq!(resolved.relationship.follows, Some(true));
    assert!(resolved.relay_coverage.is_empty());
    let repeated = session
        .clone()
        .publish_draft(
            "typed-reply".into(),
            draft.id,
            draft.revision,
            SocialCancellation::new(),
        )
        .await
        .unwrap();
    assert_eq!(repeated.event_id.as_deref(), Some(id.as_str()));
    engine.shutdown().await.unwrap();
}

#[rstest]
#[tokio::test]
async fn upload_staging_is_bounded_and_retired_with_the_account(
    #[future(awt)] account: TestAccount,
) {
    use boop_social::{PublicMediaLimits, SessionPolicy};

    let source = account
        .session
        .clone()
        .begin_public_media_upload(SocialCancellation::new())
        .await
        .unwrap();
    for offset in 0..17_u64 {
        let size = account
            .session
            .clone()
            .append_public_media(
                source.clone(),
                offset * 1024 * 1024,
                vec![42; 1024 * 1024],
                SocialCancellation::new(),
            )
            .await
            .unwrap();
        assert_eq!(size, (offset + 1) * 1024 * 1024);
    }
    assert!(matches!(
        account
            .session
            .clone()
            .append_public_media(source.clone(), 0, vec![1], SocialCancellation::new(),)
            .await,
        Err(SocialError::InvalidMedia)
    ));
    assert_eq!(source.staged_bytes().unwrap(), 17 * 1024 * 1024);
    assert!(matches!(
        account
            .session
            .clone()
            .upload_public_media(
                source.clone(),
                "https://unused.example.org".into(),
                "image/png".into(),
                Some(PublicMediaLimits {
                    max_bytes: 16 * 1024 * 1024,
                    timeout_secs: 1,
                    idle_timeout_secs: 1
                }),
                SocialCancellation::new(),
            )
            .await,
        Err(SocialError::MediaTooLarge)
    ));
    account
        .session
        .clone()
        .set_policy(SessionPolicy::default())
        .unwrap();
    assert!(matches!(source.staged_bytes(), Err(SocialError::Cancelled)));
    account.engine.shutdown().await.unwrap();
    let directory = account
        ._root
        .path()
        .join(account.signer.0.public_key().to_hex())
        .join("public-media-staging");
    assert_eq!(std::fs::read_dir(directory).unwrap().count(), 0);
}

#[rstest]
#[tokio::test]
async fn host_follow_cannot_fall_back_to_a_social_publication(#[future(awt)] account: TestAccount) {
    let TestAccount {
        engine, session, ..
    } = account;
    let relay = TestRelay::run(History::Eose, vec![], false).await;
    session
        .clone()
        .configure_relays(vec![write_relay(&relay.url)])
        .await
        .unwrap();
    let author = Keys::generate().public_key().to_hex();
    for (token, following) in [("add", true), ("remove", false)] {
        let edit = serde_json::json!({"kind":"follow", "token":token, "pubkey":author, "following":following});
        assert!(matches!(
            session
                .clone()
                .action_json(edit.to_string(), SocialCancellation::new())
                .await,
            Err(SocialError::IdentityUnavailable)
        ));
    }
    engine.shutdown().await.unwrap();
    assert!(relay.received.is_empty());
    relay.shutdown().await;
}

#[rstest]
#[tokio::test]
async fn an_opposing_list_edit_cannot_succeed_against_an_unpublished_head(
    #[future(awt)] account: TestAccount,
) {
    use serde_json::json;
    let TestAccount {
        engine, session, ..
    } = account;
    let mut relay = TestRelay::run(History::Eose, vec![], true).await;
    session
        .clone()
        .configure_relays(vec![write_relay(&relay.url)])
        .await
        .unwrap();
    let author = Keys::generate().public_key().to_hex();
    let action = |present: bool, token: &str| {
        let request = json!({
            "kind": "edit_list", "token": token, "base": null,
            "address": {"kind": "follow_set", "identifier": "test-list"},
            "change": {"kind": "entry", "entry": {"kind": "public_key", "value": author}, "present": present, "privacy": "public"}
        });
        session
            .clone()
            .action_json(request.to_string(), SocialCancellation::new())
    };
    action(true, "pending-add").await.unwrap();
    relay.next_published().await;
    assert!(matches!(
        action(false, "opposing-remove").await,
        Err(SocialError::IdentityConflict)
    ));
    engine.shutdown().await.unwrap();
    relay.shutdown().await;
}

#[rstest]
#[tokio::test]
async fn private_bookmark_edit_keeps_signed_plaintext_out_of_public_state(
    #[future(awt)] account: TestAccount,
) {
    use boop_social::{IdentityBase, ListAddress, ListChange, ListEntry, ListKind, ListPrivacy};
    let TestAccount {
        engine,
        session,
        signer,
        ..
    } = account;
    let relay = LocalRelay::builder().build();
    relay.run().await.unwrap();
    session
        .clone()
        .configure_relays(vec![write_relay(relay.url().await.to_string())])
        .await
        .unwrap();
    let author = Keys::generate();
    let target = note(
        &author,
        Timestamp::now().as_secs(),
        "public post bookmarked privately",
    );
    session
        .clone()
        .ingest_event(target.as_json(), SocialCancellation::new())
        .await
        .unwrap();
    let address = ListAddress {
        kind: ListKind::Bookmarks,
        identifier: None,
    };
    let entry = ListEntry::Event {
        event_id: target.id.to_hex(),
    };
    let change = ListChange::SetEntry {
        privacy: ListPrivacy::Private,
        entry: entry.clone(),
        present: true,
    };
    for _ in 0..2 {
        let outcome = session
            .clone()
            .edit_list(
                "private-bookmark".into(),
                address.clone(),
                IdentityBase::Initialize,
                change.clone(),
                SocialCancellation::new(),
            )
            .await
            .unwrap();
        let boop_social::IdentityMutationOutcome::Queued(publication) = outcome else {
            panic!("repeat list edit did not return its durable publication");
        };
        assert_eq!(publication.token, "private-bookmark");
    }
    let publication = await_publication(
        &session,
        "private-bookmark",
        Duration::from_secs(10),
        |publication| {
            publication.state == PublicationState::Acknowledged && !publication.local_cache_pending
        },
    )
    .await;
    let raw = session
        .clone()
        .cached_event_json(publication.event_id.unwrap())
        .await
        .unwrap()
        .unwrap();
    assert!(!raw.contains(&target.id.to_hex()));
    assert!(Event::from_json(raw).unwrap().tags.is_empty());
    let list = session
        .clone()
        .read_list(
            signer.0.public_key().to_hex(),
            address.clone(),
            true,
            SocialCancellation::new(),
        )
        .await
        .unwrap()
        .unwrap();
    assert!(list.public_entries.is_empty());
    assert_eq!(list.private_entries.unwrap(), std::slice::from_ref(&entry));
    assert!(matches!(
        session
            .clone()
            .read_list(
                author.public_key().to_hex(),
                address.clone(),
                true,
                SocialCancellation::new()
            )
            .await,
        Err(SocialError::Unauthorized)
    ));
    let window = session
        .clone()
        .open_feed(
            FeedSource::PrivateBookmarks { identifier: None },
            5,
            SocialCancellation::new(),
        )
        .await
        .unwrap();
    let snapshot = window.snapshot().unwrap();
    assert_eq!(snapshot.info.sync, WindowSync::Local);
    assert_eq!(
        snapshot
            .posts
            .iter()
            .map(|post| post.id.as_str())
            .collect::<Vec<_>>(),
        [target.id.to_hex()]
    );
    window.close_window();
    session.clone().reset_cache().await.unwrap();
    let retained = session
        .clone()
        .read_list(
            signer.0.public_key().to_hex(),
            address.clone(),
            true,
            SocialCancellation::new(),
        )
        .await
        .unwrap()
        .unwrap();
    assert_eq!(
        retained.private_entries.unwrap(),
        std::slice::from_ref(&entry)
    );
    let empty_relay = LocalRelay::builder().build();
    empty_relay.run().await.unwrap();
    session
        .clone()
        .configure_relays(vec![write_relay(empty_relay.url().await.to_string())])
        .await
        .unwrap();
    let inventory = session
        .clone()
        .list_inventory(
            signer.0.public_key().to_hex(),
            ListKind::Bookmarks,
            10,
            SocialCancellation::new(),
        )
        .await
        .unwrap();
    assert_eq!(inventory.lists.len(), 1);
    assert_eq!(inventory.lists[0].address, address);

    assert!(matches!(
        session
            .clone()
            .edit_list(
                "private-bookmark-stale-head".into(),
                inventory.lists[0].address.clone(),
                IdentityBase::Initialize,
                ListChange::SetEntry {
                    privacy: ListPrivacy::Private,
                    entry,
                    present: false,
                },
                SocialCancellation::new(),
            )
            .await,
        Err(SocialError::IdentityUnavailable)
    ));

    session
        .clone()
        .ingest_event(target.as_json(), SocialCancellation::new())
        .await
        .unwrap();
    let window = session
        .clone()
        .open_feed(
            FeedSource::PrivateBookmarks { identifier: None },
            5,
            SocialCancellation::new(),
        )
        .await
        .unwrap();
    assert_eq!(window.snapshot().unwrap().posts[0].id, target.id.to_hex());
    {
        use base64::Engine;
        let mut invalid = [0; 99];
        invalid[0] = 2;
        let replacement = EventBuilder::new(
            Kind::Bookmarks,
            base64::engine::general_purpose::STANDARD.encode(invalid),
        )
        .custom_created_at(Timestamp::from_secs(Timestamp::now().as_secs() + 1))
        .finalize(&signer.0)
        .unwrap();
        session
            .clone()
            .ingest_event(replacement.as_json(), SocialCancellation::new())
            .await
            .unwrap();
    }
    assert!(matches!(
        window.snapshot(),
        Err(SocialError::IdentityUnavailable)
    ));
    window.close_window();
    engine.shutdown().await.unwrap();
}

#[rstest]
#[tokio::test]
async fn host_mute_edit_replays_unchanged_receipt_without_relays(
    #[future(awt)] account: TestAccount,
) {
    use boop_social::{
        IdentityBase, IdentityMutationOutcome, ListAddress, ListChange, ListEntry, ListKind,
        ListPrivacy,
    };

    let TestAccount {
        engine, session, ..
    } = account;
    let relay = TestRelay::run(History::Eose, Vec::new(), false).await;
    session
        .clone()
        .configure_relays(vec![write_relay(relay.url.clone())])
        .await
        .unwrap();
    let edit = |present| {
        session.clone().edit_list(
            "mute-retry".into(),
            ListAddress {
                kind: ListKind::Mutes,
                identifier: None,
            },
            IdentityBase::Initialize,
            ListChange::SetEntry {
                privacy: ListPrivacy::Public,
                entry: ListEntry::Word {
                    word: "muted phrase".into(),
                },
                present,
            },
            SocialCancellation::new(),
        )
    };
    assert!(matches!(
        edit(false).await,
        Ok(IdentityMutationOutcome::Unchanged)
    ));
    session.clone().configure_relays(Vec::new()).await.unwrap();
    assert!(matches!(
        edit(false).await,
        Ok(IdentityMutationOutcome::Unchanged)
    ));
    assert!(matches!(
        edit(true).await,
        Err(SocialError::PublicationConflict)
    ));
    engine.shutdown().await.unwrap();
    relay.shutdown().await;
}

#[rstest]
#[tokio::test]
async fn uncached_public_follow_set_fetches_its_head(#[future(awt)] account: TestAccount) {
    use nostr::prelude::Coordinate;

    let TestAccount {
        engine, session, ..
    } = account;
    let owner = Keys::generate();
    let member = Keys::generate();
    let now = Timestamp::now().as_secs();
    let post = note(&member, now, "public follow-set member");
    let coordinate = Coordinate::new(Kind::from(30000), owner.public_key()).identifier("public");
    let head = EventBuilder::new(coordinate.kind, "")
        .tags([
            Tag::identifier(coordinate.identifier.clone()),
            Tag::public_key(member.public_key()),
        ])
        .finalize(&owner)
        .unwrap();
    let relay = TestRelay::run(History::Eose, vec![head, post.clone()], false).await;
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
            FeedSource::FollowSet {
                coordinate: coordinate.to_string(),
            },
            10,
            SocialCancellation::new(),
        )
        .await
        .unwrap();
    wait_window(&window, |snapshot| {
        snapshot
            .posts
            .iter()
            .any(|item| item.id == post.id.to_hex())
    })
    .await;
    engine.shutdown().await.unwrap();
    relay.shutdown().await;
}

#[rstest]
#[tokio::test]
async fn private_follow_set_stays_local_and_revokes_posts_when_head_changes(
    #[future(awt)] account: TestAccount,
) {
    use nostr::nips::nip44;
    use nostr::nips::nip88::{Poll, PollOption, PollType};
    use nostr::prelude::{Coordinate, FinalizeUnsignedEvent, RelayUrl};

    let TestAccount {
        engine,
        session,
        signer,
        ..
    } = account;
    let mut relay = TestRelay::run(History::Eose, Vec::new(), false).await;
    let relay_url = RelayUrl::parse(&relay.url).unwrap();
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

    let first_author = Keys::generate();
    let second_author = Keys::generate();
    let missing_parent = note(&Keys::generate(), Timestamp::now().as_secs(), "private ref");
    let coordinate =
        Coordinate::new(Kind::from(30000), signer.0.public_key()).identifier("private-follow");
    let make_head = |member: &Keys, created_at| {
        let payload = serde_json::to_string(&[Tag::public_key(member.public_key())]).unwrap();
        let content = nip44::encrypt(
            signer.0.secret_key(),
            &signer.0.public_key(),
            payload,
            nip44::Version::V2,
        )
        .unwrap();
        signer
            .0
            .sign_event(UnsignedEvent::new(
                signer.0.public_key(),
                Timestamp::from(created_at),
                Kind::from(30000),
                [Tag::identifier(coordinate.identifier.clone())],
                content,
            ))
            .unwrap()
    };
    let now = Timestamp::now().as_secs();
    let first_head = make_head(&first_author, now - 20);
    session
        .clone()
        .ingest_event(first_head.as_json(), SocialCancellation::new())
        .await
        .unwrap();

    let private_post = EventBuilder::new(Kind::TextNote, "private follow member")
        .tag(Tag::parse(["q", &missing_parent.id.to_hex()]).unwrap())
        .custom_created_at(Timestamp::from(now - 2))
        .finalize(&first_author)
        .unwrap();
    let private_reply = EventBuilder::new(Kind::TextNote, "private reply")
        .tag(Tag::event(missing_parent.id))
        .custom_created_at(Timestamp::from(now - 1))
        .finalize(&first_author)
        .unwrap();
    let poll = Poll {
        title: "Private poll".into(),
        r#type: PollType::SingleChoice,
        options: vec![
            PollOption {
                id: "one".into(),
                text: "One".into(),
            },
            PollOption {
                id: "two".into(),
                text: "Two".into(),
            },
        ],
        relays: vec![relay_url],
        ends_at: None,
    };
    let mut unsigned_poll = poll.finalize_unsigned(first_author.public_key());
    unsigned_poll.tags.push(Tag::event(missing_parent.id));
    unsigned_poll.ensure_id();
    let private_poll = first_author.sign_event(unsigned_poll).unwrap();
    for event in [&private_post, &private_poll, &private_reply] {
        session
            .clone()
            .ingest_event(event.as_json(), SocialCancellation::new())
            .await
            .unwrap();
    }
    let second_post = note(&second_author, now + 1, "replacement member post");
    session
        .clone()
        .ingest_event(second_post.as_json(), SocialCancellation::new())
        .await
        .unwrap();

    let window = session
        .clone()
        .open_feed(
            FeedSource::FollowSet {
                coordinate: coordinate.to_string(),
            },
            10,
            SocialCancellation::new(),
        )
        .await
        .unwrap();
    let first = wait_window(&window, |snapshot| {
        snapshot
            .posts
            .iter()
            .any(|post| post.id == private_post.id.to_hex())
    })
    .await;
    assert_eq!(first.info.sync, WindowSync::Local);
    assert!(
        !first
            .posts
            .iter()
            .any(|post| post.id == private_reply.id.to_hex())
    );
    assert!(
        first
            .posts
            .iter()
            .any(|post| post.id == private_poll.id.to_hex())
    );
    assert!(
        !first
            .posts
            .iter()
            .any(|post| post.id == second_post.id.to_hex())
    );
    assert!(
        tokio::time::timeout(Duration::from_millis(750), relay.requests.recv())
            .await
            .is_err()
    );

    let second_head = make_head(&second_author, now + 20);
    session
        .clone()
        .ingest_event(second_head.as_json(), SocialCancellation::new())
        .await
        .unwrap();
    let mut revision = first.revision;
    let revoked = tokio::time::timeout(Duration::from_secs(10), async {
        loop {
            if let Ok(snapshot) = window.snapshot()
                && snapshot.posts.is_empty()
            {
                return snapshot;
            }
            match window
                .observe(revision, SocialCancellation::new())
                .await
                .unwrap()
            {
                WindowUpdate::Snapshot { snapshot } => revision = snapshot.revision,
                WindowUpdate::Delta { delta } => revision = delta.revision,
            }
        }
    })
    .await
    .unwrap();
    window
        .clone()
        .jump_to_start(revoked.revision)
        .await
        .unwrap();
    let replacement = window.snapshot().unwrap();
    assert!(
        replacement
            .posts
            .iter()
            .any(|post| post.id == second_post.id.to_hex())
    );
    assert!(
        !replacement
            .posts
            .iter()
            .any(|post| post.id == private_post.id.to_hex() || post.id == private_poll.id.to_hex())
    );
    assert!(
        tokio::time::timeout(Duration::from_millis(750), relay.requests.recv())
            .await
            .is_err()
    );
    window.close_window();
    engine.shutdown().await.unwrap();
    relay.shutdown().await;
}

async fn wait_window(
    window: &SocialWindow,
    predicate: impl Fn(&boop_social::WindowSnapshot) -> bool,
) -> boop_social::WindowSnapshot {
    wait_window_for(window, Duration::from_secs(12), predicate).await
}

async fn wait_window_for(
    window: &SocialWindow,
    timeout: Duration,
    predicate: impl Fn(&boop_social::WindowSnapshot) -> bool,
) -> boop_social::WindowSnapshot {
    tokio::time::timeout(timeout, async {
        loop {
            let snapshot = match window.snapshot() {
                Ok(snapshot) => snapshot,
                Err(SocialError::ModerationUnavailable | SocialError::CommitUnconfirmed) => {
                    match window
                        .observe(
                            boop_social::WindowRevision {
                                generation: 0,
                                sequence: 0,
                            },
                            SocialCancellation::new(),
                        )
                        .await
                        .unwrap()
                    {
                        WindowUpdate::Snapshot { snapshot } => snapshot,
                        WindowUpdate::Delta { .. } => unreachable!("new observer needs a snapshot"),
                    }
                }
                Err(error) => panic!("snapshot failed: {error}"),
            };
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
async fn discover_cold_start_reads_signed_posts_and_distinguishes_empty_from_offline(
    #[future(awt)] account: TestAccount,
) {
    let TestAccount {
        engine, session, ..
    } = account;
    let now = Timestamp::now().as_secs();
    let writer = Keys::generate();
    let spammer = Keys::generate();
    let useful = note(
        &writer,
        now - 15,
        "Field notes on rebuilding a shortwave antenna",
    );
    let spam = note(
        &spammer,
        now - 5,
        "https://one.example https://two.example https://three.example https://four.example https://five.example",
    );
    let blocked_source = note(
        &Keys::generate(),
        now - 10,
        "Unconfigured relay source for general discovery",
    );
    let opaque = note(
        &spammer,
        now - 6,
        "MkF2Y0U5b1BIQTVtcWVoWUhWdElmS0VYdkxudHVpRWhlNkR6MFFUSWFybDVpRDRZV0JHZ2JVUVFYWkdObA==",
    );
    let recent_unproven = note(
        &Keys::generate(),
        now - 1,
        "A newer field note with no readers yet",
    );
    let profile = EventBuilder::new(
        Kind::Metadata,
        r#"{"name":"radio","display_name":"Radio Builder"}"#,
    )
    .custom_created_at(Timestamp::from(now - 30 * 86_400))
    .finalize(&writer)
    .unwrap();
    let newer_candidates: Vec<_> = (0..20)
        .map(|index| {
            note(
                &Keys::generate(),
                now - 12,
                &format!("Shortwave antenna experiment number {index}"),
            )
        })
        .collect();
    let unrelated_activity: Vec<_> = (0..128)
        .map(|_| discover_reaction(&Keys::generate(), &blocked_source, "+"))
        .collect();
    let expected_authors: BTreeSet<_> = newer_candidates
        .iter()
        .map(|event| event.pubkey)
        .chain([writer.public_key(), recent_unproven.pubkey])
        .collect();
    let mut eligible = TestRelay::run(
        History::Eose,
        [
            vec![spam.clone(), opaque, profile, recent_unproven.clone()],
            newer_candidates,
            vec![useful.clone()],
            unrelated_activity,
            discover_likes(&useful).to_vec(),
            discover_likes(&spam).to_vec(),
        ]
        .concat(),
        false,
    )
    .await;
    let excluded = TestRelay::run(History::Eose, vec![blocked_source.clone()], false).await;
    let profile_index = TestRelay::run(History::Eose, vec![], false).await;
    let quiet_relay = TestRelay::run(History::Eose, vec![], false).await;
    let settings = |url: &str| RelayConfig {
        url: url.to_owned(),
        read: true,
        write: false,
        discovery: true,
    };
    session
        .clone()
        .configure_relays(vec![
            settings(&profile_index.url),
            settings(&quiet_relay.url),
            RelayConfig {
                discovery: false,
                ..settings(&eligible.url)
            },
            RelayConfig {
                read: false,
                ..settings(&excluded.url)
            },
        ])
        .await
        .unwrap();
    let window = session
        .clone()
        .open_browsing_feed(
            r#"{"kind":"discover"}"#.into(),
            8,
            SocialCancellation::new(),
        )
        .await
        .unwrap();
    assert!(window.snapshot().unwrap().posts.is_empty());
    window
        .set_activity(boop_social::WindowActivity::Preparing, Vec::new())
        .unwrap();
    let loaded = wait_window(&window, |snapshot| !snapshot.posts.is_empty()).await;
    assert_eq!(
        loaded
            .posts
            .iter()
            .map(|post| post.id.as_str())
            .collect::<Vec<_>>(),
        [useful.id.to_hex()]
    );
    assert!(!loaded.posts.iter().any(|post| post.id == spam.id.to_hex()
        || post.id == blocked_source.id.to_hex()
        || post.id == recent_unproven.id.to_hex()));
    let request = tokio::time::timeout(Duration::from_secs(5), async {
        loop {
            let request = eligible.requests.recv().await.unwrap();
            if request.authors.is_none()
                && request.limit.is_some_and(|limit| limit > 0)
                && request
                    .kinds
                    .as_ref()
                    .is_some_and(|kinds| kinds.contains(&Kind::TextNote))
            {
                return request;
            }
        }
    })
    .await
    .unwrap();
    assert!(request.since.is_some());
    assert!(request.limit.unwrap() <= 256);
    let named = wait_window(&window, |snapshot| {
        snapshot
            .posts
            .iter()
            .any(|post| post.author.display_name.as_deref() == Some("Radio Builder"))
    })
    .await;
    assert_eq!(named.posts[0].id, loaded.posts[0].id);
    let (profile_request, engagement_request) =
        tokio::time::timeout(Duration::from_secs(5), async {
            let mut metadata = None;
            let mut engagement = None;
            while metadata.is_none() || engagement.is_none() {
                let request = eligible.requests.recv().await.unwrap();
                if request
                    .kinds
                    .as_ref()
                    .is_some_and(|kinds| kinds.contains(&Kind::Metadata))
                {
                    metadata = Some(request);
                } else if request
                    .kinds
                    .as_ref()
                    .is_some_and(|kinds| kinds.contains(&Kind::Reaction))
                    && request
                        .generic_tags
                        .values()
                        .flatten()
                        .any(|value| *value == useful.id.to_hex())
                {
                    engagement = Some(request);
                }
            }
            (metadata.unwrap(), engagement.unwrap())
        })
        .await
        .unwrap();
    assert!(profile_request.since.is_none());
    let authors = profile_request.authors.unwrap();
    assert_eq!(authors, expected_authors);
    assert!(engagement_request.as_json().contains(&useful.id.to_hex()));
    assert!(
        tokio::time::timeout(Duration::from_millis(350), eligible.live_requests.recv())
            .await
            .is_err(),
        "preparing Discover must not open a live subscription"
    );
    window
        .set_activity(boop_social::WindowActivity::Focused, Vec::new())
        .unwrap();
    tokio::time::timeout(Duration::from_secs(5), eligible.live_requests.recv())
        .await
        .expect("focused Discover should open a live subscription")
        .unwrap();
    assert_eq!(window.snapshot().unwrap().posts[0].id, useful.id.to_hex());
    window.close_window();
    let cached = session
        .clone()
        .open_feed(FeedSource::Discover, 8, SocialCancellation::new())
        .await
        .unwrap();
    assert_eq!(cached.snapshot().unwrap().posts[0].id, useful.id.to_hex());
    cached.close_window();

    let empty = TestRelay::run(History::Eose, vec![], false).await;
    let unreachable = TestRelay::run(History::CloseBeforeEose, vec![], false).await;
    let blank_signer = Arc::new(TestSigner(Keys::generate()));
    let blank = enable(&engine, &blank_signer).await;
    blank
        .clone()
        .configure_relays(vec![settings(&empty.url)])
        .await
        .unwrap();
    let complete = blank
        .clone()
        .open_feed(FeedSource::Discover, 8, SocialCancellation::new())
        .await
        .unwrap();
    let snapshot = wait_window(&complete, |snapshot| {
        snapshot.info.sync == WindowSync::Current
    })
    .await;
    assert!(snapshot.posts.is_empty());
    complete.close_window();
    blank
        .clone()
        .configure_relays(vec![settings(&unreachable.url)])
        .await
        .unwrap();
    let incomplete = blank
        .clone()
        .open_feed(FeedSource::Discover, 8, SocialCancellation::new())
        .await
        .unwrap();
    let snapshot = wait_window(&incomplete, |snapshot| {
        matches!(
            snapshot.info.sync,
            WindowSync::Partial | WindowSync::Offline
        )
    })
    .await;
    assert!(snapshot.posts.is_empty());
    incomplete.close_window();
    engine.shutdown().await.unwrap();
    eligible.shutdown().await;
    excluded.shutdown().await;
    empty.shutdown().await;
    unreachable.shutdown().await;
}

#[rstest]
#[tokio::test]
async fn discover_backfills_eligible_posts_from_older_relay_history(
    #[future(awt)] account: TestAccount,
) {
    let TestAccount { session, .. } = account;
    let now = Timestamp::now().as_secs();
    let older = note(
        &Keys::generate(),
        now - 28 * 86_400,
        "A detailed guide to restoring an old shortwave receiver",
    );
    let recent_author = Keys::generate();
    let mut stored: Vec<_> = (0..128)
        .map(|offset| {
            note(
                &recent_author,
                now - 120 - offset,
                "A recent post without engagement",
            )
        })
        .collect();
    stored.push(older.clone());
    stored.extend(discover_likes(&older));
    let relay = TestRelay::run(History::Eose, stored, false).await;
    session
        .clone()
        .configure_relays(vec![RelayConfig {
            url: relay.url.clone(),
            read: true,
            write: false,
            discovery: true,
        }])
        .await
        .unwrap();
    let window = session
        .clone()
        .open_feed(FeedSource::Discover, 8, SocialCancellation::new())
        .await
        .unwrap();
    let loaded = wait_window(&window, |snapshot| !snapshot.posts.is_empty()).await;
    assert_eq!(loaded.posts[0].id, older.id.to_hex());
    window.close_window();
    for offset in 0..192 {
        let newer = note(
            &Keys::generate(),
            now - 200 - offset,
            "Another recent public post without verified engagement",
        );
        session
            .clone()
            .ingest_event(newer.as_json(), SocialCancellation::new())
            .await
            .unwrap();
    }
    let cached = session
        .open_feed(FeedSource::Discover, 8, SocialCancellation::new())
        .await
        .unwrap();
    assert_eq!(cached.snapshot().unwrap().posts[0].id, older.id.to_hex());
    cached.close_window();
    relay.shutdown().await;
}

#[rstest]
#[tokio::test]
async fn discover_finds_engaged_posts_without_scanning_every_newer_post(
    #[future(awt)] account: TestAccount,
) {
    let TestAccount { session, .. } = account;
    let now = Timestamp::now().as_secs();
    let popular = note(
        &Keys::generate(),
        now - 3 * 86_400,
        "A guide to growing vegetables in small urban gardens",
    );
    let author = Keys::generate();
    let mut events: Vec<_> = (0..640)
        .map(|offset| {
            note(
                &author,
                now - 120 - offset,
                "A newer post without any replies or likes",
            )
        })
        .collect();
    events.push(popular.clone());
    events.extend((0..4).map(|offset| {
        EventBuilder::new(Kind::Reaction, "+")
            .custom_created_at(Timestamp::from(now - 120 - offset))
            .tag(Tag::event(popular.id))
            .finalize(&Keys::generate())
            .unwrap()
    }));
    let relay = TestRelay::run(History::Eose, events, false).await;
    session
        .clone()
        .configure_relays(vec![RelayConfig {
            url: relay.url.clone(),
            read: true,
            write: false,
            discovery: true,
        }])
        .await
        .unwrap();
    let window = session
        .clone()
        .open_feed(FeedSource::Discover, 8, SocialCancellation::new())
        .await
        .unwrap();
    let loaded = wait_window(&window, |snapshot| !snapshot.posts.is_empty()).await;
    assert_eq!(loaded.posts[0].id, popular.id.to_hex());
    window.close_window();
    for offset in 0..769 {
        let event = note(
            &author,
            now - 1_000 - offset,
            "More recent unengaged posts in the cache",
        );
        session
            .clone()
            .ingest_event(event.as_json(), SocialCancellation::new())
            .await
            .unwrap();
    }
    let cached = session
        .open_feed(FeedSource::Discover, 8, SocialCancellation::new())
        .await
        .unwrap();
    assert_eq!(cached.snapshot().unwrap().posts[0].id, popular.id.to_hex());
    cached.close_window();
    relay.shutdown().await;
}

#[rstest]
#[tokio::test]
async fn repost_and_quote_activity_lists_each_verified_actor_once(
    #[future(awt)] account: TestAccount,
) {
    let TestAccount {
        engine, session, ..
    } = account;
    let now = Timestamp::now().as_secs();
    let target = note(&Keys::generate(), now - 5, "post");
    let both = Keys::generate();
    let quote_only = Keys::generate();
    let repost_only = Keys::generate();
    let repost = |actor: &Keys, time| {
        EventBuilder::new(Kind::Repost, "")
            .tag(Tag::event(target.id))
            .custom_created_at(Timestamp::from(time))
            .finalize(actor)
            .unwrap()
    };
    let quote = |actor: &Keys, time| {
        EventBuilder::new(Kind::TextNote, "A useful point")
            .tag(Tag::parse(["q", &target.id.to_hex()]).unwrap())
            .custom_created_at(Timestamp::from(time))
            .finalize(actor)
            .unwrap()
    };
    for event in [
        target.clone(),
        repost(&both, now - 4),
        repost(&both, now - 3),
        quote(&both, now - 2),
        quote(&quote_only, now - 1),
        repost(&repost_only, now),
    ] {
        session
            .clone()
            .ingest_event(event.as_json(), SocialCancellation::new())
            .await
            .unwrap();
    }
    let details = session
        .clone()
        .engagement_details(
            boop_social::ContentTarget::Event {
                id: target.id.to_hex(),
            },
            boop_social::EngagementDetailKind::RepostsAndQuotes,
            3,
            false,
            SocialCancellation::new(),
        )
        .await
        .unwrap();
    assert!(!details.scan_limited);
    assert_eq!(
        details
            .entries
            .into_iter()
            .map(|entry| (entry.author, (entry.reposted, entry.quoted)))
            .collect::<BTreeMap<_, _>>(),
        BTreeMap::from([
            (both.public_key().to_hex(), (true, true)),
            (quote_only.public_key().to_hex(), (false, true)),
            (repost_only.public_key().to_hex(), (true, false)),
        ])
    );
    engine.shutdown().await.unwrap();
}

#[rstest]
#[tokio::test]
async fn discover_requires_independent_engagement_and_prioritizes_it_over_recency(
    #[future(awt)] account: TestAccount,
) {
    let TestAccount {
        engine,
        session,
        signer,
        ..
    } = account;
    let now = Timestamp::now().as_secs();
    let author = Keys::generate();
    let repeat = Keys::generate();
    let old = note(
        &Keys::generate(),
        now - 4 * 86_400,
        "The repaired telescope has a stable mount",
    );
    let recent = note(
        &Keys::generate(),
        now - 2,
        "Notes on a short trail through the valley",
    );
    let discussed = note(
        &Keys::generate(),
        now - 10,
        "Patterns in the migration of coastal birds",
    );
    let unproven = note(
        &author,
        now - 1,
        "My collected observations from this morning",
    );
    let reply = |target: &Event, actor: &Keys, content| {
        EventBuilder::new(Kind::TextNote, content)
            .custom_created_at(Timestamp::from(now))
            .tag(Tag::parse(["e", &target.id.to_hex(), "", "reply"]).unwrap())
            .finalize(actor)
            .unwrap()
    };
    let events = [
        vec![
            old.clone(),
            recent.clone(),
            discussed.clone(),
            unproven.clone(),
            reply(
                &discussed,
                &Keys::generate(),
                "I saw the same migration pattern last year",
            ),
            reply(&discussed, &Keys::generate(), "Our observations agree"),
            reply(&unproven, &repeat, "Interesting observations"),
            reply(&unproven, &repeat, "One more thought"),
        ],
        discover_likes(&recent).to_vec(),
        (0..12)
            .map(|_| discover_reaction(&Keys::generate(), &old, "+"))
            .collect(),
        vec![
            discover_reaction(&repeat, &unproven, "+"),
            discover_reaction(&repeat, &unproven, "❤️"),
            discover_reaction(&Keys::generate(), &unproven, "+"),
            discover_reaction(&Keys::generate(), &unproven, "+"),
            discover_reaction(&Keys::generate(), &unproven, "🔥"),
            discover_reaction(&author, &unproven, "+"),
            discover_reaction(&signer.0, &unproven, "+"),
        ],
    ]
    .concat();
    for event in events {
        session
            .clone()
            .ingest_event(event.as_json(), SocialCancellation::new())
            .await
            .unwrap();
    }
    session
        .clone()
        .action_json(
            r#"{"kind":"personalization_enable","enabled":false}"#.into(),
            SocialCancellation::new(),
        )
        .await
        .unwrap();
    let window = session
        .clone()
        .open_feed(FeedSource::Discover, 8, SocialCancellation::new())
        .await
        .unwrap();
    let first = window.snapshot().unwrap();
    assert_eq!(first.posts[0].id, old.id.to_hex());
    assert_eq!(
        first
            .posts
            .iter()
            .map(|post| post.id.clone())
            .collect::<BTreeSet<_>>(),
        BTreeSet::from([old.id.to_hex(), recent.id.to_hex(), discussed.id.to_hex()]),
    );
    assert!(!first.info.next_cached);
    let fourth_actor = Keys::generate();
    let decisive_like = discover_reaction(&fourth_actor, &unproven, "+");
    session
        .clone()
        .ingest_event(decisive_like.as_json(), SocialCancellation::new())
        .await
        .unwrap();
    let ready = wait_window(&window, |snapshot| {
        snapshot.info.pending.eligibility_changed
    })
    .await;
    assert_eq!(ready.posts, first.posts);
    window.clone().jump_to_start(ready.revision).await.unwrap();
    let admitted = window.snapshot().unwrap();
    let shown = admitted
        .posts
        .iter()
        .find(|post| post.id == unproven.id.to_hex())
        .unwrap();
    assert!(
        shown
            .engagement
            .reactions
            .iter()
            .any(|item| { item.reaction.text == "❤️" && item.known_count >= 4 })
    );
    let withdrawal = EventBuilder::new(Kind::EventDeletion, "")
        .tag(Tag::event(decisive_like.id))
        .finalize(&fourth_actor)
        .unwrap();
    session
        .clone()
        .ingest_event(withdrawal.as_json(), SocialCancellation::new())
        .await
        .unwrap();
    let cleaned = wait_window(&window, |snapshot| {
        snapshot
            .posts
            .iter()
            .all(|post| post.id != unproven.id.to_hex())
    })
    .await;
    assert_eq!(
        cleaned.posts,
        admitted
            .posts
            .into_iter()
            .filter(|post| post.id != unproven.id.to_hex())
            .collect::<Vec<_>>()
    );
    window.close_window();
    engine.shutdown().await.unwrap();
}

#[rstest]
#[tokio::test]
async fn discover_engagement_policy_reprojects_open_windows_and_stays_account_local(
    #[future(awt)] account: TestAccount,
) {
    let TestAccount {
        engine,
        session,
        signer,
        ..
    } = account;
    let now = Timestamp::now().as_secs();
    let follow = Keys::generate();
    let own = note(&signer.0, now - 100, "This is a note from my account");
    let followed = note(&follow, now - 99, "This is a note from a direct follow");
    let contacts = EventBuilder::new(Kind::ContactList, "")
        .tag(Tag::public_key(follow.public_key()))
        .finalize(&signer.0)
        .unwrap();
    let mut posts = vec![];
    let mut events = vec![own.clone(), followed.clone(), contacts];
    for (index, (likes, replies)) in [(4, 0), (0, 2), (8, 0), (0, 4), (16, 0), (0, 8), (15, 7)]
        .into_iter()
        .enumerate()
    {
        let post = note(
            &Keys::generate(),
            now - 90 + index as u64,
            &format!("Distinct conversation for engagement policy case {index}"),
        );
        events.push(post.clone());
        events.extend((0..likes).map(|_| discover_reaction(&Keys::generate(), &post, "+")));
        events.extend((0..replies).map(|_| {
            EventBuilder::new(Kind::TextNote, "Adding a detail to the discussion")
                .custom_created_at(Timestamp::from(now - 80))
                .tag(Tag::parse(["e", &post.id.to_hex(), "", "reply"]).unwrap())
                .finalize(&Keys::generate())
                .unwrap()
        }));
        posts.push(post);
    }
    // These unrelated observations previously filled a single global engagement sample.
    for index in 0..5 {
        let post = note(
            &Keys::generate(),
            now - 55 + index,
            "Noise from an unrelated conversation",
        );
        events.push(post.clone());
        events.extend((0..50).map(|_| discover_reaction(&Keys::generate(), &post, "🔥")));
    }
    for event in events {
        session
            .clone()
            .ingest_event(event.as_json(), SocialCancellation::new())
            .await
            .unwrap();
    }

    let action = |session: Arc<SocialSession>, value: serde_json::Value| async move {
        let response = session
            .action_json(value.to_string(), SocialCancellation::new())
            .await
            .unwrap();
        serde_json::from_str::<serde_json::Value>(&response).unwrap()
    };
    assert_eq!(
        action(
            session.clone(),
            serde_json::json!({"kind":"settings_snapshot"})
        )
        .await["discover_engagement"],
        "low"
    );
    let window = session
        .clone()
        .open_feed(FeedSource::Discover, 16, SocialCancellation::new())
        .await
        .unwrap();
    let ids = |snapshot: &boop_social::WindowSnapshot| {
        snapshot
            .posts
            .iter()
            .map(|post| post.id.clone())
            .collect::<BTreeSet<_>>()
    };
    let expected = |indices: &[usize]| {
        indices
            .iter()
            .map(|index| posts[*index].id.to_hex())
            .chain([own.id.to_hex(), followed.id.to_hex()])
            .collect::<BTreeSet<_>>()
    };
    assert_eq!(
        ids(&window.snapshot().unwrap()),
        expected(&[0, 1, 2, 3, 4, 5, 6])
    );
    let anchor = posts[4].id.to_hex();
    window
        .clone()
        .set_anchor(window.snapshot().unwrap().revision, anchor.clone())
        .await
        .unwrap();
    let feed = session
        .clone()
        .open_feed(
            FeedSource::Profile {
                public_key: posts[0].pubkey.to_hex(),
            },
            8,
            SocialCancellation::new(),
        )
        .await
        .unwrap();
    let before = feed.snapshot().unwrap();
    for (revision, level, showing) in [
        ("1", "medium", &[2, 3, 4, 5, 6][..]),
        ("2", "high", &[4, 5][..]),
    ] {
        let status = action(
            session.clone(),
            serde_json::json!({"kind":"set_discover_engagement","level":level}),
        )
        .await;
        assert_eq!(
            status,
            serde_json::json!({"level":level,"revision":revision})
        );
        let updated = wait_window(&window, |snapshot| ids(snapshot) == expected(showing)).await;
        assert_eq!(updated.info.anchor.as_ref(), Some(&anchor));
        assert!(updated.info.pending.eligibility_changed);
        assert_eq!(updated.info.pending.count, 0);
    }
    assert_eq!(feed.snapshot().unwrap().posts, before.posts);
    let high = window.snapshot().unwrap();
    let paged = session
        .clone()
        .open_feed(FeedSource::Discover, 2, SocialCancellation::new())
        .await
        .unwrap();
    paged
        .clone()
        .load_next(paged.snapshot().unwrap().revision)
        .await
        .unwrap();
    assert_eq!(ids(&paged.snapshot().unwrap()), expected(&[4, 5]));
    paged.close_window();
    action(
        session.clone(),
        serde_json::json!({"kind":"set_discover_engagement","level":"low"}),
    )
    .await;
    let pending = wait_window(&window, |snapshot| {
        snapshot.revision.sequence > high.revision.sequence
    })
    .await;
    assert_eq!(ids(&pending), expected(&[4, 5]));
    assert!(pending.info.pending.eligibility_changed);
    window
        .clone()
        .jump_to_start(pending.revision)
        .await
        .unwrap();
    assert_eq!(
        ids(&window.snapshot().unwrap()),
        expected(&[0, 1, 2, 3, 4, 5, 6])
    );

    action(
        session,
        serde_json::json!({"kind":"set_discover_engagement","level":"high"}),
    )
    .await;
    window.close_window();
    feed.close_window();
    let other = enable(&engine, &Arc::new(TestSigner(Keys::generate()))).await;
    assert_eq!(
        action(
            other,
            serde_json::json!({"kind":"discover_engagement_status"})
        )
        .await["level"],
        "low"
    );
    let reopened = enable(&engine, &signer).await;
    assert_eq!(
        action(
            reopened,
            serde_json::json!({"kind":"discover_engagement_status"})
        )
        .await["level"],
        "high"
    );
    engine.shutdown().await.unwrap();
}

#[rstest]
#[tokio::test]
async fn discover_high_uses_bounded_evidence_from_the_public_relay_sample(
    #[future(awt)] account: TestAccount,
) {
    let TestAccount {
        engine, session, ..
    } = account;
    let now = Timestamp::now().as_secs();
    let busy = note(
        &Keys::generate(),
        now - 10,
        "A recent crowded discussion thread",
    );
    let qualified = note(&Keys::generate(), now - 20, "A note with independent likes");
    let mut events = vec![busy.clone(), qualified.clone()];
    events.extend((0..130).map(|_| discover_reaction(&Keys::generate(), &busy, "🔥")));
    events.extend((0..16).map(|_| discover_reaction(&Keys::generate(), &qualified, "+")));
    let mut relay = TestRelay::run(History::Eose, events, false).await;
    session
        .clone()
        .configure_relays(vec![RelayConfig {
            url: relay.url.clone(),
            read: true,
            write: false,
            discovery: true,
        }])
        .await
        .unwrap();
    session
        .clone()
        .set_discover_engagement(
            boop_social::DiscoverEngagement::High,
            SocialCancellation::new(),
        )
        .await
        .unwrap();
    let window = session
        .open_feed(FeedSource::Discover, 8, SocialCancellation::new())
        .await
        .unwrap();
    let snapshot = wait_window(&window, |snapshot| !snapshot.posts.is_empty()).await;
    assert_eq!(snapshot.posts.len(), 1);
    assert_eq!(snapshot.posts[0].id, qualified.id.to_hex());
    assert!(
        snapshot.posts[0]
            .engagement
            .reactions
            .iter()
            .any(|reaction| { reaction.reaction.text == "❤️" && reaction.known_count == 16 })
    );
    let lookup = tokio::time::timeout(Duration::from_secs(5), async {
        while let Some(filter) = relay.requests.recv().await {
            if filter
                .generic_tags
                .values()
                .flatten()
                .any(|value| *value == qualified.id.to_hex())
                && filter
                    .kinds
                    .as_ref()
                    .is_some_and(|kinds| kinds.contains(&Kind::Reaction))
            {
                return filter;
            }
        }
        panic!("Discover did not request observed public evidence")
    })
    .await
    .unwrap();
    assert_eq!(lookup.limit, Some(32));
    assert_eq!(lookup.generic_tags.values().flatten().count(), 1);
    window.close_window();
    engine.shutdown().await.unwrap();
    relay.shutdown().await;
}

#[rstest]
#[tokio::test]
async fn moderation_management_reads_only_explicit_cached_entries(
    #[future(awt)] account: TestAccount,
) {
    use serde_json::{Value, json};

    let TestAccount {
        engine, session, ..
    } = account;
    let author = Keys::generate();
    let metadata = EventBuilder::new(Kind::Metadata, r#"{"name":"cache-author"}"#)
        .finalize(&author)
        .unwrap();
    let ordinary = note(
        &author,
        Timestamp::now().as_secs(),
        "A public note to show in a management row",
    );
    let sensitive = EventBuilder::new(Kind::TextNote, "This content is sensitive")
        .tag(Tag::parse(["content-warning", "Sensitive"]).unwrap())
        .finalize(&author)
        .unwrap();
    for event in [&metadata, &ordinary, &sensitive] {
        session
            .clone()
            .ingest_event(event.as_json(), SocialCancellation::new())
            .await
            .unwrap();
    }
    let action = |request: Value| {
        session
            .clone()
            .action_json(request.to_string(), SocialCancellation::new())
    };
    let browse = |request: Value| {
        let session = session.clone();
        async move {
            let response = session
                .browse_json(request.to_string(), SocialCancellation::new())
                .await
                .unwrap();
            serde_json::from_str::<Value>(&response).unwrap()
        }
    };
    let hidden = |event: &Event| json!({"kind":"hidden_post","event_id":event.id.to_hex()});
    let muted = || json!({"kind":"muted_accounts","public_keys":[author.public_key().to_hex()]});
    assert!(browse(hidden(&ordinary)).await["preview"].is_null());
    assert_eq!(browse(muted()).await, json!([]));
    for event in [&ordinary, &sensitive] {
        action(json!({
            "kind":"moderation_update",
            "change":{"kind":"list_entry","list":"hidden_events","value":event.id.to_hex(),"present":true}
        })).await.unwrap();
    }
    let preview = browse(hidden(&ordinary)).await;
    assert_eq!(preview["preview"]["visibility"], "visible");
    assert_eq!(preview["preview"]["excerpt"], ordinary.content);
    assert_eq!(preview["preview"]["author"]["name"], "cache-author");
    assert!(preview["preview_attachment"].is_null());
    assert!(browse(hidden(&sensitive)).await["preview"].is_null());
    assert_eq!(
        browse(json!({"kind":"reference","target":{"Event":{"id":ordinary.id.to_hex()}}})).await["preview"]
            ["visibility"],
        "hidden"
    );
    let excluded = |kinds, excluded| {
        json!({
            "kind":"moderation_update",
            "change":{"kind":"excluded_kinds","event_kinds":kinds,"excluded":excluded}
        })
    };
    action(excluded(vec![1, 21, 22], true)).await.unwrap();
    assert!(browse(hidden(&ordinary)).await["preview"].is_null());
    action(excluded(vec![21, 22], false)).await.unwrap();
    let settings = action(json!({"kind":"settings_snapshot"})).await.unwrap();
    assert_eq!(
        serde_json::from_str::<Value>(&settings).unwrap()["moderation"]["excluded_kinds"],
        json!([1])
    );
    action(excluded(vec![1], false)).await.unwrap();
    action(json!({
        "kind":"moderation_update",
        "change":{"kind":"list_entry","list":"muted_authors","value":author.public_key().to_hex(),"present":true}
    })).await.unwrap();
    assert!(browse(hidden(&ordinary)).await["preview"].is_null());
    assert_eq!(browse(muted()).await[0]["name"], "cache-author");
    let withdrawn = EventBuilder::new(Kind::EventDeletion, "")
        .tag(Tag::event(metadata.id))
        .finalize(&author)
        .unwrap();
    session
        .clone()
        .ingest_event(withdrawn.as_json(), SocialCancellation::new())
        .await
        .unwrap();
    assert_eq!(browse(muted()).await, json!([]));
    engine.shutdown().await.unwrap();
}

#[rstest]
#[tokio::test]
async fn discover_learning_is_account_local_and_only_reorders_on_acceptance(
    #[future(awt)] account: TestAccount,
) {
    let TestAccount {
        engine,
        session,
        signer,
        ..
    } = account;
    let now = Timestamp::now().as_secs();
    let writer = Keys::generate();
    let topic_writer = Keys::generate();
    let outside = Keys::generate();
    let tagged = |key: &Keys, time, hashtag, content| {
        EventBuilder::new(Kind::TextNote, content)
            .custom_created_at(Timestamp::from(time))
            .tag(Tag::parse(["t", hashtag]).unwrap())
            .finalize(key)
            .unwrap()
    };
    let example = tagged(&writer, now - 1200, "ceramics", "Clay");
    let related = tagged(
        &topic_writer,
        now - 1200,
        "ceramics",
        "A stoneware kiln diary",
    );
    let neutral = tagged(
        &outside,
        now - 2,
        "weather",
        "Morning clouds across the valley",
    );
    let neutral_likes = discover_likes(&neutral);
    for event in [
        [example.clone(), related.clone(), neutral.clone()].to_vec(),
        discover_likes(&example).to_vec(),
        discover_likes(&related).to_vec(),
        neutral_likes.to_vec(),
    ]
    .concat()
    {
        session
            .clone()
            .ingest_event(event.as_json(), SocialCancellation::new())
            .await
            .unwrap();
    }
    let window = session
        .clone()
        .open_feed(FeedSource::Discover, 3, SocialCancellation::new())
        .await
        .unwrap();
    let before = window.snapshot().unwrap();
    assert_eq!(before.posts[0].id, neutral.id.to_hex());
    let action = |session: Arc<SocialSession>, request: serde_json::Value| async move {
        session
            .action_json(request.to_string(), SocialCancellation::new())
            .await
            .unwrap()
    };
    action(
        session.clone(),
        serde_json::json!({
            "kind":"personalization_dwell", "event_id":example.id.to_hex(), "foreground_seconds":45
        }),
    )
    .await;
    let retained = wait_window(&window, |snapshot| {
        snapshot.info.pending.eligibility_changed
    })
    .await;
    assert_eq!(before.posts, retained.posts);
    window
        .clone()
        .jump_to_start(retained.revision)
        .await
        .unwrap();
    let learned = window.snapshot().unwrap();
    assert_eq!(learned.posts.last().unwrap().id, neutral.id.to_hex());
    action(
        session.clone(),
        serde_json::json!({
            "kind":"personalization_hide", "event_id":neutral.id.to_hex()
        }),
    )
    .await;
    let hidden = wait_window(&window, |snapshot| {
        snapshot
            .posts
            .iter()
            .all(|post| post.id != neutral.id.to_hex())
    })
    .await;
    window.clone().jump_to_start(hidden.revision).await.unwrap();
    assert!(
        window
            .snapshot()
            .unwrap()
            .posts
            .iter()
            .any(|post| post.id == related.id.to_hex())
    );
    window.close_window();
    let other = enable(&engine, &Arc::new(TestSigner(Keys::generate()))).await;
    other
        .clone()
        .ingest_event(neutral.as_json(), SocialCancellation::new())
        .await
        .unwrap();
    for event in &neutral_likes {
        other
            .clone()
            .ingest_event(event.as_json(), SocialCancellation::new())
            .await
            .unwrap();
    }
    let fresh = other
        .open_feed(FeedSource::Discover, 2, SocialCancellation::new())
        .await
        .unwrap();
    assert_eq!(fresh.snapshot().unwrap().posts[0].id, neutral.id.to_hex());
    fresh.close_window();
    let restored = enable(&engine, &signer).await;
    let hidden = restored
        .clone()
        .open_feed(FeedSource::Discover, 2, SocialCancellation::new())
        .await
        .unwrap();
    assert!(
        hidden
            .snapshot()
            .unwrap()
            .posts
            .iter()
            .all(|post| post.id != neutral.id.to_hex())
    );
    hidden.close_window();
    action(
        restored.clone(),
        serde_json::json!({"kind":"personalization_reset"}),
    )
    .await;
    action(
        restored.clone(),
        serde_json::json!({"kind":"personalization_enable","enabled":false}),
    )
    .await;
    let reset = restored
        .open_feed(FeedSource::Discover, 2, SocialCancellation::new())
        .await
        .unwrap();
    assert_eq!(reset.snapshot().unwrap().posts[0].id, neutral.id.to_hex());
    reset.close_window();
    engine.shutdown().await.unwrap();
}

#[rstest]
#[tokio::test]
async fn discover_limits_author_dominance_and_pages_without_reordering_the_ranked_head(
    #[future(awt)] account: TestAccount,
) {
    let TestAccount {
        engine, session, ..
    } = account;
    let now = Timestamp::now().as_secs();
    let prolific = Keys::generate();
    let outsider = Keys::generate();
    let community_owner = Keys::generate();
    let community = EventBuilder::new(Kind::from(34550), "")
        .tags([
            Tag::parse(["d", "woodworking"]).unwrap(),
            Tag::parse(["name", "Woodworking Studio"]).unwrap(),
        ])
        .finalize(&community_owner)
        .unwrap();
    let coordinate = community.coordinate().unwrap().to_string();
    let community_post = EventBuilder::new(
        Kind::Comment,
        "I built a workbench with traditional joinery.",
    )
    .custom_created_at(Timestamp::from(now - 50))
    .tags([
        Tag::parse(["A", &coordinate]).unwrap(),
        Tag::parse(["a", &coordinate]).unwrap(),
        Tag::parse(["K", "34550"]).unwrap(),
        Tag::parse(["k", "34550"]).unwrap(),
        Tag::parse(["t", "woodcraft"]).unwrap(),
    ])
    .finalize(&outsider)
    .unwrap();
    let mut candidates = vec![community, community_post.clone()];
    candidates.extend((0..20).map(|index| {
        note(
            &prolific,
            now - index - 1,
            &format!("Special offer promotional advertising message number {index}"),
        )
    }));
    for index in 0..10 {
        candidates.push(note(
            &Keys::generate(),
            now - 100 - index,
            &format!("A field discovery from expedition number {index}"),
        ));
    }
    let engagement = candidates
        .iter()
        .filter(|event| matches!(event.kind, Kind::TextNote | Kind::Comment))
        .flat_map(discover_likes)
        .collect::<Vec<_>>();
    candidates.extend(engagement);
    for event in &candidates {
        session
            .clone()
            .ingest_event(event.as_json(), SocialCancellation::new())
            .await
            .unwrap();
    }
    let discover = session
        .clone()
        .open_feed(FeedSource::Discover, 8, SocialCancellation::new())
        .await
        .unwrap();
    let head = discover.snapshot().unwrap();
    assert_eq!(head.posts.len(), 8);
    assert!(
        head.posts
            .iter()
            .filter(|post| post.author.public_key == prolific.public_key().to_hex())
            .count()
            <= 2
    );
    assert!(head.info.next_cached);
    discover.clone().load_next(head.revision).await.unwrap();
    let paged = discover.snapshot().unwrap();
    assert_eq!(&paged.posts[..8], head.posts.as_slice());
    let ids: std::collections::BTreeSet<_> = paged.posts.iter().map(|post| &post.id).collect();
    assert_eq!(ids.len(), paged.posts.len());
    assert_eq!(paged.posts.len(), 16);
    let older_distinct = paged.posts[8..]
        .iter()
        .filter(|post| post.author.public_key != prolific.public_key().to_hex())
        .count();
    assert!(older_distinct >= 3);

    let live = note(
        &Keys::generate(),
        now,
        "Building a telescope with salvaged optics",
    );
    session
        .clone()
        .ingest_event(live.as_json(), SocialCancellation::new())
        .await
        .unwrap();
    for event in discover_likes(&live) {
        session
            .clone()
            .ingest_event(event.as_json(), SocialCancellation::new())
            .await
            .unwrap();
    }
    let pending = wait_window(&discover, |snapshot| snapshot.info.pending.count == 1).await;
    assert_eq!(pending.posts, paged.posts);
    discover.close_window();

    let browsed = session
        .clone()
        .browse_json(r#"{"kind":"discover"}"#.into(), SocialCancellation::new())
        .await
        .unwrap();
    let suggestions: serde_json::Value = serde_json::from_str(&browsed).unwrap();
    assert!(
        suggestions["topics"]
            .as_array()
            .unwrap()
            .iter()
            .any(|topic| topic["hashtag"] == "woodcraft")
    );
    assert!(
        suggestions["communities"]
            .as_array()
            .unwrap()
            .iter()
            .any(|entry| entry["name"] == "Woodworking Studio")
    );
    let community_feed = session
        .open_feed(
            FeedSource::Community { coordinate },
            8,
            SocialCancellation::new(),
        )
        .await
        .unwrap();
    assert_eq!(
        community_feed.snapshot().unwrap().posts[0].id,
        community_post.id.to_hex()
    );
    community_feed.close_window();
    engine.shutdown().await.unwrap();
}

#[rstest]
#[tokio::test]
async fn discover_restores_ranked_pages_across_materialized_window_boundaries(
    #[future(awt)] account: TestAccount,
) {
    let TestAccount {
        engine,
        session,
        signer,
        ..
    } = account;
    let now = Timestamp::now().as_secs();
    let repeated = note(
        &signer.0,
        now - 10 * 86_400,
        "Notebook entry 0 about a glass exhibit",
    );
    session
        .clone()
        .ingest_event(repeated.as_json(), SocialCancellation::new())
        .await
        .unwrap();
    for index in 0..240 {
        let post = note(
            &signer.0,
            now - index * 120,
            &format!("Notebook entry {index} about a glass exhibit"),
        );
        session
            .clone()
            .ingest_event(post.as_json(), SocialCancellation::new())
            .await
            .unwrap();
    }
    let window = session
        .open_feed(FeedSource::Discover, 20, SocialCancellation::new())
        .await
        .unwrap();
    let head = window.snapshot().unwrap();
    let ids = |snapshot: &boop_social::WindowSnapshot| {
        snapshot
            .posts
            .iter()
            .map(|post| post.id.clone())
            .collect::<Vec<_>>()
    };
    let original = ids(&head);
    let mut snapshot = head;
    let mut visited: BTreeSet<_> = original.iter().cloned().collect();
    for _ in 0..14 {
        window.clone().load_next(snapshot.revision).await.unwrap();
        snapshot = window.snapshot().unwrap();
        let keys = ids(&snapshot);
        assert_eq!(keys.iter().collect::<BTreeSet<_>>().len(), keys.len());
        assert!(keys.len() <= 120);
        assert!(!keys.contains(&repeated.id.to_hex()));
        visited.extend(keys);
    }
    assert_eq!(visited.len(), 240);
    assert!(snapshot.info.previous_cached);
    while snapshot.info.previous_cached {
        window
            .clone()
            .load_previous(snapshot.revision)
            .await
            .unwrap();
        snapshot = window.snapshot().unwrap();
    }
    assert_eq!(&ids(&snapshot)[..original.len()], original.as_slice());
    window.close_window();
    engine.shutdown().await.unwrap();
}

#[rstest]
#[tokio::test]
async fn notification_relay_is_explicit_and_receives_addressed_activity(
    #[future(awt)] account: TestAccount,
) {
    let TestAccount {
        engine,
        session,
        signer,
        ..
    } = account;
    let author = Keys::generate();
    let mention = author
        .sign_event(UnsignedEvent::new(
            author.public_key(),
            Timestamp::now(),
            Kind::TextNote,
            [Tag::public_key(signer.0.public_key())],
            "incoming",
        ))
        .unwrap();
    let relay = TestRelay::run(History::Live(Arc::new(mention.clone())), Vec::new(), false).await;
    session
        .clone()
        .configure_relays(vec![write_relay(&relay.url)])
        .await
        .unwrap();
    let before = session.clone().notifications(10, None).await.unwrap();
    assert!(before.notifications.is_empty());
    session
        .clone()
        .configure_notification_relays(vec![relay.url.clone()])
        .await
        .unwrap();
    let page = tokio::time::timeout(Duration::from_secs(5), async {
        let mut revision = before.revision;
        loop {
            session
                .clone()
                .observe_notifications(revision, SocialCancellation::new())
                .await
                .unwrap();
            let page = session.clone().notifications(10, None).await.unwrap();
            if !page.notifications.is_empty() {
                break page;
            }
            revision = page.revision;
        }
    })
    .await
    .unwrap();
    assert_eq!(page.notifications[0].event_id, mention.id.to_hex());
    engine.shutdown().await.unwrap();
    relay.shutdown().await;
}

#[rstest]
#[tokio::test]
async fn large_follow_list_and_unfollow_update_the_inbox(#[future(awt)] account: TestAccount) {
    use boop_social::NotificationKind;
    use nostr::prelude::{EventBuilder, FinalizeEvent};

    let TestAccount {
        engine,
        session,
        signer,
        ..
    } = account;
    let author = Keys::generate();
    let now = Timestamp::now();
    let mut contacts: Vec<_> = (0..48)
        .map(|_| Tag::public_key(Keys::generate().public_key()))
        .collect();
    contacts.push(Tag::public_key(signer.0.public_key()));
    let follow = EventBuilder::new(Kind::ContactList, "")
        .custom_created_at(now)
        .tags(contacts)
        .finalize(&author)
        .unwrap();
    let unfollow = EventBuilder::new(Kind::ContactList, "")
        .custom_created_at(Timestamp::from_secs(now.as_secs() + 1))
        .finalize(&author)
        .unwrap();
    let before_follow = session.clone().notifications(10, None).await.unwrap();
    session
        .clone()
        .ingest_event(follow.as_json(), SocialCancellation::new())
        .await
        .unwrap();
    tokio::time::timeout(
        Duration::from_secs(3),
        session
            .clone()
            .observe_notifications(before_follow.revision, SocialCancellation::new()),
    )
    .await
    .unwrap()
    .unwrap();
    let inbox = session.clone().notifications(10, None).await.unwrap();
    assert!(matches!(&inbox.notifications[..], [item]
        if item.kind == NotificationKind::Follow && item.event_id == follow.id.to_hex()));
    session
        .clone()
        .ingest_event(unfollow.as_json(), SocialCancellation::new())
        .await
        .unwrap();
    let updated = tokio::time::timeout(
        Duration::from_secs(3),
        session
            .clone()
            .observe_notifications(inbox.revision, SocialCancellation::new()),
    )
    .await
    .unwrap()
    .unwrap();
    assert!(updated > inbox.revision);
    assert!(
        session
            .clone()
            .notifications(10, None)
            .await
            .unwrap()
            .notifications
            .is_empty()
    );
    engine.shutdown().await.unwrap();
}

#[rstest]
#[tokio::test]
async fn notification_resolution_fetches_an_uncached_old_parent_by_id(
    #[future(awt)] account: TestAccount,
) {
    let TestAccount {
        engine,
        session,
        signer,
        ..
    } = account;
    let viewer = signer.0.public_key();
    let old_parent = note(
        &signer.0,
        Timestamp::now().as_secs() - 45 * 86400,
        "old post",
    );
    let author = Keys::generate();
    let reply = author
        .sign_event(UnsignedEvent::new(
            author.public_key(),
            Timestamp::now(),
            Kind::TextNote,
            [Tag::public_key(viewer), Tag::event(old_parent.id)],
            "new reply to the old post",
        ))
        .unwrap();
    let mut relay = TestRelay::run(
        History::Eose,
        vec![reply.clone(), old_parent.clone()],
        false,
    )
    .await;
    assert!(
        session
            .clone()
            .cached_event_json(old_parent.id.to_hex())
            .await
            .unwrap()
            .is_none()
    );
    session
        .clone()
        .configure_relays(vec![write_relay(&relay.url)])
        .await
        .unwrap();
    session
        .clone()
        .configure_notification_relays(vec![relay.url.clone()])
        .await
        .unwrap();
    let page = tokio::time::timeout(Duration::from_secs(18), async {
        loop {
            let page = session.clone().notifications(10, None).await.unwrap();
            let has_reply = page
                .notifications
                .iter()
                .any(|notification| notification.event_id == reply.id.to_hex());
            let relay_covered = page
                .coverage
                .iter()
                .any(|coverage| coverage.state == CoverageState::Complete);
            if has_reply && relay_covered {
                break page;
            }
            session
                .clone()
                .observe_notifications(page.revision, SocialCancellation::new())
                .await
                .unwrap();
        }
    })
    .await;
    let page = match page {
        Ok(page) => page,
        Err(_) => {
            let requested_by_id = relay.saw_id_request(old_parent.id).await;
            panic!("reply was not resolved; target id requested={requested_by_id}");
        }
    };
    assert_eq!(
        page.notifications[0].kind,
        boop_social::NotificationKind::Reply
    );
    assert_eq!(page.resolution_pending, 0);
    assert!(!page.resolution_incomplete);
    assert!(
        page.coverage
            .iter()
            .any(|coverage| coverage.state == CoverageState::Complete)
    );
    assert!(relay.saw_id_request(old_parent.id).await);
    let covered_through = page.coverage[0].complete_through.unwrap();
    session
        .clone()
        .compact_public_cache(SocialCancellation::new())
        .await
        .unwrap();
    let compacted = session.clone().notifications(10, None).await.unwrap();
    assert_eq!(compacted.notifications[0].event_id, reply.id.to_hex());
    assert!(!compacted.resolution_incomplete);
    assert!(compacted.coverage[0].complete_through.unwrap() >= covered_through);
    engine.shutdown().await.unwrap();
    relay.shutdown().await;
}

#[rstest]
#[tokio::test]
async fn notification_history_covers_an_offline_burst_beyond_one_relay_page(
    #[future(awt)] account: TestAccount,
) {
    let TestAccount {
        engine,
        session,
        signer,
        ..
    } = account;
    let viewer = signer.0.public_key();
    let author = Keys::generate();
    let earliest = Timestamp::now().as_secs() - 14 * 86400;
    let target = note(&signer.0, earliest - 1, "The target was also uncached");
    let mut events = (0..140)
        .map(|index| {
            author
                .sign_event(UnsignedEvent::new(
                    author.public_key(),
                    Timestamp::from(earliest + index * 680),
                    Kind::TextNote,
                    [Tag::public_key(viewer), Tag::event(target.id)],
                    format!("Offline reply {index}"),
                ))
                .unwrap()
        })
        .collect::<Vec<_>>();
    let expected = events
        .iter()
        .map(|event| event.id.to_hex())
        .collect::<std::collections::BTreeSet<_>>();
    events.push(target);
    let relay = TestRelay::run(History::Eose, events, false).await;
    session
        .clone()
        .configure_relays(vec![write_relay(&relay.url)])
        .await
        .unwrap();
    session
        .clone()
        .configure_notification_relays(vec![relay.url.clone()])
        .await
        .unwrap();
    let page = tokio::time::timeout(Duration::from_secs(18), async {
        loop {
            let page = session.clone().notifications(100, None).await.unwrap();
            if page
                .coverage
                .iter()
                .any(|relay| relay.state == CoverageState::Complete)
            {
                break page;
            }
            session
                .clone()
                .observe_notifications(page.revision, SocialCancellation::new())
                .await
                .unwrap();
        }
    })
    .await
    .unwrap();
    assert!(!page.retention_limited);
    assert_eq!(page.notifications.len(), 100);
    let older = session
        .clone()
        .notifications(100, page.next_cursor)
        .await
        .unwrap();
    let actual = page
        .notifications
        .into_iter()
        .chain(older.notifications)
        .map(|item| {
            assert_eq!(item.kind, boop_social::NotificationKind::Reply);
            item.event_id
        })
        .collect::<std::collections::BTreeSet<_>>();
    assert_eq!(actual, expected);
    engine.shutdown().await.unwrap();
    relay.shutdown().await;
}

#[rstest]
#[tokio::test]
async fn active_windows_skip_unrelated_commits_and_observe_related_profiles(
    #[future(awt)] account: TestAccount,
) {
    let TestAccount {
        engine, session, ..
    } = account;
    let author = Keys::generate();
    let outsider = Keys::generate();
    let now = Timestamp::now().as_secs();
    for index in 0..30 {
        let event = note(&author, now - index, &format!("Window item {index}"));
        session
            .clone()
            .ingest_event(event.as_json(), SocialCancellation::new())
            .await
            .unwrap();
    }
    let mut windows = Vec::new();
    let mut cached_reads = Vec::new();
    for _ in 0..8 {
        let start = std::time::Instant::now();
        let window = session
            .clone()
            .open_feed(
                FeedSource::Profile {
                    public_key: author.public_key().to_hex(),
                },
                30,
                SocialCancellation::new(),
            )
            .await
            .unwrap();
        cached_reads.push(start.elapsed().as_millis());
        let snapshot = wait_window(&window, |snapshot| {
            snapshot.info.sync == WindowSync::Offline
        })
        .await;
        assert_eq!(snapshot.posts.len(), 30);
        windows.push((window, snapshot.revision));
    }
    let start = std::time::Instant::now();
    for index in 0..150 {
        let event = note(&outsider, now, &format!("Unrelated item {index}"));
        session
            .clone()
            .ingest_event(event.as_json(), SocialCancellation::new())
            .await
            .unwrap();
    }
    let burst = start.elapsed();
    let profile = author
        .sign_event(UnsignedEvent::new(
            author.public_key(),
            Timestamp::from(now),
            Kind::Metadata,
            [],
            r#"{"name":"Updated author"}"#,
        ))
        .unwrap();
    let start = std::time::Instant::now();
    session
        .clone()
        .ingest_event(profile.as_json(), SocialCancellation::new())
        .await
        .unwrap();
    for (window, revision) in windows {
        let snapshot = wait_window(&window, |snapshot| {
            snapshot
                .posts
                .iter()
                .all(|post| post.author.name.as_deref() == Some("Updated author"))
        })
        .await;
        assert_eq!(snapshot.revision.sequence, revision.sequence + 1);
        window.close_window();
    }
    cached_reads.sort_unstable();
    println!(
        "Eight 30-post windows: cold/warm cached reads {cached_reads:?} ms, 150 unrelated commits {} ms, related metadata visible in every window {} ms",
        burst.as_millis(),
        start.elapsed().as_millis()
    );
    engine.shutdown().await.unwrap();
}

#[rstest]
#[tokio::test]
async fn poll_creation_and_vote_use_the_declared_relay_and_update_presentation(
    #[future(awt)] account: TestAccount,
) {
    use boop_social::{PollChoice, PollDraft};
    let TestAccount {
        engine,
        session,
        signer,
        ..
    } = account;
    let relay = LocalRelay::builder().build();
    relay.run().await.unwrap();
    let url = relay.url().await.to_string();
    let ends_at = Timestamp::now().as_secs() + 120;
    session
        .clone()
        .publish_poll(
            "poll".into(),
            PollDraft {
                question: "Which option?".into(),
                choices: vec![
                    PollChoice {
                        id: "one".into(),
                        label: "First".into(),
                    },
                    PollChoice {
                        id: "two".into(),
                        label: "Second".into(),
                    },
                ],
                multiple: false,
                ends_at: Some(ends_at),
                relays: vec![url.clone()],
            },
            SocialCancellation::new(),
        )
        .await
        .unwrap();
    let poll = await_publication(&session, "poll", Duration::from_secs(10), |state| {
        state.state == PublicationState::Acknowledged && !state.local_cache_pending
    })
    .await
    .event_id
    .unwrap();
    let generic_relay = LocalRelay::builder().build();
    generic_relay.run().await.unwrap();
    session
        .clone()
        .configure_relays(vec![RelayConfig {
            url: generic_relay.url().await.to_string(),
            read: true,
            write: false,
            discovery: false,
        }])
        .await
        .unwrap();
    let relay_client = Client::new();
    relay_client.add_relay(url.as_str()).await.unwrap();
    relay_client
        .try_connect_relay(url.as_str(), Duration::from_secs(2))
        .await
        .unwrap();
    let poll_id = nostr::prelude::EventId::from_hex(&poll).unwrap();
    let remote_vote = EventBuilder::new(Kind::PollResponse, "")
        .tags([
            Tag::event(poll_id),
            Tag::parse(["response", "one"]).unwrap(),
        ])
        .finalize(&Keys::generate())
        .unwrap();
    relay_client
        .send_event(&remote_vote)
        .to([url.as_str()])
        .await
        .unwrap();
    let late_voter = Keys::generate();
    for i in 0..513 {
        let late_vote = EventBuilder::new(Kind::PollResponse, i.to_string())
            .tags([
                Tag::event(poll_id),
                Tag::parse(["response", "two"]).unwrap(),
            ])
            .custom_created_at(Timestamp::from(ends_at + 1))
            .finalize(&late_voter)
            .unwrap();
        session
            .clone()
            .ingest_event(late_vote.as_json(), SocialCancellation::new())
            .await
            .unwrap();
    }
    let window = session
        .clone()
        .open_feed(
            FeedSource::Profile {
                public_key: signer.0.public_key().to_hex(),
            },
            5,
            SocialCancellation::new(),
        )
        .await
        .unwrap();
    window
        .set_activity(boop_social::WindowActivity::Visible, vec![poll.clone()])
        .unwrap();
    session
        .clone()
        .vote_in_poll(
            "choice".into(),
            poll.clone(),
            vec!["two".into()],
            SocialCancellation::new(),
        )
        .await
        .unwrap();
    let snapshot = wait_window(&window, |snapshot| {
        snapshot
            .posts
            .first()
            .and_then(|post| post.poll.as_ref())
            .is_some_and(|poll| poll.choices[1].selected && poll.choices[0].known_votes == 1)
    })
    .await;
    let result = snapshot.posts[0].poll.as_ref().unwrap();
    assert_eq!(result.choices[0].known_votes, 1);
    assert_eq!(result.choices[1].known_votes, 1);
    assert!(!result.scan_limited);
    let no_route = EventBuilder::new(Kind::Poll, "No admitted relay")
        .tags([
            Tag::parse(["option", "one", "First"]).unwrap(),
            Tag::parse(["option", "two", "Second"]).unwrap(),
        ])
        .finalize(&signer.0)
        .unwrap();
    session
        .clone()
        .ingest_event(no_route.as_json(), SocialCancellation::new())
        .await
        .unwrap();
    assert!(matches!(
        session
            .clone()
            .vote_in_poll(
                "no-route".into(),
                no_route.id.to_hex(),
                vec!["one".into()],
                SocialCancellation::new(),
            )
            .await,
        Err(SocialError::UnsafeRelay)
    ));
    session
        .clone()
        .set_moderation_settings(boop_social::ModerationSettings {
            hidden_events: vec![snapshot.posts[0].id.clone()],
            ..Default::default()
        })
        .await
        .unwrap();
    assert!(matches!(
        session
            .clone()
            .vote_in_poll(
                "hidden-poll".into(),
                snapshot.posts[0].id.clone(),
                vec!["one".into()],
                SocialCancellation::new(),
            )
            .await,
        Err(SocialError::ContentUnavailable)
    ));
    session
        .clone()
        .vote_in_poll(
            "choice".into(),
            poll,
            vec!["two".into()],
            SocialCancellation::new(),
        )
        .await
        .unwrap();
    engine.shutdown().await.unwrap();
}

#[rstest]
#[tokio::test]
async fn editor_publishes_a_restored_poll_and_article_using_draft_revisions(
    #[future(awt)] account: TestAccount,
) {
    use serde_json::{Value, json};
    let TestAccount {
        engine, session, ..
    } = account;
    let mut relay = TestRelay::run(History::Eose, vec![], false).await;
    session
        .clone()
        .configure_relays(vec![write_relay(&relay.url)])
        .await
        .unwrap();
    let action = |request: Value| {
        session
            .clone()
            .action_json(request.to_string(), SocialCancellation::new())
    };
    session
        .clone()
        .set_moderation_settings(boop_social::ModerationSettings {
            sensitive_media: boop_social::SensitiveMediaPolicy::Warn,
            ..Default::default()
        })
        .await
        .unwrap();
    let image = json!({
        "url": "https://images.example.org/route.jpg", "mime_type": "image/jpeg",
        "sha256": "a".repeat(64), "size": 2432, "width": 320, "height": 240, "alt": "Map", "spoiler": true
    });
    let poll = json!({ "Poll": { "poll": {
        "question": "Which route?",
        "title": "A day outside", "summary": "The first walk",
        "attachments": [image], "sensitive": true,
        "hashtags": ["outdoors"],
        "choices": [{"id":"one","label":"First"},{"id":"two","label":"Second"}],
        "multiple": false,
        "ends_at": Timestamp::now().as_secs() + 120,
    }}});
    let article = json!({ "Article": { "article": {
        "identifier":"public-article",
        "title":"A day outside",
        "summary":"The first walk",
        "text":"# The trail",
        "attachments": [image], "sensitive": true,
        "hashtags": ["outdoors"],
    }}});
    let mut ids = Vec::new();
    for (content, kind) in [(poll, 1068), (article, 30023)] {
        let draft: Value = serde_json::from_str(
            &action(json!({"kind":"create_draft","content":content}))
                .await
                .unwrap(),
        )
        .unwrap();
        assert_eq!(draft["revision"], "1");
        assert_eq!(draft["content"], content);
        let id = draft["id"].as_str().unwrap();
        ids.push(id.to_owned());
        assert!(matches!(
            action(json!({"kind":"update_draft","id":id,"revision":"2","content":content})).await,
            Err(SocialError::DraftConflict)
        ));
        let queued: Value = serde_json::from_str(
            &action(json!({"kind":"publish_draft","id":id,"revision":"1"}))
                .await
                .unwrap(),
        )
        .unwrap();
        let published = relay.next_published().await;
        assert_eq!(published.kind.as_u16(), kind);
        assert!(
            published
                .content
                .contains("https://images.example.org/route.jpg")
        );
        assert!(
            published.tags.iter().any(|tag| tag.kind() == "imeta"
                && tag.as_slice().iter().any(|value| value == "spoiler 1"))
        );
        for key in ["title", "summary", "imeta", "t", "content-warning"] {
            assert!(published.tags.iter().any(|tag| tag.kind() == key), "{key}");
        }
        let token = queued["token"].as_str().unwrap();
        let receipt = await_publication(&session, token, Duration::from_secs(10), |status| {
            status.state == PublicationState::Acknowledged && !status.local_cache_pending
        })
        .await;
        assert_eq!(receipt.event_id.unwrap(), published.id.to_hex());
        let window = session
            .clone()
            .open_thread(
                boop_social::ContentTarget::Event {
                    id: published.id.to_hex(),
                },
                5,
                SocialCancellation::new(),
            )
            .await
            .unwrap();
        let snapshot = window.snapshot().unwrap();
        let post = snapshot
            .posts
            .iter()
            .find(|post| post.id == published.id.to_hex())
            .unwrap();
        assert_eq!(post.visibility, boop_social::PostVisibility::Sensitive);
        assert_eq!(post.title.as_deref(), Some("A day outside"));
        assert_eq!(post.summary.as_deref(), Some("The first walk"));
        assert_eq!(post.topics, ["outdoors"]);
        assert_eq!(post.attachments.len(), 1);
        assert!(post.attachments[0].spoiler);
        assert_eq!(post.poll.is_some(), kind == 1068);
        window.close_window();
    }
    let drafts: Vec<Value> =
        serde_json::from_str(&action(json!({"kind":"drafts"})).await.unwrap()).unwrap();
    assert_eq!(drafts.len(), 2);
    assert!(
        drafts
            .iter()
            .all(|item| item.get("content").is_none() && item["published_event"].is_string())
    );
    assert!(
        drafts
            .iter()
            .any(|item| item["kind"] == "article" && item["preview"] == "A day outside")
    );
    assert!(
        drafts
            .iter()
            .any(|item| item["kind"] == "poll" && item["preview"] == "Which route?")
    );
    assert!(
        drafts
            .iter()
            .all(|draft| ids.contains(&draft["id"].as_str().unwrap().to_owned()))
    );
    let outbox: Vec<Value> =
        serde_json::from_str(&action(json!({"kind":"publications"})).await.unwrap()).unwrap();
    assert_eq!(outbox.len(), 2);
    engine.shutdown().await.unwrap();
    relay.shutdown().await;
}

#[rstest]
#[tokio::test]
async fn unlike_withdraws_only_ones_own_like_and_a_relike_survives(
    #[future(awt)] account: TestAccount,
) {
    let TestAccount {
        session, signer, ..
    } = account;
    let author = Keys::generate();
    let event = note(&author, Timestamp::now().as_secs(), "like target");
    let other_like = discover_reaction(&author, &event, "+");
    let own_emoji = discover_reaction(&signer.0, &event, "🔥");
    for item in [&event, &other_like, &own_emoji] {
        session
            .clone()
            .ingest_event(item.as_json(), SocialCancellation::new())
            .await
            .unwrap();
    }
    let relay = TestRelay::run(History::Eose, Vec::new(), false).await;
    let mut read_only = write_relay(relay.url.clone());
    read_only.write = false;
    session
        .clone()
        .configure_relays(vec![read_only])
        .await
        .unwrap();
    let request = serde_json::json!({
        "kind": "set_like",
        "target": { "Event": { "id": event.id.to_hex() } },
        "token": "like",
        "liked": true,
        "previous": null,
    });
    let unavailable = session
        .clone()
        .action_json(request.to_string(), SocialCancellation::new())
        .await;
    assert!(
        matches!(unavailable, Err(SocialError::NoWriteRelays)),
        "{unavailable:?}"
    );
    session
        .clone()
        .configure_relays(vec![write_relay(relay.url.clone())])
        .await
        .unwrap();

    let set_like = |token: &'static str, liked, previous: Option<&'static str>| {
        let session = Arc::clone(&session);
        let id = event.id.to_hex();
        async move {
            session
                .clone()
                .action_json(
                    serde_json::json!({
                        "kind": "set_like",
                        "target": { "Event": { "id": id } },
                        "token": token,
                        "liked": liked,
                        "previous": previous,
                    })
                    .to_string(),
                    SocialCancellation::new(),
                )
                .await
                .unwrap();
            let receipt = await_publication(&session, token, Duration::from_secs(8), |receipt| {
                receipt.state == PublicationState::Acknowledged && !receipt.local_cache_pending
            })
            .await;
            Event::from_json(
                session
                    .cached_event_json(receipt.event_id.unwrap())
                    .await
                    .unwrap()
                    .unwrap(),
            )
            .unwrap()
        }
    };
    let like = set_like("like", true, None).await;
    assert_eq!(like.kind, Kind::Reaction);
    assert_eq!(like.content, "+");
    let deletion = set_like("unlike", false, Some("like")).await;
    assert_eq!(deletion.kind, Kind::EventDeletion);
    assert_eq!(deletion.pubkey, signer.0.public_key());
    assert_eq!(deletion.tags.event_ids().collect::<Vec<_>>(), [like.id]);
    deletion.verify().unwrap();

    let read_likes = || {
        session.clone().engagement_details(
            boop_social::ContentTarget::Event {
                id: event.id.to_hex(),
            },
            boop_social::EngagementDetailKind::Likes,
            10,
            false,
            SocialCancellation::new(),
        )
    };
    let after_removal = read_likes().await.unwrap();
    assert_eq!(after_removal.entries.len(), 1);
    assert_eq!(after_removal.entries[0].event_id, other_like.id.to_hex());

    let relike = set_like("relike", true, Some("unlike")).await;
    assert_ne!(like.id, relike.id);
    let after_relike = read_likes().await.unwrap();
    assert_eq!(after_relike.entries.len(), 2);
    assert!(
        after_relike
            .entries
            .iter()
            .any(|entry| entry.event_id == relike.id.to_hex())
    );
    let other_device = discover_reaction(&signer.0, &event, "");
    session
        .clone()
        .ingest_event(other_device.as_json(), SocialCancellation::new())
        .await
        .unwrap();
    let deletion = set_like("unlike-existing", false, None).await;
    assert_eq!(
        deletion.tags.event_ids().collect::<BTreeSet<_>>(),
        BTreeSet::from([relike.id, other_device.id])
    );
    let remaining = read_likes().await.unwrap();
    assert_eq!(remaining.entries.len(), 1);
    assert_eq!(remaining.entries[0].event_id, other_like.id.to_hex());
}

#[rstest]
#[tokio::test]
async fn report_is_confirmed_bound_to_author_and_idempotent_after_cache_reset(
    #[future(awt)] account: TestAccount,
) {
    use boop_social::{ReportReason, ReportRequest};
    let TestAccount {
        engine,
        session,
        signer,
        ..
    } = account;
    let author = Keys::generate();
    let event = note(&author, Timestamp::now().as_secs(), "reported event");
    session
        .clone()
        .ingest_event(event.as_json(), SocialCancellation::new())
        .await
        .unwrap();
    let relay = TestRelay::run(History::Eose, Vec::new(), false).await;
    let url = relay.url.clone();
    session
        .clone()
        .configure_relays(vec![write_relay(url)])
        .await
        .unwrap();
    let request = |confirmed, author| ReportRequest {
        author,
        confirmed,
        event_id: Some(event.id.to_hex()),
        reason: ReportReason::Spam,
        details: "Example details".into(),
    };
    let token = "report".to_owned();
    for (confirmed, reporter_target) in [
        (false, author.public_key()),
        (true, Keys::generate().public_key()),
    ] {
        assert!(
            session
                .clone()
                .submit_report(
                    token.clone(),
                    request(confirmed, reporter_target.to_hex()),
                    SocialCancellation::new(),
                )
                .await
                .is_err()
        );
    }
    session
        .clone()
        .submit_report(
            token.clone(),
            request(true, author.public_key().to_hex()),
            SocialCancellation::new(),
        )
        .await
        .unwrap();
    let acknowledged = await_publication(&session, &token, Duration::from_secs(8), |publication| {
        publication.state == PublicationState::Acknowledged && !publication.local_cache_pending
    })
    .await;
    let json = session
        .clone()
        .cached_event_json(acknowledged.event_id.clone().unwrap())
        .await
        .unwrap()
        .unwrap();
    let report = Event::from_json(json).unwrap();
    assert_eq!(report.kind.as_u16(), 1984);
    assert_eq!(report.pubkey, signer.0.public_key());
    report.verify().unwrap();
    assert_eq!(
        report.tags[0].as_slice(),
        ["p", &author.public_key().to_hex()]
    );
    assert_eq!(report.tags[1].as_slice(), ["e", &event.id.to_hex(), "spam"]);

    session
        .clone()
        .action_json(
            serde_json::json!({
                "kind": "report",
                "token": "profile-report",
                "author": author.public_key().to_hex(),
                "event_id": null,
                "reason": "impersonation",
                "details": "",
                "confirmed": true,
            })
            .to_string(),
            SocialCancellation::new(),
        )
        .await
        .unwrap();
    let profile_receipt = await_publication(
        &session,
        "profile-report",
        Duration::from_secs(8),
        |publication| {
            publication.state == PublicationState::Acknowledged && !publication.local_cache_pending
        },
    )
    .await;
    let profile_report = Event::from_json(
        session
            .clone()
            .cached_event_json(profile_receipt.event_id.unwrap())
            .await
            .unwrap()
            .unwrap(),
    )
    .unwrap();
    assert_eq!(profile_report.kind.as_u16(), 1984);
    assert_eq!(profile_report.pubkey, signer.0.public_key());
    profile_report.verify().unwrap();
    assert_eq!(profile_report.tags.len(), 1);
    assert_eq!(
        profile_report.tags[0].as_slice(),
        ["p", &author.public_key().to_hex(), "impersonation"]
    );
    assert!(profile_report.content.is_empty());

    session.clone().reset_cache().await.unwrap();
    let repeat = session
        .submit_report(
            token,
            request(true, author.public_key().to_hex()),
            SocialCancellation::new(),
        )
        .await
        .unwrap();
    assert_eq!(repeat.event_id, acknowledged.event_id);
    engine.shutdown().await.unwrap();
    relay.shutdown().await;
}

#[rstest]
#[tokio::test]
async fn a_graph_expiration_updates_an_open_profile_window(#[future(awt)] account: TestAccount) {
    use boop_social::ModerationSettings;
    use nostr::prelude::{EventBuilder, FinalizeEvent};

    let TestAccount {
        engine,
        session,
        signer,
        ..
    } = account;
    let direct = Keys::generate();
    let indirect = Keys::generate();
    let now = Timestamp::now();
    let follow = EventBuilder::new(Kind::ContactList, "")
        .tag(Tag::public_key(direct.public_key()))
        .finalize(&signer.0)
        .unwrap();
    let expiring = EventBuilder::new(Kind::ContactList, "")
        .tags([
            Tag::public_key(indirect.public_key()),
            Tag::parse(["expiration", &(now.as_secs() + 3).to_string()]).unwrap(),
        ])
        .finalize(&direct)
        .unwrap();
    let post = note(&indirect, now.as_secs(), "Two hops away");
    for event in [follow, expiring, post.clone()] {
        session
            .clone()
            .ingest_event(event.as_json(), SocialCancellation::new())
            .await
            .unwrap();
    }
    session
        .clone()
        .set_moderation_settings(ModerationSettings {
            max_social_distance: Some(2),
            ..Default::default()
        })
        .await
        .unwrap();
    let window = session
        .clone()
        .open_feed(
            FeedSource::Profile {
                public_key: indirect.public_key().to_hex(),
            },
            10,
            SocialCancellation::new(),
        )
        .await
        .unwrap();
    let initial = window.snapshot().unwrap();
    assert!(matches!(&initial.posts[..], [item] if item.id == post.id.to_hex()));
    tokio::time::timeout(Duration::from_secs(7), async {
        let mut snapshot = initial;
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
    engine.shutdown().await.unwrap();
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
    let changed = wait_window(&window, |snapshot| {
        snapshot.posts.first().is_some_and(|post| {
            post.id == alice_note.id.to_hex() && post.relationship.follows == Some(false)
        })
    })
    .await;
    window
        .clone()
        .jump_to_start(changed.revision)
        .await
        .unwrap();
    assert_eq!(window.snapshot().unwrap().posts[0].id, bob_note.id.to_hex());
    window.close_window();
    engine.shutdown().await.unwrap();
}

#[rstest]
#[tokio::test]
async fn follow_list_edges_beyond_128_are_used_and_budget_is_reported(
    #[future(awt)] account: TestAccount,
) {
    let TestAccount {
        engine,
        session,
        signer,
        ..
    } = account;
    let mut follows: Vec<_> = (0..4096).map(|_| Keys::generate()).collect();
    follows.sort_unstable_by_key(Keys::public_key);
    let timestamp = Timestamp::now().as_secs() - 10;
    let follow = signer
        .0
        .sign_event(UnsignedEvent::new(
            signer.0.public_key(),
            Timestamp::from(timestamp),
            Kind::ContactList,
            follows.iter().map(|key| Tag::public_key(key.public_key())),
            "",
        ))
        .unwrap();
    assert!(follow.as_json().len() > 64 * 1024);
    let tail_note = note(follows.last().unwrap(), timestamp, "Beyond the old cap");
    let relay = TestRelay::run(History::Eose, vec![follow, tail_note.clone()], false).await;
    session
        .clone()
        .configure_relays(vec![write_relay(&relay.url)])
        .await
        .unwrap();
    let report = session
        .clone()
        .synchronize(
            SyncQuery {
                kinds: vec![Kind::ContactList.as_u16()],
                ..query(&signer.0, timestamp, timestamp)
            },
            SocialCancellation::new(),
        )
        .await
        .unwrap();
    assert!(
        report
            .iter()
            .any(|coverage| coverage.state == CoverageState::Complete && coverage.received == 1)
    );

    let graph = session
        .clone()
        .graph_connections(
            signer.public_key().await.unwrap(),
            boop_social::GraphDirection::Following,
            128,
            None,
            SocialCancellation::new(),
        )
        .await
        .unwrap();
    assert_eq!(graph.public_keys.len(), 128);
    assert!(graph.limited);
    let next = session
        .clone()
        .graph_connections(
            signer.public_key().await.unwrap(),
            boop_social::GraphDirection::Following,
            128,
            graph.next_cursor,
            SocialCancellation::new(),
        )
        .await
        .unwrap();
    assert_eq!(next.public_keys.len(), 128);
    assert!(next.public_keys[0] > graph.public_keys[127]);
    let second_degree = Keys::generate().public_key();
    for followee in [follows.first().unwrap(), follows.last().unwrap()] {
        let contacts = EventBuilder::new(Kind::ContactList, "")
            .tag(Tag::public_key(second_degree))
            .finalize(followee)
            .unwrap();
        session
            .clone()
            .ingest_event(contacts.as_json(), SocialCancellation::new())
            .await
            .unwrap();
    }
    let mut expected_shared = vec![
        follows.first().unwrap().public_key().to_hex(),
        follows.last().unwrap().public_key().to_hex(),
    ];
    expected_shared.sort_unstable();
    let shared = session
        .clone()
        .graph_connections(
            second_degree.to_hex(),
            boop_social::GraphDirection::Shared,
            10,
            None,
            SocialCancellation::new(),
        )
        .await
        .unwrap();
    assert_eq!(shared.public_keys, expected_shared);
    assert_eq!(shared.observed_total, 2);
    let profile = session
        .clone()
        .profile(
            follows.last().unwrap().public_key().to_hex(),
            boop_social::ProfileLookup::CacheOnly,
            SocialCancellation::new(),
        )
        .await
        .unwrap();
    assert_eq!(profile.relationship.following_count, 1);
    assert_eq!(profile.relationship.followers_count, 1);
    let discovery = session
        .clone()
        .discover_candidates(SocialCancellation::new())
        .await
        .unwrap();
    assert!(!discovery.frontier_truncated);
    assert!(!discovery.coverage_complete);
    assert!(discovery.candidates.iter().any(|candidate| {
        candidate.public_key == second_degree.to_hex() && candidate.followed_by_connections == 2
    }));
    let relationship = session
        .clone()
        .graph_relationship(
            follows.last().unwrap().public_key().to_hex(),
            SocialCancellation::new(),
        )
        .await
        .unwrap();
    assert_eq!(relationship.follows, Some(true));
    assert!(!relationship.frontier_truncated);
    assert!(!relationship.distance_coverage_complete);

    let window = session
        .clone()
        .open_feed(FeedSource::Following, 10, SocialCancellation::new())
        .await
        .unwrap();
    let snapshot = wait_window_for(&window, Duration::from_secs(30), |snapshot| {
        snapshot
            .posts
            .iter()
            .any(|post| post.id == tail_note.id.to_hex())
    })
    .await;
    assert!(
        snapshot
            .posts
            .iter()
            .any(|post| post.id == tail_note.id.to_hex())
    );
    window.close_window();
    engine.shutdown().await.unwrap();
    relay.shutdown().await;
}

#[rstest]
#[tokio::test]
async fn discover_uses_graph_as_a_signal_without_requiring_second_degree_edges(
    #[future(awt)] account: TestAccount,
) {
    let TestAccount {
        engine,
        session,
        signer,
        ..
    } = account;
    let alice = Keys::generate();
    let bob = Keys::generate();
    let popular = Keys::generate();
    let recent = Keys::generate();
    let outsider = Keys::generate();
    let time = Timestamp::now().as_secs() - 12;
    let list = |author: &Keys, kind, keys: &[&Keys], offset| {
        author
            .sign_event(UnsignedEvent::new(
                author.public_key(),
                Timestamp::from(time + offset),
                kind,
                keys.iter().map(|key| Tag::public_key(key.public_key())),
                "",
            ))
            .unwrap()
    };
    let popular_note = note(&popular, time, "popular");
    let recent_note = note(&recent, time + 1, "recent");
    let outsider_note = note(&outsider, time + 2, "out of scope");
    let direct_note = note(&alice, time + 3, "from a direct follow");
    for event in [
        list(&signer.0, Kind::ContactList, &[&alice, &bob], 0),
        list(&alice, Kind::ContactList, &[&popular, &recent], 0),
        list(&bob, Kind::ContactList, &[&popular], 0),
        popular_note.clone(),
        recent_note.clone(),
        outsider_note.clone(),
        direct_note.clone(),
    ]
    .into_iter()
    .chain(discover_likes(&outsider_note))
    {
        session
            .clone()
            .ingest_event(event.as_json(), SocialCancellation::new())
            .await
            .unwrap();
    }
    let candidates = session
        .clone()
        .discover_candidates(SocialCancellation::new())
        .await
        .unwrap();
    assert!(!candidates.frontier_truncated);
    assert_eq!(
        candidates
            .candidates
            .iter()
            .map(|candidate| (
                candidate.public_key.clone(),
                candidate.followed_by_connections
            ))
            .collect::<Vec<_>>(),
        [
            (popular.public_key().to_hex(), 2),
            (recent.public_key().to_hex(), 1)
        ]
    );
    let window = session
        .clone()
        .open_feed(FeedSource::Discover, 8, SocialCancellation::new())
        .await
        .unwrap();
    let before = window.snapshot().unwrap();
    assert_eq!(
        before
            .posts
            .iter()
            .map(|post| post.id.clone())
            .collect::<BTreeSet<_>>(),
        BTreeSet::from([direct_note.id.to_hex(), outsider_note.id.to_hex()])
    );
    for reaction in discover_likes(&recent_note) {
        session
            .clone()
            .ingest_event(reaction.as_json(), SocialCancellation::new())
            .await
            .unwrap();
    }
    let available = wait_window(&window, |snapshot| {
        snapshot.info.pending.eligibility_changed
    })
    .await;
    window
        .clone()
        .jump_to_start(available.revision)
        .await
        .unwrap();
    let admitted = window.snapshot().unwrap();
    assert!(
        admitted
            .posts
            .iter()
            .any(|post| post.id == recent_note.id.to_hex())
    );
    let mute = list(&signer.0, Kind::MuteList, &[&popular], 2);
    session
        .clone()
        .ingest_event(mute.as_json(), SocialCancellation::new())
        .await
        .unwrap();
    let relationship = session
        .clone()
        .graph_relationship(popular.public_key().to_hex(), SocialCancellation::new())
        .await
        .unwrap();
    assert_eq!(relationship.publicly_muted, Some(true));
    assert_eq!(relationship.distance, Some(2));
    let replacement = list(&alice, Kind::ContactList, &[&popular], 3);
    session
        .clone()
        .ingest_event(replacement.as_json(), SocialCancellation::new())
        .await
        .unwrap();
    assert!(
        session
            .clone()
            .discover_candidates(SocialCancellation::new())
            .await
            .unwrap()
            .candidates
            .is_empty()
    );
    let unfollow = list(&signer.0, Kind::ContactList, &[&bob], 4);
    session
        .clone()
        .ingest_event(unfollow.as_json(), SocialCancellation::new())
        .await
        .unwrap();
    let before_jump = wait_window(&window, |snapshot| snapshot.posts.len() == 2).await;
    assert!(
        before_jump
            .posts
            .iter()
            .all(|post| post.id != direct_note.id.to_hex())
    );
    window
        .clone()
        .jump_to_start(before_jump.revision)
        .await
        .unwrap();
    assert_eq!(
        window
            .snapshot()
            .unwrap()
            .posts
            .iter()
            .map(|post| post.id.clone())
            .collect::<BTreeSet<_>>(),
        BTreeSet::from([recent_note.id.to_hex(), outsider_note.id.to_hex()])
    );
    let known = session
        .clone()
        .graph_connections(
            recent.public_key().to_hex(),
            boop_social::GraphDirection::Followers,
            10,
            None,
            SocialCancellation::new(),
        )
        .await
        .unwrap();
    assert!(known.public_keys.is_empty());
    window.close_window();

    let reopened = enable(&engine, &signer).await;
    assert!(
        reopened
            .clone()
            .discover_candidates(SocialCancellation::new())
            .await
            .unwrap()
            .candidates
            .is_empty()
    );
    let alice_key = alice.public_key().to_hex();
    let relationship = reopened
        .clone()
        .graph_relationship(alice_key.clone(), SocialCancellation::new())
        .await
        .unwrap();
    assert_eq!(relationship.follows, Some(false));
    assert_eq!(relationship.distance, None);
    let withdrawal = alice
        .sign_event(UnsignedEvent::new(
            alice.public_key(),
            Timestamp::from(time + 4),
            Kind::EventDeletion,
            [Tag::event(replacement.id)],
            "",
        ))
        .unwrap();
    reopened
        .clone()
        .ingest_event(withdrawal.as_json(), SocialCancellation::new())
        .await
        .unwrap();
    let alice_follows = reopened
        .clone()
        .graph_connections(
            alice_key.clone(),
            boop_social::GraphDirection::Following,
            10,
            None,
            SocialCancellation::new(),
        )
        .await
        .unwrap();
    assert!(alice_follows.public_keys.is_empty());
    reopened.clone().reset_cache().await.unwrap();
    let reset = reopened
        .graph_relationship(alice_key, SocialCancellation::new())
        .await
        .unwrap();
    assert_eq!(reset.distance, None);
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
    let new = note(&author, second - 1, "late update with an older timestamp");
    for _ in 0..2 {
        session
            .clone()
            .ingest_event(new.as_json(), SocialCancellation::new())
            .await
            .unwrap();
    }
    let updated = window
        .observe(pinned.revision, SocialCancellation::new())
        .await
        .unwrap();
    assert!(matches!(updated, WindowUpdate::Delta { delta } if
        delta.upserted.is_empty() && delta.order.is_none()
            && delta.info.as_ref().is_some_and(|info| info.pending.count == 1
                && !info.previous_cached && info.anchor.as_deref() == Some(&ids[2]))));
    session
        .clone()
        .set_moderation_settings(boop_social::ModerationSettings {
            muted_words: vec!["withdrawnphrase".into()],
            ..Default::default()
        })
        .await
        .unwrap();
    session
        .clone()
        .ingest_event(
            note(&author, second + 1, "withdrawnphrase").as_json(),
            SocialCancellation::new(),
        )
        .await
        .unwrap();
    session
        .clone()
        .compact_public_cache(SocialCancellation::new())
        .await
        .unwrap();
    let compacted = wait_window(&window, |snapshot| snapshot.info.pending.count == 1).await;
    assert_eq!(
        compacted
            .posts
            .iter()
            .map(|post| &post.id)
            .collect::<Vec<_>>(),
        ids[..5].iter().collect::<Vec<_>>()
    );
    let reactor = Keys::generate();
    let reaction = EventBuilder::new(Kind::Reaction, "+")
        .tag(Tag::event(
            nostr::prelude::EventId::from_hex(&ids[2]).unwrap(),
        ))
        .finalize(&reactor)
        .unwrap();
    session
        .clone()
        .ingest_event(reaction.as_json(), SocialCancellation::new())
        .await
        .unwrap();
    let reacted = wait_window(&window, |snapshot| {
        snapshot.posts[2].engagement.reactions.len() == 1
    })
    .await;
    assert_eq!(reacted.info.pending.count, 1);
    assert_eq!(reacted.posts[2].id, ids[2]);
    let details = session
        .clone()
        .engagement_details(
            boop_social::ContentTarget::Event { id: ids[2].clone() },
            boop_social::EngagementDetailKind::Reactions,
            10,
            false,
            SocialCancellation::new(),
        )
        .await
        .unwrap();
    assert_eq!(details.entries.len(), 1);
    assert_eq!(details.entries[0].event_id, reaction.id.to_hex());
    let target_id = nostr::prelude::EventId::from_hex(&ids[2]).unwrap();
    let other = Keys::generate();
    for (actor, content) in [(&reactor, "❤"), (&other, "🔥"), (&other, "-")] {
        let event = EventBuilder::new(Kind::Reaction, content)
            .tag(Tag::event(target_id))
            .finalize(actor)
            .unwrap();
        session
            .clone()
            .ingest_event(event.as_json(), SocialCancellation::new())
            .await
            .unwrap();
    }
    let likes = session
        .clone()
        .engagement_details(
            boop_social::ContentTarget::Event { id: ids[2].clone() },
            boop_social::EngagementDetailKind::Likes,
            10,
            false,
            SocialCancellation::new(),
        )
        .await
        .unwrap();
    assert_eq!(likes.entries.len(), 1);
    assert_eq!(likes.entries[0].author, reactor.public_key().to_hex());
    assert_eq!(likes.entries[0].reaction.as_ref().unwrap().text, "❤️");
    for _ in 0..7 {
        window
            .clone()
            .load_next(window.snapshot().unwrap().revision)
            .await
            .unwrap();
    }
    let last = window.snapshot().unwrap();
    assert_eq!(
        last.posts.iter().map(|post| &post.id).collect::<Vec<_>>(),
        ids.iter().collect::<Vec<_>>()
    );
    assert!(!last.info.next_cached);
    assert_eq!(last.info.pending.count, 1);
    assert!(
        matches!(window.observe(pinned.revision, SocialCancellation::new()).await.unwrap(),
        WindowUpdate::Snapshot { snapshot } if snapshot.revision == last.revision)
    );
    let navigation = window.clone().jump_to_start(last.revision).await.unwrap();
    assert_eq!(navigation.target, Some(new.id.to_hex()));
    assert_eq!(window.snapshot().unwrap().posts[0].id, new.id.to_hex());
    let concurrent = note(&author, second, "arrival after acceptance");
    session
        .clone()
        .ingest_event(concurrent.as_json(), SocialCancellation::new())
        .await
        .unwrap();
    let after = wait_window(&window, |snapshot| snapshot.info.pending.count == 1).await;
    assert_eq!(after.posts[0].id, new.id.to_hex());
    assert_eq!(
        window.clone().jump_to_start(last.revision).await.unwrap(),
        navigation
    );
    assert_eq!(window.snapshot().unwrap().info.pending.count, 1);
    let racing = note(&author, second + 2, "commit races the next acceptance");
    let (navigation, committed) = tokio::join!(
        window.clone().jump_to_start(after.revision),
        session
            .clone()
            .ingest_event(racing.as_json(), SocialCancellation::new()),
    );
    let navigation = navigation.unwrap();
    committed.unwrap();
    let racing_id = racing.id.to_hex();
    let settled = wait_window(&window, |snapshot| {
        snapshot.posts.iter().any(|post| post.id == racing_id)
            || (snapshot.revision.sequence > navigation.revision.sequence
                && snapshot.info.pending.count == 1)
    })
    .await;
    if settled.info.pending.count == 1 {
        let shown = window
            .clone()
            .jump_to_start(settled.revision)
            .await
            .unwrap();
        assert_eq!(shown.target, Some(racing_id));
    }
    session.invalidate();
    assert!(matches!(window.snapshot(), Err(SocialError::Closed)));
    engine.shutdown().await.unwrap();
}

#[rstest]
#[case::selected_relay(true)]
#[case::profile(false)]
#[tokio::test]
async fn observable_feed_loads_history_live_and_related_data_from_one_relay(
    #[future(awt)] account: TestAccount,
    #[case] selected: bool,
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
    let source = if selected {
        FeedSource::Relay {
            url: relay.url.clone(),
        }
    } else {
        FeedSource::Profile {
            public_key: author.public_key().to_hex(),
        }
    };
    let window = session
        .clone()
        .open_feed(source.clone(), 10, SocialCancellation::new())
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
    let other = session
        .clone()
        .open_feed(source, 10, SocialCancellation::new())
        .await
        .unwrap();
    other
        .set_activity(boop_social::WindowActivity::Suspended, Vec::new())
        .unwrap();
    window.clone().load_next(latest.revision).await.unwrap();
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
    assert_eq!(past.info.pending.count, 0);
    let pending = wait_window(&other, |snapshot| snapshot.info.pending.count == 1).await;
    assert_eq!(pending.posts.len(), 1);
    assert_eq!(pending.posts[0].id, live.id.to_hex());
    other
        .set_activity(boop_social::WindowActivity::Focused, Vec::new())
        .unwrap();
    other.clone().load_next(pending.revision).await.unwrap();
    let paged = wait_window(&other, |snapshot| {
        snapshot.posts.iter().any(|post| post.id == old.id.to_hex())
    })
    .await;
    assert_eq!(paged.info.pending.count, 0);
    assert_eq!(paged.posts, past.posts);
    if !selected {
        session
            .clone()
            .compact_public_cache(SocialCancellation::new())
            .await
            .unwrap();
        let paged = wait_window(&window, |_| true).await;
        let waiting = wait_window(&other, |_| true).await;
        assert_eq!(paged.info.pending.count, 0);
        assert_eq!(paged.posts.len(), 2);
        assert_eq!(waiting.info.pending.count, 0);
        assert_eq!(waiting.posts.len(), 2);
    }
    other.close_window();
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
    relay.shutdown().await;
}

#[rstest]
#[tokio::test]
async fn newly_followed_cached_posts_are_available_without_inflating_pending_counts(
    #[future(awt)] account: TestAccount,
) {
    let TestAccount {
        engine,
        session,
        signer,
        ..
    } = account;
    let author = Keys::generate();
    let now = Timestamp::now().as_secs();
    let initial = note(&signer.0, now - 2, "already following");
    let newly_eligible = note(&author, now - 1, "cached before the follow");
    for event in [&initial, &newly_eligible] {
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
    let showing = window.snapshot().unwrap();
    assert_eq!(showing.posts.len(), 1);
    let follow = EventBuilder::new(Kind::ContactList, "")
        .tag(Tag::public_key(author.public_key()))
        .finalize(&signer.0)
        .unwrap();
    session
        .ingest_event(follow.as_json(), SocialCancellation::new())
        .await
        .unwrap();
    let changed = wait_window(&window, |snapshot| {
        snapshot.info.pending.eligibility_changed
    })
    .await;
    assert_eq!(changed.posts.len(), 1);
    assert_eq!(changed.posts[0].id, showing.posts[0].id);
    assert_eq!(changed.info.pending.count, 0);
    window
        .clone()
        .jump_to_start(changed.revision)
        .await
        .unwrap();
    let revealed = window.snapshot().unwrap();
    assert_eq!(revealed.posts[0].id, newly_eligible.id.to_hex());
    assert_eq!(revealed.info.pending, Default::default());
    engine.shutdown().await.unwrap();
}

#[rstest]
#[tokio::test]
async fn a_selected_relay_can_make_a_previously_cached_post_pending(
    #[future(awt)] account: TestAccount,
) {
    let TestAccount {
        engine, session, ..
    } = account;
    let author = Keys::generate();
    let now = Timestamp::now().as_secs();
    let old = note(&author, now - 2 * 86400, "already cached through relay A");
    let initial = note(&author, now - 2, "presented from relay B");
    let first = TestRelay::run(History::Eose, vec![old.clone()], false).await;
    let second = TestRelay::run(History::Eose, vec![initial.clone(), old.clone()], false).await;
    session
        .clone()
        .configure_relays(vec![write_relay(&first.url)])
        .await
        .unwrap();
    let range = (now - 3 * 86400, now - 86400);
    session
        .clone()
        .synchronize(query(&author, range.0, range.1), SocialCancellation::new())
        .await
        .unwrap();
    assert!(
        session
            .clone()
            .cached_event_json(old.id.to_hex())
            .await
            .unwrap()
            .is_some()
    );
    session
        .clone()
        .configure_relays(vec![write_relay(&second.url)])
        .await
        .unwrap();
    let window = session
        .clone()
        .open_feed(
            FeedSource::Relay {
                url: second.url.clone(),
            },
            10,
            SocialCancellation::new(),
        )
        .await
        .unwrap();
    let showing = wait_window(&window, |snapshot| {
        snapshot
            .posts
            .iter()
            .any(|post| post.id == initial.id.to_hex())
    })
    .await;
    assert_eq!(showing.posts.len(), 1);
    assert_eq!(showing.info.pending, Default::default());
    session
        .synchronize(query(&author, range.0, range.1), SocialCancellation::new())
        .await
        .unwrap();
    let pending = wait_window(&window, |snapshot| snapshot.info.pending.count == 1).await;
    assert_eq!(pending.posts, showing.posts);
    let revealed = window
        .clone()
        .jump_to_start(pending.revision)
        .await
        .unwrap();
    assert_eq!(revealed.target, Some(old.id.to_hex()));
    assert_eq!(window.snapshot().unwrap().info.pending, Default::default());
    engine.shutdown().await.unwrap();
    first.shutdown().await;
    second.shutdown().await;
}

#[rstest]
#[tokio::test]
async fn moving_thread_anchor_does_not_attach_a_newly_resolved_parent(
    #[future(awt)] account: TestAccount,
) {
    let TestAccount {
        engine, session, ..
    } = account;
    let author = Keys::generate();
    let now = Timestamp::now().as_secs();
    let root = note(&author, now - 3, "root");
    let reply = |parent: &Event, at, content| {
        EventBuilder::new(Kind::TextNote, content)
            .tags([
                Tag::parse(["e", &root.id.to_hex(), "", "root"]).unwrap(),
                Tag::parse(["e", &parent.id.to_hex(), "", "reply"]).unwrap(),
            ])
            .custom_created_at(Timestamp::from_secs(at))
            .finalize(&author)
            .unwrap()
    };
    let parent = reply(&root, now - 2, "parent");
    let child = reply(&parent, now - 1, "child");
    for event in [&root, &child] {
        session
            .clone()
            .ingest_event(event.as_json(), SocialCancellation::new())
            .await
            .unwrap();
    }
    let window = session
        .clone()
        .open_thread(
            boop_social::ContentTarget::Event {
                id: child.id.to_hex(),
            },
            10,
            SocialCancellation::new(),
        )
        .await
        .unwrap();
    let initial = window.snapshot().unwrap();
    assert!(
        !initial
            .posts
            .iter()
            .any(|post| post.id == parent.id.to_hex())
    );
    session
        .ingest_event(parent.as_json(), SocialCancellation::new())
        .await
        .unwrap();
    let pending = wait_window(&window, |snapshot| snapshot.info.pending.more).await;
    assert_eq!(pending.info.thread, initial.info.thread);
    window
        .clone()
        .set_anchor(pending.revision, child.id.to_hex())
        .await
        .unwrap();
    let anchored = window.snapshot().unwrap();
    assert_eq!(anchored.info.anchor, Some(child.id.to_hex()));
    assert_eq!(anchored.info.thread, pending.info.thread);
    assert_eq!(anchored.posts, pending.posts);
    assert_eq!(anchored.info.pending, pending.info.pending);
    window.clone().load_next(anchored.revision).await.unwrap();
    let paged = window.snapshot().unwrap();
    assert_eq!(
        paged.info.thread.unwrap().ancestors,
        pending.info.thread.unwrap().ancestors
    );
    window.clone().jump_to_start(paged.revision).await.unwrap();
    let revealed = window.snapshot().unwrap();
    assert!(
        revealed
            .info
            .thread
            .unwrap()
            .ancestors
            .contains(&parent.id.to_hex())
    );
    engine.shutdown().await.unwrap();
}

#[rstest]
#[tokio::test]
async fn identical_windows_share_live_demand_and_release_it_after_suspend(
    #[future(awt)] account: TestAccount,
) {
    let TestAccount {
        engine, session, ..
    } = account;
    let author = Keys::generate();
    let mut relay = TestRelay::run(History::Eose, Vec::new(), false).await;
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
    let source = FeedSource::Profile {
        public_key: author.public_key().to_hex(),
    };
    let first = session
        .clone()
        .open_feed(source.clone(), 20, SocialCancellation::new())
        .await
        .unwrap();
    let shared_id = tokio::time::timeout(Duration::from_secs(5), relay.live_requests.recv())
        .await
        .expect("first window did not request live feed content")
        .unwrap();
    let second = session
        .clone()
        .open_feed(source, 20, SocialCancellation::new())
        .await
        .unwrap();
    assert!(
        tokio::time::timeout(Duration::from_millis(500), relay.live_requests.recv())
            .await
            .is_err(),
        "equivalent windows opened duplicate live subscriptions"
    );

    first.close_window();
    let closed_while_shared = tokio::time::timeout(Duration::from_millis(350), async {
        while let Some(id) = relay.closes.recv().await {
            if id == shared_id {
                return true;
            }
        }
        false
    })
    .await;
    assert!(closed_while_shared.is_err());

    second
        .set_activity(boop_social::WindowActivity::Suspended, Vec::new())
        .unwrap();
    tokio::time::timeout(Duration::from_secs(5), async {
        while let Some(id) = relay.closes.recv().await {
            if id == shared_id {
                return;
            }
        }
    })
    .await
    .expect("suspending the last owner did not close its subscription");
    second
        .set_activity(boop_social::WindowActivity::Visible, Vec::new())
        .unwrap();
    let resumed_id = tokio::time::timeout(Duration::from_secs(5), relay.live_requests.recv())
        .await
        .expect("visible window did not restore its live demand")
        .unwrap();
    assert_ne!(resumed_id, shared_id);
    second.close_window();
    tokio::time::timeout(Duration::from_secs(5), async {
        while let Some(id) = relay.closes.recv().await {
            if id == resumed_id {
                return;
            }
        }
    })
    .await
    .expect("closing the window did not release its live subscription");
    engine.shutdown().await.unwrap();
    relay.shutdown().await;
}

#[rstest]
#[tokio::test]
async fn browsing_window_warms_without_live_demand_and_reveals_on_command(
    #[future(awt)] account: TestAccount,
) {
    let TestAccount {
        engine, session, ..
    } = account;
    let author = Keys::generate();
    let cached = EventBuilder::new(Kind::TextNote, "Cache first #boop")
        .custom_created_at(Timestamp::now() - 60)
        .finalize(&author)
        .unwrap();
    let later = EventBuilder::new(Kind::TextNote, "Live second")
        .finalize(&author)
        .unwrap();
    session
        .clone()
        .ingest_event(cached.as_json(), SocialCancellation::new())
        .await
        .unwrap();
    let mut relay = TestRelay::run(History::Eose, Vec::new(), false).await;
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
        .open_browsing_feed(
            serde_json::json!({ "kind": "profile", "public_key": author.public_key().to_hex() })
                .to_string(),
            30,
            SocialCancellation::new(),
        )
        .await
        .unwrap();
    let snapshot: serde_json::Value =
        serde_json::from_str(&window.snapshot_json().unwrap()).unwrap();
    assert_eq!(snapshot["posts"][0]["id"], cached.id.to_hex());
    assert_eq!(
        snapshot["posts"][0]["content"]["nodes"][1],
        serde_json::json!({
            "kind": "hashtag", "name": "boop"
        })
    );
    assert!(snapshot["revision"]["sequence"].is_string());
    let matches: serde_json::Value = serde_json::from_str(
        &session
            .clone()
            .browse_json(
                serde_json::json!({
                    "kind": "search", "text": "Cache first", "scope": "posts", "remote_relays": []
                })
                .to_string(),
                SocialCancellation::new(),
            )
            .await
            .unwrap(),
    )
    .unwrap();
    assert_eq!(matches["hits"][0]["post"]["id"], cached.id.to_hex());
    assert_eq!(matches["relay_coverage"], serde_json::json!([]));
    assert!(
        tokio::time::timeout(Duration::from_millis(500), relay.live_requests.recv())
            .await
            .is_err()
    );

    window
        .set_activity(
            boop_social::WindowActivity::Focused,
            vec![cached.id.to_hex()],
        )
        .unwrap();
    let live = tokio::time::timeout(Duration::from_secs(5), relay.live_requests.recv())
        .await
        .expect("activated feed requests relay demand")
        .unwrap();
    session
        .clone()
        .ingest_event(later.as_json(), SocialCancellation::new())
        .await
        .unwrap();
    let pending = wait_window(&window, |snapshot| snapshot.info.pending.count == 1).await;
    assert_eq!(pending.posts.len(), 1);
    assert_eq!(pending.posts[0].id, cached.id.to_hex());
    let navigation = window
        .clone()
        .jump_to_start(pending.revision)
        .await
        .unwrap();
    assert_eq!(navigation.target, Some(later.id.to_hex()));
    assert_eq!(window.snapshot().unwrap().posts[0].id, later.id.to_hex());
    window
        .set_activity(boop_social::WindowActivity::Suspended, Vec::new())
        .unwrap();
    tokio::time::timeout(Duration::from_secs(5), async {
        while let Some(id) = relay.closes.recv().await {
            if id == live {
                return;
            }
        }
        panic!("relay ended without closing the visible window subscription");
    })
    .await
    .expect("hiding the feed closes its relay subscription");

    let thread = session
        .clone()
        .open_browsing_thread(
            serde_json::json!({"Event": {"id": cached.id.to_hex()}}).to_string(),
            40,
            SocialCancellation::new(),
        )
        .await
        .unwrap();
    let snapshot: serde_json::Value =
        serde_json::from_str(&thread.snapshot_json().unwrap()).unwrap();
    assert_eq!(snapshot["info"]["thread"]["focus_id"], cached.id.to_hex());
    assert_eq!(
        snapshot["info"]["thread"]["focus"]["Event"]["id"],
        cached.id.to_hex()
    );
    thread.close_window();
    window.close_window();
    engine.shutdown().await.unwrap();
    relay.shutdown().await;
}

#[rstest]
#[tokio::test]
async fn reactivating_policy_replaces_live_demand_while_old_discovery_is_pending(
    #[future(awt)] account: TestAccount,
) {
    use boop_social::SessionPolicy;
    let TestAccount {
        engine, session, ..
    } = account;
    let mut discovery = TestRelay::run(History::WithholdEose, Vec::new(), false).await;
    let mut read = TestRelay::run(History::Eose, Vec::new(), false).await;
    let author = Keys::generate().public_key();
    session
        .clone()
        .configure_relays(vec![
            write_relay(&read.url),
            RelayConfig {
                url: discovery.url.clone(),
                read: false,
                write: false,
                discovery: true,
            },
        ])
        .await
        .unwrap();
    let source = FeedSource::Profile {
        public_key: author.to_hex(),
    };
    let open = || {
        session
            .clone()
            .open_feed(source.clone(), 5, SocialCancellation::new())
    };
    let mut old = open().await.unwrap();
    tokio::time::timeout(Duration::from_secs(5), async {
        loop {
            let request = discovery.requests.recv().await.unwrap();
            if request
                .authors
                .is_some_and(|authors| authors.contains(&author))
            {
                break;
            }
        }
    })
    .await
    .unwrap();

    for denied in [
        SessionPolicy {
            unlocked: false,
            ..common::ENABLED
        },
        SessionPolicy {
            foreground: false,
            ..common::ENABLED
        },
        SessionPolicy {
            enabled: false,
            ..common::ENABLED
        },
    ] {
        session.clone().set_policy(denied).unwrap();
        session.clone().set_policy(common::ENABLED).unwrap();
        assert!(matches!(old.snapshot(), Err(SocialError::Closed)));
        let current = open().await.unwrap();
        wait_window(&current, |snapshot| {
            snapshot.info.sync == WindowSync::Current
        })
        .await;
        tokio::time::timeout(Duration::from_secs(5), async {
            loop {
                let request = read.requests.recv().await.unwrap();
                if request.limit == Some(0)
                    && request
                        .authors
                        .is_some_and(|authors| authors.contains(&author))
                {
                    break;
                }
            }
        })
        .await
        .unwrap();
        old.close_window();
        old = current;
    }
    session.invalidate();
    assert!(matches!(old.snapshot(), Err(SocialError::Closed)));
    assert!(matches!(open().await, Err(SocialError::Retired)));
    engine.shutdown().await.unwrap();
    discovery.shutdown().await;
    read.shutdown().await;
}

#[rstest]
#[tokio::test]
async fn a_live_gap_recovers_missed_posts_without_moving_the_reading_position(
    #[future(awt)] account: TestAccount,
) {
    let TestAccount {
        engine, session, ..
    } = account;
    let author = Keys::generate();
    let now = Timestamp::now().as_secs();
    let first = note(&author, now - 3, "already displayed");
    let gap = Arc::new(LiveGap {
        trigger: tokio::sync::Notify::new(),
        closed: std::sync::atomic::AtomicBool::new(false),
        missed: note(&author, now - 2, "only available in catch-up"),
    });
    let mut relay = TestRelay::run(History::LiveGap(gap.clone()), Vec::new(), false).await;
    session
        .clone()
        .configure_relays(vec![write_relay(&relay.url)])
        .await
        .unwrap();
    session
        .clone()
        .ingest_event(first.as_json(), SocialCancellation::new())
        .await
        .unwrap();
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
    tokio::time::timeout(Duration::from_secs(5), relay.live_requests.recv())
        .await
        .unwrap()
        .unwrap();
    let initial = wait_window(&window, |snapshot| {
        snapshot.info.sync == WindowSync::Current
    })
    .await;
    window
        .clone()
        .set_anchor(initial.revision, first.id.to_hex())
        .await
        .unwrap();
    gap.trigger.notify_one();
    let caught_up = wait_window(&window, |snapshot| snapshot.info.pending.count == 1).await;
    assert_eq!(caught_up.info.anchor, Some(first.id.to_hex()));
    assert_eq!(caught_up.posts.len(), 1);
    assert_eq!(caught_up.posts[0].id, first.id.to_hex());
    let revealed = window
        .clone()
        .jump_to_start(caught_up.revision)
        .await
        .unwrap();
    assert_eq!(revealed.target, Some(gap.missed.id.to_hex()));
    window.close_window();
    engine.shutdown().await.unwrap();
    relay.shutdown().await;
}

#[rstest]
#[tokio::test]
async fn thread_live_and_gap_recovery_use_the_targets_read_relays(
    #[future(awt)] account: TestAccount,
) {
    let TestAccount {
        engine, session, ..
    } = account;
    let author = Keys::generate();
    let now = Timestamp::now().as_secs();
    let root = note(&author, now - 10, "conversation root");
    let reply = EventBuilder::new(Kind::TextNote, "reply recovered after reconnect")
        .tag(Tag::event(root.id))
        .custom_created_at(Timestamp::from_secs(now - 2))
        .finalize(&Keys::generate())
        .unwrap();
    let mut outbox = TestRelay::run(History::Eose, Vec::new(), false).await;
    let gap = Arc::new(LiveGap {
        trigger: tokio::sync::Notify::new(),
        closed: std::sync::atomic::AtomicBool::new(false),
        missed: reply.clone(),
    });
    let mut inbox = TestRelay::run(History::LiveGap(gap.clone()), Vec::new(), false).await;
    let declaration = EventBuilder::new(Kind::RelayList, "")
        .tags([
            Tag::parse(["r", outbox.url.as_str(), "write"]).unwrap(),
            Tag::parse(["r", inbox.url.as_str(), "read"]).unwrap(),
        ])
        .finalize(&author)
        .unwrap();
    for event in [&root, &declaration] {
        session
            .clone()
            .ingest_event(event.as_json(), SocialCancellation::new())
            .await
            .unwrap();
    }

    let window = session
        .clone()
        .open_thread(
            boop_social::ContentTarget::Event {
                id: root.id.to_hex(),
            },
            10,
            SocialCancellation::new(),
        )
        .await
        .unwrap();
    tokio::time::timeout(Duration::from_secs(5), inbox.live_requests.recv())
        .await
        .expect("the target read relay did not receive the thread subscription")
        .unwrap();
    let live_filter = tokio::time::timeout(Duration::from_secs(5), async {
        loop {
            let filter = inbox.requests.recv().await.unwrap();
            if filter.limit == Some(0) {
                break filter;
            }
        }
    })
    .await
    .expect("thread subscription had no filter");
    assert!(
        tokio::time::timeout(Duration::from_millis(500), outbox.live_requests.recv())
            .await
            .is_err(),
        "thread interaction was routed to the author's write relay"
    );
    assert!(
        tokio::time::timeout(Duration::from_millis(500), outbox.requests.recv())
            .await
            .is_err(),
        "thread history was routed to the author's write relay"
    );
    assert!(
        live_filter
            .generic_tags
            .values()
            .flatten()
            .any(|value| value == &root.id.to_hex()),
        "live thread filter omitted its canonical root"
    );

    while inbox.requests.try_recv().is_ok() {}
    gap.trigger.notify_one();
    let recovery_filter = tokio::time::timeout(Duration::from_secs(10), async {
        loop {
            let filter = inbox.requests.recv().await.unwrap();
            if filter.limit != Some(0) {
                break filter;
            }
        }
    })
    .await
    .expect("the live thread relay was omitted from recovery");
    assert!(
        recovery_filter
            .generic_tags
            .values()
            .flatten()
            .any(|value| value == &root.id.to_hex()),
        "recovery changed the canonical conversation scope"
    );
    let recovered = wait_window(&window, |snapshot| {
        snapshot.info.pending.count == 1
            && snapshot
                .info
                .thread
                .as_ref()
                .is_some_and(|thread| thread.replies.is_empty())
    })
    .await;
    assert_eq!(
        recovered
            .posts
            .iter()
            .map(|post| post.id.as_str())
            .collect::<Vec<_>>(),
        [root.id.to_hex()]
    );
    window
        .clone()
        .jump_to_start(recovered.revision)
        .await
        .unwrap();
    let reply_id = reply.id.to_hex();
    assert!(
        window
            .snapshot()
            .unwrap()
            .info
            .thread
            .unwrap()
            .replies
            .iter()
            .any(|entry| entry.post_id == reply_id),
        "catch-up did not recover the reply through the same read relay"
    );
    window.close_window();
    engine.shutdown().await.unwrap();
    inbox.shutdown().await;
    outbox.shutdown().await;
}

#[rstest]
#[tokio::test]
async fn profile_and_following_page_past_article_comments_but_keep_quotes_and_thread(
    #[future(awt)] account: TestAccount,
) {
    use boop_social::ContentTarget;

    let TestAccount {
        engine,
        session,
        signer,
        ..
    } = account;
    let now = Timestamp::now().as_secs();
    let article = EventBuilder::new(Kind::from(30023), "A trail")
        .tag(Tag::identifier("trail"))
        .tag(Tag::parse(["title", "A trail"]).unwrap())
        .custom_created_at(Timestamp::from_secs(now - 30))
        .finalize(&signer.0)
        .unwrap();
    let address = article.coordinate().unwrap().to_string();
    let quote = EventBuilder::new(Kind::TextNote, "A separate post")
        .tag(Tag::parse(["q", &article.id.to_hex()]).unwrap())
        .custom_created_at(Timestamp::from_secs(now - 20))
        .finalize(&signer.0)
        .unwrap();
    let mut events = vec![article.clone(), quote.clone()];
    for i in 0..6 {
        let comment = EventBuilder::new(Kind::Comment, format!("Comment {i}"))
            .tags([
                Tag::parse(["A", &address]).unwrap(),
                Tag::parse(["K", "30023"]).unwrap(),
                Tag::parse(["a", &address]).unwrap(),
                Tag::parse(["k", "30023"]).unwrap(),
                Tag::public_key(signer.0.public_key()),
            ])
            .custom_created_at(Timestamp::from_secs(now - i))
            .finalize(&signer.0)
            .unwrap();
        events.push(comment);
    }
    for event in &events {
        session
            .clone()
            .ingest_event(event.as_json(), SocialCancellation::new())
            .await
            .unwrap();
    }
    for source in [
        FeedSource::Profile {
            public_key: signer.0.public_key().to_hex(),
        },
        FeedSource::Following,
    ] {
        let feed = session
            .clone()
            .open_feed(source, 2, SocialCancellation::new())
            .await
            .unwrap();
        let snapshot = feed.snapshot().unwrap();
        assert_eq!(
            snapshot
                .posts
                .iter()
                .map(|post| post.id.clone())
                .collect::<Vec<_>>(),
            [quote.id.to_hex(), article.id.to_hex()]
        );
        assert!(!snapshot.info.next_cached);
        feed.close_window();
    }
    let thread = session
        .clone()
        .open_thread(
            ContentTarget::Address {
                coordinate: address,
            },
            10,
            SocialCancellation::new(),
        )
        .await
        .unwrap();
    let snapshot = thread.snapshot().unwrap();
    for comment in &events[2..] {
        assert!(
            snapshot
                .posts
                .iter()
                .any(|post| post.id == comment.id.to_hex() && post.reply_to.is_some())
        );
    }
    thread.close_window();
    engine.shutdown().await.unwrap();
}

#[rstest]
#[tokio::test]
async fn sampled_reply_remains_pending_after_unrelated_ingestion(
    #[future(awt)] account: TestAccount,
) {
    use boop_social::{ContentTarget, WindowActivity};

    let TestAccount {
        engine, session, ..
    } = account;
    let author = Keys::generate();
    let replier = Keys::generate();
    let now = Timestamp::now().as_secs();
    let parent = note(&author, now - 5, "sampled parent");
    let quiet_parent = note(&author, now - 6, "quiet conversation");
    let previous = note(&replier, now - 7, "previous post");
    for event in [&parent, &quiet_parent, &previous] {
        session
            .clone()
            .ingest_event(event.as_json(), SocialCancellation::new())
            .await
            .unwrap();
    }
    let open_thread = |id| {
        session
            .clone()
            .open_thread(ContentTarget::Event { id }, 5, SocialCancellation::new())
    };
    let thread = open_thread(parent.id.to_hex()).await.unwrap();
    let early = open_thread(parent.id.to_hex()).await.unwrap();
    let quiet = open_thread(quiet_parent.id.to_hex()).await.unwrap();
    let author_feed = session
        .clone()
        .open_feed(
            FeedSource::Profile {
                public_key: replier.public_key().to_hex(),
            },
            5,
            SocialCancellation::new(),
        )
        .await
        .unwrap();
    for window in [&thread, &early, &quiet, &author_feed] {
        window
            .set_activity(WindowActivity::Suspended, Vec::new())
            .unwrap();
    }
    let reply = EventBuilder::new(Kind::TextNote, "reply delivered only through engagement")
        .tag(Tag::event(parent.id))
        .custom_created_at(Timestamp::from_secs(now - 4))
        .finalize(&replier)
        .unwrap();
    let newer = EventBuilder::new(Kind::TextNote, "newer sampled reply")
        .tag(Tag::event(parent.id))
        .custom_created_at(Timestamp::from_secs(now - 3))
        .finalize(&replier)
        .unwrap();
    let relay = TestRelay::run(History::Eose, vec![reply.clone()], false).await;
    session
        .clone()
        .configure_relays(vec![write_relay(&relay.url)])
        .await
        .unwrap();
    let sampler = session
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
    sampler
        .set_activity(WindowActivity::Visible, vec![parent.id.to_hex()])
        .unwrap();
    wait_window(&sampler, |snapshot| {
        snapshot
            .posts
            .iter()
            .any(|post| post.id == parent.id.to_hex() && post.engagement.known_replies == 1)
    })
    .await;
    sampler.close_window();
    wait_window(&thread, |snapshot| snapshot.info.pending.count == 1).await;
    session
        .clone()
        .ingest_event(newer.as_json(), SocialCancellation::new())
        .await
        .unwrap();
    wait_window(&thread, |snapshot| snapshot.info.pending.count == 2).await;
    let initial_pending = wait_window(&early, |snapshot| snapshot.info.pending.count == 2).await;
    let early_target = early
        .clone()
        .jump_to_start(initial_pending.revision)
        .await
        .unwrap()
        .target;
    assert_eq!(early_target, Some(newer.id.to_hex()));
    assert!(
        session
            .clone()
            .cached_event_json(reply.id.to_hex())
            .await
            .unwrap()
            .is_some()
    );

    let unrelated = Keys::generate();
    for index in 0..2_050 {
        session
            .clone()
            .ingest_event(
                note(&unrelated, now - 4, &format!("unrelated {index}")).as_json(),
                SocialCancellation::new(),
            )
            .await
            .unwrap();
    }
    for window in [&thread, &quiet, &author_feed] {
        window
            .clone()
            .refresh(window.snapshot().unwrap().revision)
            .await
            .unwrap();
    }
    let pending = thread.snapshot().unwrap();
    assert_eq!(pending.info.pending.count, 2);
    assert!(!pending.info.pending.more);
    assert!(pending.info.thread.as_ref().unwrap().replies.is_empty());
    assert_eq!(quiet.snapshot().unwrap().info.pending, Default::default());
    assert_eq!(
        author_feed.snapshot().unwrap().info.pending,
        Default::default()
    );
    let shown = thread
        .clone()
        .jump_to_start(pending.revision)
        .await
        .unwrap();
    assert_eq!(shown.target, early_target);
    assert_eq!(author_feed.snapshot().unwrap().info.pending.count, 0);
    let fresh = session
        .clone()
        .open_feed(
            FeedSource::Profile {
                public_key: replier.public_key().to_hex(),
            },
            5,
            SocialCancellation::new(),
        )
        .await
        .unwrap()
        .snapshot()
        .unwrap();
    assert_eq!(
        fresh
            .posts
            .iter()
            .map(|post| post.id.clone())
            .collect::<Vec<_>>(),
        vec![previous.id.to_hex()]
    );
    engine.shutdown().await.unwrap();
    relay.shutdown().await;
}

#[rstest]
#[tokio::test]
async fn thread_shows_a_long_local_reply_once_across_a_lost_ack_without_accepting_other_replies(
    #[future(awt)] account: TestAccount,
) {
    use boop_social::{ContentTarget, DraftContent, PostComposition};
    let TestAccount {
        engine, session, ..
    } = account;
    let author = Keys::generate();
    let now = Timestamp::now().as_secs();
    let root = note(&author, now - 12, "Root");
    let target = ContentTarget::Event {
        id: root.id.to_hex(),
    };
    let mut relay = TestRelay::run(History::Eose, vec![], true).await;
    session
        .clone()
        .configure_relays(vec![write_relay(&relay.url)])
        .await
        .unwrap();
    session
        .clone()
        .ingest_event(root.as_json(), SocialCancellation::new())
        .await
        .unwrap();
    let thread = session
        .clone()
        .open_thread(target.clone(), 20, SocialCancellation::new())
        .await
        .unwrap();
    let other = EventBuilder::new(Kind::TextNote, "Unrelated live reply")
        .tag(Tag::event(root.id))
        .finalize(&author)
        .unwrap();
    session
        .clone()
        .ingest_event(other.as_json(), SocialCancellation::new())
        .await
        .unwrap();
    wait_window(&thread, |s| s.info.pending.count == 1).await;
    let text = "שלום from a long conversation ".repeat(320);
    let reply = DraftContent::Reply {
        parent: target.clone(),
        post: PostComposition {
            text: text.clone(),
            hashtags: vec![],
            mentioned_authors: vec![],
            sensitive: false,
            attachments: vec![],
        },
    };
    session
        .clone()
        .publish_post("optimistic".into(), reply, SocialCancellation::new())
        .await
        .unwrap();
    let pre = wait_window(&thread, |s| {
        s.info.thread.as_ref().unwrap().outgoing_replies.len() == 1
    })
    .await;
    let row = &pre.info.thread.as_ref().unwrap().outgoing_replies[0];
    assert_eq!(row.text, text);
    assert_eq!(row.post_id, root.id.to_hex());
    assert_eq!(pre.info.pending.count, 1);
    assert_eq!(pre.posts.len(), 1);
    assert_eq!(pre.posts[0].engagement.known_replies, 1);
    let sending = await_publication(&session, "optimistic", Duration::from_secs(6), |r| {
        r.event_id.is_some() || r.state == PublicationState::Rejected
    })
    .await;
    assert_ne!(sending.state, PublicationState::Rejected);
    let sent = relay.next_published().await;
    let lost = await_publication(&session, "optimistic", Duration::from_secs(6), |r| {
        r.relays.iter().any(|dest| dest.uncertain)
    })
    .await;
    assert!(
        lost.relays
            .iter()
            .any(|dest| dest.uncertain && dest.next_attempt_at.is_some())
    );
    assert_eq!(row.id, sent.id.to_hex());
    assert!(
        session
            .clone()
            .cached_event_json(row.id.clone())
            .await
            .unwrap()
            .is_none()
    );
    let reopened = session
        .clone()
        .open_thread(target, 20, SocialCancellation::new())
        .await
        .unwrap();
    assert_eq!(
        reopened
            .snapshot()
            .unwrap()
            .info
            .thread
            .unwrap()
            .outgoing_replies[0]
            .id,
        row.id
    );
    reopened.close_window();
    let done = await_publication(&session, "optimistic", Duration::from_secs(24), |r| {
        r.state == PublicationState::Acknowledged
    })
    .await;
    assert_eq!(done.event_id.as_deref(), Some(row.id.as_str()));
    let retry = relay.next_published().await;
    assert_eq!(retry.as_json(), sent.as_json());
    let confirmed = wait_window(&thread, |s| s.posts.iter().any(|p| p.id == row.id)).await;
    assert_eq!(confirmed.posts.len(), 2);
    assert_eq!(confirmed.info.pending.count, 1);
    let context = confirmed.info.thread.unwrap();
    assert!(context.outgoing_replies.is_empty());
    assert_eq!(context.replies.len(), 1);
    assert_eq!(context.replies[0].post_id, row.id);
    thread.close_window();
    engine.shutdown().await.unwrap();
    relay.shutdown().await;
}

#[rstest]
#[tokio::test]
async fn older_thread_page_keeps_unrelated_pending_replies_out_of_its_context(
    #[future(awt)] account: TestAccount,
) {
    let TestAccount {
        engine, session, ..
    } = account;
    let author = Keys::generate();
    let now = Timestamp::now().as_secs();
    let root = note(&author, now - 3 * 86400, "root");
    let reply = |at, text| {
        EventBuilder::new(Kind::TextNote, text)
            .tag(Tag::event(root.id))
            .custom_created_at(Timestamp::from_secs(at))
            .finalize(&author)
            .unwrap()
    };
    let older = reply(now - 2 * 86400, "historical predecessor");
    let pending = reply(now - 90000, "available before older page");
    let presented = reply(now - 4, "presented reply");
    let forward = reply(now - 5, "next cached reply");
    let relay = TestRelay::run(History::Eose, vec![older.clone(), pending.clone()], false).await;
    session
        .clone()
        .configure_relays(vec![write_relay(&relay.url)])
        .await
        .unwrap();
    for event in [&root, &presented, &forward] {
        session
            .clone()
            .ingest_event(event.as_json(), SocialCancellation::new())
            .await
            .unwrap();
    }
    let window = session
        .clone()
        .open_thread(
            boop_social::ContentTarget::Event {
                id: root.id.to_hex(),
            },
            1,
            SocialCancellation::new(),
        )
        .await
        .unwrap();
    let initial = wait_window(&window, |snapshot| {
        snapshot.info.sync == WindowSync::Current
    })
    .await;
    let initial_replies = &initial.info.thread.unwrap().replies;
    assert_eq!(initial_replies.len(), 1);
    assert_eq!(initial_replies[0].post_id, presented.id.to_hex());
    session
        .ingest_event(pending.as_json(), SocialCancellation::new())
        .await
        .unwrap();
    let showing = wait_window(&window, |snapshot| snapshot.info.pending.count == 1).await;
    window.clone().load_next(showing.revision).await.unwrap();
    let cached = wait_window(&window, |snapshot| {
        snapshot.info.thread.as_ref().unwrap().replies.len() == 2
    })
    .await;
    assert_eq!(cached.info.pending.count, 1);
    window.clone().load_next(cached.revision).await.unwrap();
    let paged = wait_window(&window, |snapshot| {
        snapshot
            .posts
            .iter()
            .any(|post| post.id == older.id.to_hex())
    })
    .await;
    assert_eq!(paged.info.pending.count, 1);
    let ids = [
        presented.id.to_hex(),
        forward.id.to_hex(),
        older.id.to_hex(),
    ];
    assert_eq!(
        paged
            .info
            .thread
            .unwrap()
            .replies
            .into_iter()
            .map(|reply| reply.post_id)
            .collect::<Vec<_>>(),
        ids
    );
    assert_eq!(
        paged
            .posts
            .iter()
            .filter(|post| post.id != root.id.to_hex())
            .map(|post| &post.id)
            .collect::<Vec<_>>(),
        ids.iter().collect::<Vec<_>>()
    );
    engine.shutdown().await.unwrap();
    relay.shutdown().await;
}

#[rstest]
#[tokio::test]
async fn settled_feed_posts_resolve_only_their_shared_missing_previews(
    #[future(awt)] account: TestAccount,
) {
    use boop_social::WindowActivity;

    let TestAccount {
        engine, session, ..
    } = account;
    let author = Keys::generate();
    let quoted_author = Keys::generate();
    let now = Timestamp::now().as_secs();
    let passing = note(&quoted_author, now - 3, "offscreen quote");
    let settled = note(&quoted_author, now - 2, "visible quote");
    let mut hints =
        TestRelay::run(History::Eose, vec![passing.clone(), settled.clone()], false).await;
    let relay = TestRelay::run(History::Eose, Vec::new(), false).await;
    session
        .clone()
        .configure_relays(vec![write_relay(&relay.url)])
        .await
        .unwrap();
    let quotes: Vec<_> = [&passing, &settled]
        .into_iter()
        .map(|target| {
            EventBuilder::new(Kind::TextNote, "quote")
                .tag(Tag::parse(["q", &target.id.to_hex(), &hints.url]).unwrap())
                .finalize(&author)
                .unwrap()
        })
        .collect();
    for event in &quotes {
        session
            .clone()
            .ingest_event(event.as_json(), SocialCancellation::new())
            .await
            .unwrap();
    }
    let source = FeedSource::Profile {
        public_key: author.public_key().to_hex(),
    };
    let first = session
        .clone()
        .open_feed(source.clone(), 5, SocialCancellation::new())
        .await
        .unwrap();
    let second = session
        .clone()
        .open_feed(source, 5, SocialCancellation::new())
        .await
        .unwrap();
    let initial = wait_window(&first, |snapshot| snapshot.info.sync == WindowSync::Current).await;
    assert_eq!(initial.posts.len(), 2);
    assert!(
        initial
            .posts
            .iter()
            .all(|post| post.quote.as_ref().unwrap().preview.is_none())
    );
    assert!(hints.requests.try_recv().is_err());
    let visible = quotes[1].id.to_hex();
    for window in [&first, &second] {
        window
            .set_activity(WindowActivity::Visible, vec![visible.clone()])
            .unwrap();
    }
    for window in [first, second] {
        let resolved = wait_window(&window, |snapshot| {
            snapshot.posts.iter().any(|post| {
                post.id == visible
                    && post
                        .quote
                        .as_ref()
                        .is_some_and(|quote| quote.preview.is_some())
            })
        })
        .await;
        assert!(
            resolved
                .posts
                .iter()
                .filter(|post| post.id != visible)
                .all(|post| post.quote.as_ref().unwrap().preview.is_none())
        );
    }
    let request = hints.requests.try_recv().unwrap();
    assert_eq!(
        request.ids.unwrap().into_iter().collect::<Vec<_>>(),
        vec![settled.id]
    );
    assert!(hints.requests.try_recv().is_err());
    engine.shutdown().await.unwrap();
    hints.shutdown().await;
    relay.shutdown().await;
}

#[rstest]
#[tokio::test]
async fn rapidly_scrolled_posts_request_only_the_shared_settled_engagement_sample(
    #[future(awt)] account: TestAccount,
) {
    use boop_social::WindowActivity;
    use nostr::prelude::SingleLetterTag;

    let TestAccount {
        engine, session, ..
    } = account;
    let mut relay = TestRelay::run(History::Eose, Vec::new(), false).await;
    session
        .clone()
        .configure_relays(vec![write_relay(&relay.url)])
        .await
        .unwrap();
    let author = Keys::generate();
    let ids = [
        note(&author, Timestamp::now().as_secs() - 10, "briefly visible"),
        note(&author, Timestamp::now().as_secs() - 9, "remains visible"),
    ];
    for event in &ids {
        session
            .clone()
            .ingest_event(event.as_json(), SocialCancellation::new())
            .await
            .unwrap();
    }
    let source = FeedSource::Profile {
        public_key: author.public_key().to_hex(),
    };
    let first = session
        .clone()
        .open_feed(source.clone(), 5, SocialCancellation::new())
        .await
        .unwrap();
    let second = session
        .clone()
        .open_feed(source, 5, SocialCancellation::new())
        .await
        .unwrap();
    wait_window(&first, |snapshot| snapshot.info.sync == WindowSync::Current).await;
    wait_window(&second, |snapshot| {
        snapshot.info.sync == WindowSync::Current
    })
    .await;
    let is_engagement = |filter: &Filter| {
        filter
            .kinds
            .as_ref()
            .is_some_and(|kinds| kinds.contains(&Kind::Reaction))
            && filter
                .generic_tags
                .contains_key(&SingleLetterTag::try_from('e').unwrap())
    };
    for index in 0..10 {
        first
            .set_activity(WindowActivity::Visible, vec![ids[index % 2].id.to_hex()])
            .unwrap();
        tokio::time::sleep(Duration::from_millis(40)).await;
    }
    while let Ok(filter) = relay.requests.try_recv() {
        assert!(
            !is_engagement(&filter),
            "a passing row caused a remote sample"
        );
    }

    let visible = ids[1].id.to_hex();
    second
        .set_activity(WindowActivity::Visible, vec![visible.clone()])
        .unwrap();
    let observed = tokio::time::timeout(Duration::from_secs(5), async {
        loop {
            let filter = relay.requests.recv().await.unwrap();
            if is_engagement(&filter) {
                break filter;
            }
        }
    })
    .await
    .unwrap();
    assert_eq!(observed.limit, Some(32));
    assert_eq!(
        observed.generic_tags[&SingleLetterTag::try_from('e').unwrap()]
            .iter()
            .collect::<Vec<_>>(),
        [&visible],
    );
    assert!(
        tokio::time::timeout(Duration::from_millis(650), async {
            loop {
                if is_engagement(&relay.requests.recv().await.unwrap()) {
                    break;
                }
            }
        })
        .await
        .is_err(),
        "equivalent visible demand sent another sample"
    );
    first.close_window();
    second.close_window();
    while relay.live_requests.try_recv().is_ok() {}
    let thread = session
        .clone()
        .open_thread(
            boop_social::ContentTarget::Event {
                id: ids[1].id.to_hex(),
            },
            5,
            SocialCancellation::new(),
        )
        .await
        .unwrap();
    let thread_live = tokio::time::timeout(Duration::from_secs(5), relay.live_requests.recv())
        .await
        .unwrap()
        .unwrap();
    drop(thread);
    tokio::time::timeout(Duration::from_secs(5), async {
        while relay.closes.recv().await.unwrap() != thread_live {}
    })
    .await
    .expect("dropping the thread left its live subscription open");
    engine.shutdown().await.unwrap();
    relay.shutdown().await;
}

#[rstest]
#[tokio::test]
async fn related_history_advances_beyond_a_saturated_reply_page(
    #[with(8000)]
    #[future(awt)]
    account: TestAccount,
) {
    let TestAccount {
        engine, session, ..
    } = account;
    let author = Keys::generate();
    let now = Timestamp::now().as_secs();
    let start = now - 60 * 60;
    let root = note(&author, start, "Long-running discussion");
    let reply = |offset| {
        EventBuilder::new(Kind::TextNote, format!("reply {offset}"))
            .tag(Tag::event(root.id))
            .custom_created_at(Timestamp::from_secs(start + offset))
            .finalize(&author)
            .unwrap()
    };
    let oldest = reply(1);
    let quote = EventBuilder::new(Kind::TextNote, "older quote")
        .tag(Tag::parse(["q", &root.id.to_hex()]).unwrap())
        .custom_created_at(Timestamp::from_secs(start + 1))
        .finalize(&author)
        .unwrap();
    let stored = (1..=180).rev().map(reply).chain([quote.clone()]).collect();
    let relay = TestRelay::run(History::Eose, stored, false).await;
    session
        .clone()
        .configure_relays(vec![write_relay(&relay.url)])
        .await
        .unwrap();
    session
        .clone()
        .ingest_event(root.as_json(), SocialCancellation::new())
        .await
        .unwrap();
    let window = session
        .clone()
        .open_thread(
            boop_social::ContentTarget::Event {
                id: root.id.to_hex(),
            },
            15,
            SocialCancellation::new(),
        )
        .await
        .unwrap();
    window
        .set_activity(boop_social::WindowActivity::Focused, vec![root.id.to_hex()])
        .unwrap();

    let snapshot = wait_window_for(&window, Duration::from_secs(24), |snapshot| {
        snapshot.info.pending.more
            && snapshot
                .posts
                .iter()
                .any(|post| post.id == root.id.to_hex() && post.engagement.known_quotes == 1)
    })
    .await;
    assert!(snapshot.info.thread.as_ref().unwrap().replies.is_empty());
    window
        .clone()
        .jump_to_start(snapshot.revision)
        .await
        .unwrap();
    let snapshot = window.snapshot().unwrap();
    assert!(!snapshot.info.thread.as_ref().unwrap().replies.is_empty());
    let oldest = oldest.id.to_hex();
    tokio::time::timeout(Duration::from_secs(16), async {
        while session
            .clone()
            .cached_event_json(oldest.clone())
            .await
            .unwrap()
            .is_none()
        {
            tokio::time::sleep(Duration::from_millis(25)).await;
        }
    })
    .await
    .unwrap();
    assert!(snapshot.info.thread.unwrap().limited);
    window.close_window();
    engine.shutdown().await.unwrap();
    relay.shutdown().await;
}

#[derive(Clone)]
enum History {
    Eose,
    RejectFor(nostr::prelude::PublicKey),
    AuthInbox(nostr::prelude::PublicKey),
    Disconnect,
    CloseBeforeEose,
    CloseAfterEose,
    MalformedBeforeEose { current: bool },
    WithholdEose,
    SlowHandshake,
    Live(Arc<Event>),
    LiveGap(Arc<LiveGap>),
    IgnoresSearch,
    Hold(Arc<tokio::sync::Notify>),
}

struct LiveGap {
    trigger: tokio::sync::Notify,
    closed: std::sync::atomic::AtomicBool,
    missed: Event,
}

struct TestRelay {
    url: String,
    received: mpsc::Receiver<Event>,
    requests: mpsc::Receiver<Filter>,
    live_requests: mpsc::Receiver<String>,
    closes: mpsc::Receiver<String>,
    stop: tokio_util::sync::CancellationToken,
    task: Option<JoinHandle<()>>,
}

impl TestRelay {
    async fn run(history: History, stored: Vec<Event>, lose_first_ack: bool) -> Self {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("ws://{}", listener.local_addr().unwrap());
        let (sender, received) = mpsc::channel(32);
        let (request_sender, requests) = mpsc::channel(256);
        let (live_request_sender, live_requests) = mpsc::channel(128);
        let (close_sender, closes) = mpsc::channel(256);
        let expected_url = nostr::prelude::RelayUrl::parse(&url).unwrap();
        let stored = Arc::new(stored);
        let attempts = Arc::new(AtomicUsize::new(0));
        let stop = tokio_util::sync::CancellationToken::new();
        let stopping = stop.clone();
        let task = tokio::spawn(async move {
            let mut connections = JoinSet::new();
            loop {
                let stream = tokio::select! {
                    biased;
                    completed = connections.join_next(), if !connections.is_empty() => {
                        completed.unwrap().unwrap();
                        continue;
                    }
                    () = stopping.cancelled() => break,
                    result = listener.accept() => result.unwrap().0,
                };
                let stored = stored.clone();
                let attempts = attempts.clone();
                let sender = sender.clone();
                let request_sender = request_sender.clone();
                let live_request_sender = live_request_sender.clone();
                let close_sender = close_sender.clone();
                let history = history.clone();
                let expected_url = expected_url.clone();
                let stopping = stopping.clone();
                connections.spawn(async move {
                    stopping
                        .run_until_cancelled(async move {
                            if matches!(history, History::SlowHandshake) {
                                tokio::time::sleep(Duration::from_millis(2200)).await;
                            }
                            let Ok(mut socket) = accept_async(stream).await else {
                                return;
                            };
                            let mut authenticated=false;
                            let mut requested_auth=false;
                            if matches!(&history,History::AuthInbox(_)) && socket.send(Message::text(RelayMessage::auth("thread-challenge").as_json())).await.is_err(){return;}
                            let mut gap_subscription = None;
                            loop {
                                let frame = if let History::LiveGap(gap) = &history
                                    && gap_subscription.is_some()
                                {
                                    tokio::select! {
                                        result = socket.next() => result,
                                        () = gap.trigger.notified() => {
                                            gap.closed.store(true, Ordering::Release);
                                            let closed = RelayMessage::closed(
                                                gap_subscription.take().unwrap(),
                                                "fixture interrupted live subscription",
                                            );
                                            if socket.send(Message::text(closed.as_json())).await.is_err() {
                                                return;
                                            }
                                            continue;
                                        }
                                    }
                                } else {
                                    socket.next().await
                                };
                                let Some(Ok(frame)) = frame else { break };
                                let Message::Text(text) = frame else { continue };
                                let message = ClientMessage::from_json(text.as_str()).unwrap();
                                let reply = match message {
                                    ClientMessage::Event(event) => {
                                        assert!(!authenticated,"a public write used an authenticated inbox");
                                        sender.send((*event).clone()).await.unwrap();
                                        if lose_first_ack
                                            && attempts.fetch_add(1, Ordering::Relaxed) == 0
                                        {
                                            return;
                                        }
                                        let rejected=matches!(&history, History::RejectFor(key) if event.tags.public_keys().any(|recipient|recipient==*key));
                                        RelayMessage::ok(event.id, !rejected, if rejected {"blocked: test recipient"} else {""})
                                    }
                                    ClientMessage::Req {
                                        subscription_id,
                                        filters,
                                    } => {
                                        if matches!(&history,History::AuthInbox(_)) {
                                            let private=filters.iter().all(|filter|filter.kinds.as_ref().is_some_and(|kinds|kinds.contains(&Kind::GiftWrap)));
                                            assert!(!authenticated ||private,"public request on an inbox socket");
                                            if private&&!authenticated {
                                                requested_auth=true;
                                                let closed=RelayMessage::closed((*subscription_id).clone(),"auth-required: sign to read your envelopes");
                                                if socket.send(Message::text(closed.as_json())).await.is_err(){return;}
                                                continue;
                                            }
                                        }
                                        for filter in filters {
                                            if filter.limit == Some(0) {
                                                let _ = live_request_sender
                                                    .try_send(subscription_id.to_string());
                                            }
                                            let _ = request_sender
                                                .try_send(filter.clone().into_owned());
                                            let missed = match &history {
                                                History::LiveGap(gap)
                                                    if gap.closed.load(Ordering::Acquire)
                                                        && filter.limit != Some(0) =>
                                                {
                                                    Some(&gap.missed)
                                                }
                                                History::LiveGap(gap)
                                                    if !gap.closed.load(Ordering::Acquire)
                                                        && filter.limit == Some(0) =>
                                                {
                                                    gap_subscription = Some((*subscription_id).clone());
                                                    None
                                                }
                                                _ => None,
                                            };
                                            for event in stored
                                                .iter()
                                                .chain(missed)
                                                .filter(|event| {
                                                    filter.match_event(
                                                        event,
                                                        MatchEventOptions::default().nip50(
                                                            !matches!(
                                                                history,
                                                                History::IgnoresSearch
                                                            ),
                                                        ),
                                                    )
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
                                            History::Eose
                                            | History::RejectFor(_)
                                            | History::AuthInbox(_)
                                            | History::IgnoresSearch
                                            | History::SlowHandshake
                                            | History::LiveGap(_) => {
                                                RelayMessage::eose((*subscription_id).clone())
                                            }
                                            History::Disconnect => return,
                                            History::WithholdEose => continue,
                                            History::CloseBeforeEose => RelayMessage::closed(
                                                (*subscription_id).clone(),
                                                "fixture ended before EOSE",
                                            ),
                                            History::CloseAfterEose
                                            | History::MalformedBeforeEose { .. } => {
                                                if let History::MalformedBeforeEose { current } =
                                                    history
                                                {
                                                    let id = if current {
                                                        subscription_id.as_str()
                                                    } else {
                                                        "unrelated"
                                                    };
                                                    let malformed =
                                                        format!(r#"["EVENT", "{id}", {{"#);
                                                    if socket
                                                        .send(Message::text(malformed))
                                                        .await
                                                        .is_err()
                                                    {
                                                        return;
                                                    }
                                                }
                                                let eose =
                                                    RelayMessage::eose((*subscription_id).clone());
                                                if socket
                                                    .send(Message::text(eose.as_json()))
                                                    .await
                                                    .is_err()
                                                {
                                                    return;
                                                }
                                                RelayMessage::closed(
                                                    (*subscription_id).clone(),
                                                    "test relay closed subscription",
                                                )
                                            }
                                            History::Hold(entered) => {
                                                entered.notify_one();
                                                std::future::pending().await
                                            }
                                            History::Live(event) => {
                                                let eose =
                                                    RelayMessage::eose((*subscription_id).clone());
                                                if socket
                                                    .send(Message::text(eose.as_json()))
                                                    .await
                                                    .is_err()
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
                                    ClientMessage::Auth(event) => {
                                        let History::AuthInbox(owner)=&history else{panic!("public traffic authenticated")};
                                        assert!(requested_auth && !authenticated);
                                        assert_eq!(event.pubkey,*owner);
                                        event.verify().unwrap();
                                        assert!(nostr::nips::nip42::is_valid_auth_event(&event,&expected_url,"thread-challenge"));
                                        authenticated=true;
                                        RelayMessage::ok(event.id,true,"")
                                    }
                                    ClientMessage::Close(subscription_id) => {
                                        let _ = close_sender.try_send(subscription_id.to_string());
                                        continue;
                                    }
                                    _ => continue,
                                };
                                if socket.send(Message::text(reply.as_json())).await.is_err() {
                                    return;
                                }
                            }
                        })
                        .await;
                });
            }
            while let Some(result) = connections.join_next().await {
                result.unwrap();
            }
        });
        Self {
            url,
            received,
            requests,
            live_requests,
            closes,
            stop,
            task: Some(task),
        }
    }

    async fn saw_id_request(&mut self, id: nostr::prelude::EventId) -> bool {
        tokio::time::timeout(Duration::from_secs(5), async {
            while let Some(filter) = self.requests.recv().await {
                if filter.ids.as_ref().is_some_and(|ids| ids.contains(&id)) {
                    return true;
                }
            }
            false
        })
        .await
        .unwrap_or(false)
    }

    async fn next_published(&mut self) -> Event {
        tokio::time::timeout(Duration::from_secs(15), self.received.recv())
            .await
            .unwrap()
            .unwrap()
    }

    async fn shutdown(mut self) {
        self.stop.cancel();
        tokio::time::timeout(Duration::from_secs(5), self.task.as_mut().unwrap())
            .await
            .expect("relay fixture did not stop")
            .expect("relay fixture failed");
        self.task.take();
    }
}

impl Drop for TestRelay {
    fn drop(&mut self) {
        if let Some(task) = &self.task {
            task.abort();
        }
    }
}

#[rstest]
#[tokio::test]
async fn search_combines_native_english_and_hebrew_title_matching_without_stale_profiles(
    #[future(awt)] account: TestAccount,
) {
    use boop_social::{ContentTarget, SearchHit, SearchQuery, SearchRequest, SearchScope};
    use nostr::prelude::{EventBuilder, FinalizeEvent, ToBech32};

    let TestAccount {
        engine, session, ..
    } = account;
    let author = Keys::generate();
    let hebrew_author = Keys::generate();
    let now = Timestamp::now();
    let english = EventBuilder::new(Kind::TextNote, "Building reliable cache engines")
        .tag(Tag::hashtag("BoopCache"))
        .finalize(&author)
        .unwrap();
    let hebrew = EventBuilder::new(Kind::LongFormTextNote, "An article.")
        .tags([
            Tag::identifier("bilingual-article"),
            Tag::parse(["title", "שָׁלוֹם עולם"]).unwrap(),
        ])
        .finalize(&author)
        .unwrap();
    let profile = |key: &Keys, name, time| {
        EventBuilder::new(
            Kind::Metadata,
            serde_json::json!({"name": name}).to_string(),
        )
        .custom_created_at(Timestamp::from(time))
        .finalize(key)
        .unwrap()
    };
    for item in [
        english.clone(),
        hebrew.clone(),
        profile(&author, "שלום עולם", now.as_secs() - 1),
        profile(&author, "A new name", now.as_secs()),
        profile(&hebrew_author, "שָׁלוֹם עולם", now.as_secs()),
    ] {
        session
            .clone()
            .ingest_event(item.as_json(), SocialCancellation::new())
            .await
            .unwrap();
    }
    let search = |query| {
        session.clone().search(
            SearchRequest {
                query,
                limit: 10,
                remote_relays: vec![],
            },
            SocialCancellation::new(),
        )
    };
    let result = search(SearchQuery::Text {
        text: "שלום עולם".into(),
        scope: SearchScope::All,
    })
    .await
    .unwrap();
    assert!(result.relay_coverage.is_empty());
    assert!(matches!(&result.hits[..],
        [SearchHit::Post { post, source }, SearchHit::Profile { profile, .. }]
        if post.id == hebrew.id.to_hex() && source.matched_locally
            && profile.public_key == hebrew_author.public_key().to_hex()
    ));
    session
        .clone()
        .set_moderation_settings(boop_social::ModerationSettings {
            muted_authors: vec![hebrew_author.public_key().to_hex()],
            ..Default::default()
        })
        .await
        .unwrap();
    let result = search(SearchQuery::Identifier {
        identifier: hebrew_author.public_key().to_bech32().unwrap(),
    })
    .await
    .unwrap();
    assert!(result.hits.is_empty());
    let result = search(SearchQuery::Text {
        text: "reliable CACHE".into(),
        scope: SearchScope::Posts,
    })
    .await
    .unwrap();
    assert!(
        matches!(&result.hits[..], [SearchHit::Post { post, .. }] if post.content.as_ref().is_some_and(|content| content.original == "Building reliable cache engines"))
    );
    let result = search(SearchQuery::Identifier {
        identifier: author.public_key().to_bech32().unwrap(),
    })
    .await
    .unwrap();
    assert!(
        matches!(&result.hits[..], [SearchHit::Profile { profile, .. }] if profile.name.as_deref() == Some("A new name"))
    );
    let result = search(SearchQuery::Text {
        text: "#boopcache".into(),
        scope: SearchScope::All,
    })
    .await
    .unwrap();
    assert!(
        matches!(&result.hits[..], [SearchHit::Post { post, .. }] if post.id == english.id.to_hex())
    );
    let result = search(SearchQuery::Reference {
        target: ContentTarget::Address {
            coordinate: hebrew.coordinate().unwrap().to_string(),
        },
    })
    .await
    .unwrap();
    assert!(
        matches!(&result.hits[..], [SearchHit::Post { post, .. }] if post.id == hebrew.id.to_hex())
    );
    engine.shutdown().await.unwrap();
}

#[rstest]
#[tokio::test]
async fn search_ranks_the_same_graph_on_cold_and_warm_reads(#[future(awt)] account: TestAccount) {
    use boop_social::{SearchHit, SearchQuery, SearchRequest, SearchScope};
    use nostr::prelude::{EventBuilder, FinalizeEvent};

    let TestAccount {
        engine,
        session,
        signer,
        ..
    } = account;
    let friend = Keys::generate();
    let mutual = Keys::generate();
    let outsider = Keys::generate();
    let now = Timestamp::now().as_secs();
    let preferred = note(&mutual, now - 1, "Straße ranking");
    let other = note(&outsider, now, "STRASSE ranking");
    let list = |author: &Keys, follow| {
        EventBuilder::new(Kind::ContactList, "")
            .tag(Tag::public_key(follow))
            .finalize(author)
            .unwrap()
    };
    for event in [
        list(&signer.0, friend.public_key()),
        list(&friend, mutual.public_key()),
        preferred.clone(),
        other.clone(),
    ] {
        session
            .clone()
            .ingest_event(event.as_json(), SocialCancellation::new())
            .await
            .unwrap();
    }
    let search = || {
        session.clone().search(
            SearchRequest {
                query: SearchQuery::Text {
                    text: "strasse ranking".into(),
                    scope: SearchScope::Posts,
                },
                limit: 10,
                remote_relays: Vec::new(),
            },
            SocialCancellation::new(),
        )
    };
    for result in [search().await.unwrap(), search().await.unwrap()] {
        assert!(matches!(&result.hits[..],
            [SearchHit::Post { post: first, .. }, SearchHit::Post { post: second, .. }]
                if first.id == preferred.id.to_hex() && second.id == other.id.to_hex()
        ));
    }
    engine.shutdown().await.unwrap();
}

#[rstest]
#[tokio::test]
async fn only_opted_in_search_queries_relays_and_rejects_off_topic_events(
    #[future(awt)] account: TestAccount,
) {
    use boop_social::{SearchHit, SearchQuery, SearchRequest, SearchScope};

    let TestAccount {
        engine, session, ..
    } = account;
    let writer = Keys::generate();
    let now = Timestamp::now().as_secs();
    let cached = note(&writer, now - 1, "velvet already cached");
    let incoming = note(&writer, now, "new velvet post");
    let unrelated = note(&writer, now, "a relay returned this unrelated event");
    let relay = TestRelay::run(
        History::IgnoresSearch,
        vec![cached.clone(), incoming.clone(), unrelated.clone()],
        false,
    )
    .await;
    session
        .clone()
        .configure_relays(vec![write_relay(relay.url.clone())])
        .await
        .unwrap();
    session
        .clone()
        .ingest_event(cached.as_json(), SocialCancellation::new())
        .await
        .unwrap();
    let search = |remote_relays| {
        session.clone().search(
            SearchRequest {
                query: SearchQuery::Text {
                    text: "velvet".into(),
                    scope: SearchScope::Posts,
                },
                limit: 10,
                remote_relays,
            },
            SocialCancellation::new(),
        )
    };
    let local = search(vec![]).await.unwrap();
    assert!(
        matches!(&local.hits[..], [SearchHit::Post { post, source }] if post.id == cached.id.to_hex() && source.matched_locally && source.remote_relays.is_empty())
    );
    assert!(
        session
            .clone()
            .cached_event_json(incoming.id.to_hex())
            .await
            .unwrap()
            .is_none()
    );
    let combined = search(vec![relay.url.clone()]).await.unwrap();
    assert_eq!(combined.relay_coverage.len(), 1);
    let report = &combined.relay_coverage[0];
    assert_eq!(report.state, CoverageState::Partial);
    assert_eq!(report.committed, 2);
    assert_eq!(report.invalid_or_irrelevant, 1);
    assert!(matches!(&combined.hits[..], [
        SearchHit::Post { post: fresh, source: from_relay },
        SearchHit::Post { post: repeated, source: from_both },
    ] if fresh.id == incoming.id.to_hex() && !from_relay.matched_locally
        && repeated.id == cached.id.to_hex() && from_both.matched_locally
        && from_relay.remote_relays == [report.relay_url.clone()]
        && from_both.remote_relays == [report.relay_url.clone()]));
    assert!(
        session
            .cached_event_json(unrelated.id.to_hex())
            .await
            .unwrap()
            .is_none()
    );
    engine.shutdown().await.unwrap();
    relay.shutdown().await;
}

#[rstest]
#[case::new_input(true)]
#[case::locked(false)]
#[tokio::test]
async fn in_flight_relay_search_cancels_on_supersession_or_lock(
    #[future(awt)] account: TestAccount,
    #[case] supersede: bool,
) {
    use boop_social::{SearchQuery, SearchRequest, SearchScope};

    let TestAccount {
        engine, session, ..
    } = account;
    let started = Arc::new(tokio::sync::Notify::new());
    let relay = TestRelay::run(History::Hold(started.clone()), Vec::new(), false).await;
    session
        .clone()
        .configure_relays(vec![write_relay(relay.url.clone())])
        .await
        .unwrap();
    let pending = tokio::spawn(session.clone().search(
        SearchRequest {
            query: SearchQuery::Text {
                text: "first search".into(),
                scope: SearchScope::Posts,
            },
            limit: 10,
            remote_relays: vec![relay.url.clone()],
        },
        SocialCancellation::new(),
    ));
    tokio::time::timeout(Duration::from_secs(3), started.notified())
        .await
        .unwrap();
    if supersede {
        let latest = session
            .clone()
            .search(
                SearchRequest {
                    query: SearchQuery::Text {
                        text: "replacement search".into(),
                        scope: SearchScope::Posts,
                    },
                    limit: 10,
                    remote_relays: vec![],
                },
                SocialCancellation::new(),
            )
            .await
            .unwrap();
        assert!(latest.hits.is_empty());
    } else {
        session
            .clone()
            .set_policy(boop_social::SessionPolicy {
                unlocked: false,
                ..common::ENABLED
            })
            .unwrap();
    }
    assert!(matches!(
        pending.await.unwrap(),
        Err(SocialError::Cancelled)
    ));
    engine.shutdown().await.unwrap();
    relay.shutdown().await;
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
#[case::configured(true, false)]
#[case::hint_and_cached_declaration(false, false)]
#[case::cached_outbox_and_recipient(false, true)]
#[tokio::test]
async fn slow_relay_discovery_leaves_time_for_sync_and_publication_fallbacks(
    #[future(awt)] account: TestAccount,
    #[case] use_configured: bool,
    #[case] use_recipient: bool,
) {
    let TestAccount {
        engine,
        session,
        signer,
        ..
    } = account;
    let author = Keys::generate();
    let now = Timestamp::now().as_secs();
    let event = note(&author, now, "fallback relay history");
    let mut destination = TestRelay::run(History::Eose, vec![event], false).await;
    let mut discovery = TestRelay::run(History::WithholdEose, Vec::new(), false).await;
    let mut relays = vec![RelayConfig {
        url: discovery.url.clone(),
        read: false,
        write: false,
        discovery: true,
    }];
    let recipient = Keys::generate();
    let mut scope = query(&author, now - 2, now);
    if use_configured {
        relays.push(write_relay(&destination.url));
    } else {
        let declarations = if use_recipient {
            vec![(&author, "write"), (&recipient, "read")]
        } else {
            scope.relay_hints.push(destination.url.clone());
            vec![(&signer.0, "write")]
        };
        for (keys, role) in declarations {
            let declaration = EventBuilder::new(Kind::RelayList, "")
                .tag(Tag::parse(["r", destination.url.as_str(), role]).unwrap())
                .finalize(keys)
                .unwrap();
            session
                .clone()
                .ingest_event(declaration.as_json(), SocialCancellation::new())
                .await
                .unwrap();
        }
    }
    session.clone().configure_relays(relays).await.unwrap();

    let coverage = session
        .clone()
        .synchronize(scope, SocialCancellation::new())
        .await
        .unwrap();
    assert_eq!(coverage.len(), 1);
    assert_eq!(coverage[0].state, CoverageState::Complete);
    assert_eq!(coverage[0].received, 1);
    let request = tokio::time::timeout(Duration::from_secs(1), discovery.requests.recv())
        .await
        .unwrap()
        .unwrap();
    assert_eq!(request.authors, Some([author.public_key()].into()));

    let mut tags = vec![vec!["d".into(), "article".into()]];
    if use_recipient {
        tags.push(vec!["p".into(), recipient.public_key().to_hex()]);
    }
    session
        .clone()
        .publish_extended_post(
            "extended-fallback".into(),
            30023,
            "article".into(),
            tags,
            SocialCancellation::new(),
        )
        .await
        .unwrap();
    let request = tokio::time::timeout(Duration::from_secs(1), discovery.requests.recv())
        .await
        .unwrap()
        .unwrap();
    let mut expected = vec![signer.0.public_key()];
    if use_recipient {
        expected.push(recipient.public_key());
    }
    assert_eq!(request.authors, Some(expected.into_iter().collect()));
    assert_eq!(request.kinds, Some([Kind::RelayList].into()));
    let sent = tokio::time::timeout(Duration::from_secs(5), destination.received.recv())
        .await
        .unwrap()
        .unwrap();
    assert_eq!(sent.content, "article");
    engine.shutdown().await.unwrap();
    discovery.shutdown().await;
    destination.shutdown().await;
}

#[rstest]
#[tokio::test]
async fn public_bookmark_references_get_a_route_after_discovery(
    #[future(awt)] account: TestAccount,
) {
    let TestAccount {
        engine,
        session,
        signer,
        ..
    } = account;
    let post = note(
        &Keys::generate(),
        Timestamp::now().as_secs(),
        "remote bookmark",
    );
    let bookmarks = EventBuilder::new(Kind::Bookmarks, "")
        .tag(Tag::event(post.id))
        .finalize(&signer.0)
        .unwrap();
    let outbox = TestRelay::run(History::Eose, vec![bookmarks], false).await;
    let mut discovery = TestRelay::run(History::Eose, vec![post.clone()], false).await;
    let declaration = EventBuilder::new(Kind::RelayList, "")
        .tag(Tag::parse(["r", outbox.url.as_str(), "write"]).unwrap())
        .finalize(&signer.0)
        .unwrap();
    session
        .clone()
        .ingest_event(declaration.as_json(), SocialCancellation::new())
        .await
        .unwrap();
    session
        .clone()
        .configure_relays(vec![RelayConfig {
            url: discovery.url.clone(),
            read: false,
            write: false,
            discovery: true,
        }])
        .await
        .unwrap();

    let window = session
        .open_feed(
            FeedSource::Bookmarks { identifier: None },
            10,
            SocialCancellation::new(),
        )
        .await
        .unwrap();
    tokio::time::timeout(Duration::from_secs(10), async {
        loop {
            let request = discovery.requests.recv().await.unwrap();
            if request.ids.is_some_and(|ids| ids.contains(&post.id)) {
                break;
            }
        }
    })
    .await
    .unwrap();
    wait_window(&window, |snapshot| {
        snapshot
            .posts
            .iter()
            .any(|view| view.id == post.id.to_hex())
    })
    .await;
    window.close_window();
    engine.shutdown().await.unwrap();
    discovery.shutdown().await;
    outbox.shutdown().await;
}

#[rstest]
#[tokio::test]
async fn only_social_lists_read_the_cached_outbox_for_an_edit(#[future(awt)] account: TestAccount) {
    let TestAccount {
        engine,
        session,
        signer,
        ..
    } = account;
    let bookmark = EventBuilder::new(Kind::from(10003), "")
        .finalize(&signer.0)
        .unwrap();
    let mut outbox = TestRelay::run(History::Eose, vec![bookmark.clone()], false).await;
    let discovery = TestRelay::run(History::WithholdEose, vec![], false).await;
    let declaration = EventBuilder::new(Kind::RelayList, "")
        .tag(Tag::parse(["r", outbox.url.as_str(), "write"]).unwrap())
        .finalize(&signer.0)
        .unwrap();
    session
        .clone()
        .ingest_event(declaration.as_json(), SocialCancellation::new())
        .await
        .unwrap();
    session
        .clone()
        .configure_relays(vec![RelayConfig {
            url: discovery.url.clone(),
            read: false,
            write: false,
            discovery: true,
        }])
        .await
        .unwrap();

    use boop_social::{
        IdentityBase, IdentityMutationOutcome, ListAddress, ListChange, ListEntry, ListKind,
        ListPrivacy,
    };
    assert!(matches!(
        session
            .clone()
            .current_identity(IdentityKind::Profile, SocialCancellation::new())
            .await,
        Err(SocialError::IdentityUnavailable)
    ));
    let result = session
        .edit_list(
            "read-existing-list".into(),
            ListAddress {
                kind: ListKind::Bookmarks,
                identifier: None,
            },
            IdentityBase::Current {
                event_id: bookmark.id.to_hex(),
            },
            ListChange::SetEntry {
                privacy: ListPrivacy::Public,
                entry: ListEntry::Event {
                    event_id: "11".repeat(32),
                },
                present: false,
            },
            SocialCancellation::new(),
        )
        .await
        .unwrap();
    assert!(matches!(result, IdentityMutationOutcome::Unchanged));
    let request = tokio::time::timeout(Duration::from_secs(1), outbox.requests.recv())
        .await
        .unwrap()
        .unwrap();
    assert_eq!(request.kinds, Some([Kind::from(10003)].into()));
    engine.shutdown().await.unwrap();
    discovery.shutdown().await;
    outbox.shutdown().await;
}

#[rstest]
#[tokio::test]
async fn synchronize_accepts_a_handshake_after_the_first_address_budget(
    #[with(6000)]
    #[future(awt)]
    account: TestAccount,
) {
    let TestAccount {
        engine, session, ..
    } = account;
    let author = Keys::generate();
    let now = Timestamp::now().as_secs();
    let relay = TestRelay::run(
        History::SlowHandshake,
        vec![note(&author, now, "slow relay")],
        false,
    )
    .await;
    session
        .clone()
        .configure_relays(vec![write_relay(&relay.url)])
        .await
        .unwrap();
    let reports = session
        .clone()
        .synchronize(query(&author, now - 2, now), SocialCancellation::new())
        .await
        .unwrap();
    assert_eq!(reports.len(), 1);
    assert_eq!(reports[0].state, CoverageState::Complete);
    assert_eq!(reports[0].received, 1);
    engine.shutdown().await.unwrap();
    relay.shutdown().await;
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
            .cached_event_json(event.id.to_hex())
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
    complete.shutdown().await;
    incomplete.shutdown().await;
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
    relay.shutdown().await;
}

#[rstest]
#[tokio::test]
async fn saturated_second_preserves_the_gap_and_ingests_later_history(
    #[future(awt)] account: TestAccount,
) {
    let TestAccount {
        engine, session, ..
    } = account;
    let author = Keys::generate();
    let second = Timestamp::now().as_secs() - 10;
    let first = note(&author, second, "first");
    let second_event = note(&author, second + 1, "repeated at the limit");
    let last = note(&author, second + 2, "after the gap");
    let mut events = vec![first];
    events.extend(std::iter::repeat_n(second_event, 128));
    events.push(last.clone());
    let relay = TestRelay::run(History::Eose, events, false).await;
    session
        .clone()
        .configure_relays(vec![write_relay(&relay.url)])
        .await
        .unwrap();
    let reports = session
        .clone()
        .synchronize(
            query(&author, second, second + 2),
            SocialCancellation::new(),
        )
        .await
        .unwrap();
    assert!(
        reports.iter().any(|report| report.since == second + 1
            && report.until == second + 1
            && report.state == CoverageState::LimitTruncated),
        "{reports:?}"
    );
    assert_eq!(reports.last().unwrap().complete_through, Some(second));
    assert!(
        session
            .cached_event_json(last.id.to_hex())
            .await
            .unwrap()
            .is_some()
    );
    engine.shutdown().await.unwrap();
    relay.shutdown().await;
}

#[rstest]
#[tokio::test]
async fn relay_eose_cannot_checkpoint_an_event_when_the_lmdb_map_is_full(
    #[future(awt)]
    #[with(750)]
    account: TestAccount,
) {
    let TestAccount {
        engine,
        session,
        signer,
        ..
    } = account;
    let filler = Keys::generate();
    let now = Timestamp::now().as_secs();
    let stale = now - 36 * 3600;
    let own_profile = EventBuilder::new(Kind::Metadata, r#"{"name":"Account profile"}"#)
        .custom_created_at(Timestamp::from(stale))
        .finalize(&signer.0)
        .unwrap();
    session
        .clone()
        .ingest_event(own_profile.as_json(), SocialCancellation::new())
        .await
        .unwrap();
    let body = "x".repeat(31_000);
    let mut filled = None;
    for sequence in 0..700 {
        let event = note(&filler, stale, &format!("{sequence}{body}"));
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
        .synchronize(query(&filler, stale, stale + 10), SocialCancellation::new())
        .await
        .unwrap();
    assert_eq!(report.len(), 1);
    assert_eq!(report[0].state, CoverageState::Uncommitted);
    assert_eq!(report[0].complete_through, None);
    assert!(
        session
            .clone()
            .cached_event_json(uncommitted.id.to_hex())
            .await
            .unwrap()
            .is_none()
    );
    let older = note(
        &Keys::generate(),
        now - 86_400,
        "An established discussion about urban gardening",
    );
    let available = TestRelay::run(
        History::Eose,
        [vec![older.clone()], discover_likes(&older).to_vec()].concat(),
        false,
    )
    .await;
    session
        .clone()
        .configure_relays(vec![write_relay(&available.url)])
        .await
        .unwrap();
    let discover = session
        .clone()
        .open_feed(FeedSource::Discover, 8, SocialCancellation::new())
        .await
        .unwrap();
    wait_window(&discover, |snapshot| {
        snapshot
            .posts
            .iter()
            .any(|post| post.id == older.id.to_hex())
    })
    .await;
    assert!(
        session
            .cached_event_json(own_profile.id.to_hex())
            .await
            .unwrap()
            .is_some()
    );
    discover.close_window();
    engine.shutdown().await.unwrap();
    available.shutdown().await;
    relay.shutdown().await;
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
                .cached_event_json(event.id.to_hex())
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
    relay.shutdown().await;
}

#[rstest]
#[case::disconnect_before_eose(History::Disconnect, false, true)]
#[case::rejected_stored_event_at_eose(History::CloseAfterEose, true, true)]
#[case::malformed_stored_event_at_eose(History::MalformedBeforeEose { current: true }, false, true)]
#[case::malformed_event_for_other_subscription(History::MalformedBeforeEose { current: false }, false, false)]
#[tokio::test]
async fn live_retries_the_unverified_stored_range(
    #[future(awt)] account: TestAccount,
    #[case] history: History,
    #[case] reject_event: bool,
    #[case] same_cursor: bool,
) {
    let TestAccount {
        engine, session, ..
    } = account;
    let author = Keys::generate();
    let now = Timestamp::now().as_secs();
    let event = note(&author, now, "stored event before an interrupted EOSE");
    let mut stored = vec![event.clone()];
    if reject_event {
        stored.insert(0, note(&author, now - 200, "rejected\0note"));
    }
    let mut relay = TestRelay::run(history, stored, false).await;
    session
        .clone()
        .configure_relays(vec![write_relay(&relay.url)])
        .await
        .unwrap();
    let mut scope = query(&author, now - 3600, now);
    scope.until = None;
    let cancellation = SocialCancellation::new();
    let subscription = tokio::spawn(session.clone().subscribe_live(scope, cancellation.clone()));
    let starts = tokio::time::timeout(Duration::from_secs(25), async {
        let first = relay.requests.recv().await.unwrap().since;
        let retry = relay.requests.recv().await.unwrap().since;
        (first, retry)
    })
    .await
    .unwrap();
    assert!(
        session
            .clone()
            .cached_event_json(event.id.to_hex())
            .await
            .unwrap()
            .is_some()
    );
    assert_eq!(starts.0, Some(Timestamp::from_secs(now - 3600)));
    if same_cursor {
        assert_eq!(starts.1, starts.0);
    } else {
        assert!(starts.1 > starts.0);
    }
    cancellation.cancel();
    assert!(matches!(
        subscription.await.unwrap(),
        Err(SocialError::Cancelled)
    ));
    engine.shutdown().await.unwrap();
    relay.shutdown().await;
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
    let cached = note(&author, now - 10, "cache only");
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
        .cached_event_json(remote.id.to_hex())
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
#[case::complete(History::Eose)]
#[case::partial(History::CloseBeforeEose)]
#[case::disconnected(History::Disconnect)]
#[tokio::test]
async fn nip65_discovery_routes_authors_to_their_outbox_as_one_scope(
    #[future(awt)] account: TestAccount,
    #[case] history: History,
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
    let discovery = TestRelay::run(history, declarations, false).await;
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
                .cached_event_json(event.id.to_hex())
                .await
                .unwrap()
                .is_some()
        );
    }
    engine.shutdown().await.unwrap();
    outbox.shutdown().await;
    inbox.shutdown().await;
    discovery.shutdown().await;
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
        _root,
    } = account;
    let mut stable = TestRelay::run(History::Eose, vec![], false).await;
    let mut unreliable = TestRelay::run(History::Eose, vec![], true).await;
    session
        .clone()
        .configure_relays(vec![write_relay(&stable.url), write_relay(&unreliable.url)])
        .await
        .unwrap();
    let draft = session
        .clone()
        .create_draft(common::text_post("durable note"))
        .await
        .unwrap();
    let request =
        serde_json::json!({ "kind": "publish_draft", "id": draft.id, "revision": "1" }).to_string();
    let token = format!("draft:{}:1", draft.id);
    let enqueue =
        |active: Arc<SocialSession>| active.action_json(request.clone(), SocialCancellation::new());
    let queued: serde_json::Value =
        serde_json::from_str(&enqueue(session.clone()).await.unwrap()).unwrap();
    assert_eq!(queued["token"], token);
    let first = unreliable.next_published().await;
    assert_eq!(stable.next_published().await.as_json(), first.as_json());
    let uncertain = await_publication(&session, &token, Duration::from_secs(15), |status| {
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

    engine.shutdown().await.unwrap();
    let engine = SocialEngine::new(options(&_root, 2500, true)).unwrap();
    let reopened = enable(&engine, &signer).await;
    let drafts: serde_json::Value = serde_json::from_str(
        &reopened
            .clone()
            .action_json(r#"{"kind":"drafts"}"#.into(), SocialCancellation::new())
            .await
            .unwrap(),
    )
    .unwrap();
    assert_eq!(drafts[0]["preview"], "durable note");
    assert_eq!(drafts[0]["published_event"], first.id.to_hex());
    assert!(drafts[0].get("content").is_none());
    let restored = reopened
        .clone()
        .read_draft(draft.id.clone())
        .await
        .unwrap()
        .unwrap();
    assert_eq!(restored.content, common::text_post("durable note"));
    let saved = reopened
        .clone()
        .update_draft(draft.id, draft.revision, common::text_post("durable note"))
        .await
        .unwrap();
    assert_eq!(saved.revision, draft.revision);
    let repeated_receipt: serde_json::Value =
        serde_json::from_str(&enqueue(reopened.clone()).await.unwrap()).unwrap();
    assert_eq!(repeated_receipt["event_id"], first.id.to_hex());
    let retry = reopened
        .clone()
        .retry_publication(token.clone())
        .await
        .unwrap();
    assert_eq!(retry.event_id, uncertain.event_id);
    let repeated = unreliable.next_published().await;
    assert_eq!(repeated.as_json(), first.as_json());
    let done = await_publication(&reopened, &token, Duration::from_secs(15), |status| {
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
    stable.shutdown().await;
    unreliable.shutdown().await;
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
            .cached_event_json(loser.id.to_hex())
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
            .cached_event_json(winner.id.to_hex())
            .await
            .unwrap(),
        Some(winner.as_json())
    );
    engine.shutdown().await.unwrap();
}

#[rstest]
#[tokio::test]
async fn exact_withdrawal_survives_pruning_and_address_withdrawal_stops_at_its_timestamp(
    #[future(awt)] account: TestAccount,
) {
    let TestAccount {
        engine, session, ..
    } = account;
    let author = Keys::generate();
    let now = Timestamp::now().as_secs();
    let exact_target = note(&author, now - 1, "exactly withdrawn");
    let address_version = |at| {
        EventBuilder::new(Kind::LongFormTextNote, "addressed content")
            .tag(Tag::identifier("position"))
            .custom_created_at(Timestamp::from_secs(at))
            .finalize(&author)
            .unwrap()
    };
    let before = address_version(now - 2);
    let after = address_version(now);
    let profile = EventBuilder::new(Kind::Metadata, "{}")
        .tag(Tag::identifier("ignored-for-replaceable-kinds"))
        .custom_created_at(Timestamp::from_secs(now - 2))
        .finalize(&author)
        .unwrap();
    let exact = EventBuilder::new(Kind::EventDeletion, "")
        .tag(Tag::event(exact_target.id))
        .custom_created_at(Timestamp::from_secs(now - 40 * 86400))
        .finalize(&author)
        .unwrap();
    let coordinate = before.coordinate().unwrap();
    let profile_coordinate = nostr::prelude::Coordinate::new(Kind::Metadata, author.public_key());
    let address = EventBuilder::new(Kind::EventDeletion, "")
        .tags([
            Tag::parse(["a", &coordinate.to_string()]).unwrap(),
            Tag::parse(["a", &profile_coordinate.to_string()]).unwrap(),
        ])
        .custom_created_at(Timestamp::from_secs(now - 1))
        .finalize(&author)
        .unwrap();
    for event in [&exact, &address, &exact_target, &before, &after, &profile] {
        session
            .clone()
            .ingest_event(event.as_json(), SocialCancellation::new())
            .await
            .unwrap();
    }
    session
        .clone()
        .compact_public_cache(SocialCancellation::new())
        .await
        .unwrap();
    for (event, withdrawn) in [
        (exact_target, true),
        (before, true),
        (after, false),
        (profile, true),
    ] {
        let info = session
            .clone()
            .event_info(event.id.to_hex())
            .await
            .unwrap()
            .unwrap();
        assert_eq!(info.withdrawn, withdrawn);
    }
    engine.shutdown().await.unwrap();
}

#[rstest]
#[tokio::test]
async fn open_thread_keeps_its_surviving_rows_when_compaction_prunes_a_reply(
    #[future(awt)] account: TestAccount,
) {
    let TestAccount {
        engine,
        session,
        signer,
        ..
    } = account;
    let author = Keys::generate();
    let now = Timestamp::now().as_secs();
    let root = note(&signer.0, now - 40 * 86_400, "retained account post");
    let reply = |timestamp: u64| {
        EventBuilder::new(Kind::TextNote, "a reply")
            .tag(Tag::event(root.id))
            .custom_created_at(Timestamp::from_secs(timestamp))
            .finalize(&author)
            .unwrap()
    };
    let old = reply(now - 39 * 86_400);
    let new = reply(now - 1);
    for event in [&root, &old, &new] {
        session
            .clone()
            .ingest_event(event.as_json(), SocialCancellation::new())
            .await
            .unwrap();
    }
    let window = session
        .clone()
        .open_thread(
            boop_social::ContentTarget::Event {
                id: root.id.to_hex(),
            },
            5,
            SocialCancellation::new(),
        )
        .await
        .unwrap();
    assert_eq!(window.snapshot().unwrap().posts.len(), 3);
    session
        .clone()
        .compact_public_cache(SocialCancellation::new())
        .await
        .unwrap();
    let compacted = wait_window(&window, |snapshot| snapshot.posts.len() == 2).await;
    assert_eq!(compacted.info.pending.count, 0);
    assert_eq!(
        compacted.info.thread.unwrap().replies[0].post_id,
        new.id.to_hex()
    );
    assert!(
        compacted
            .posts
            .iter()
            .any(|post| post.id == root.id.to_hex())
    );
    drop(window);
    engine.shutdown().await.unwrap();
}

#[rstest]
#[tokio::test]
async fn thread_window_pages_past_equal_time_siblings_and_legacy_depth(
    #[future(awt)] account: TestAccount,
) {
    use boop_social::ContentTarget;

    let TestAccount {
        engine, session, ..
    } = account;
    let author = Keys::generate();
    let time = Timestamp::now().as_secs() - 5;
    let root = note(&author, time - 2, "root");
    let make_reply = |parent: &Event, created_at, text: &str| {
        EventBuilder::new(Kind::TextNote, text)
            .tag(Tag::event(parent.id))
            .custom_created_at(Timestamp::from_secs(created_at))
            .finalize(&author)
            .unwrap()
    };
    let mut siblings = (0..137)
        .map(|index| make_reply(&root, time, &format!("sibling {index}")))
        .collect::<Vec<_>>();
    siblings.sort_unstable_by_key(|event| event.id);
    let mut deep = Vec::new();
    for index in 0..24 {
        let parent = deep.last().unwrap_or(&siblings[0]);
        deep.push(make_reply(parent, time, &format!("legacy depth {index}")));
    }
    for event in siblings
        .iter()
        .rev()
        .chain(deep.iter().rev())
        .chain([&root])
    {
        session
            .clone()
            .ingest_event(event.as_json(), SocialCancellation::new())
            .await
            .unwrap();
    }
    let target = |event: &Event| ContentTarget::Event {
        id: event.id.to_hex(),
    };
    let window = session
        .clone()
        .open_thread(target(&root), 20, SocialCancellation::new())
        .await
        .unwrap();
    let mut expected = vec![siblings[0].id.to_hex()];
    expected.extend(
        deep.iter()
            .chain(siblings.iter().skip(1))
            .map(|event| event.id.to_hex()),
    );
    let replies = |snapshot: &boop_social::WindowSnapshot| {
        snapshot
            .info
            .thread
            .as_ref()
            .unwrap()
            .replies
            .iter()
            .map(|reply| reply.post_id.clone())
            .collect::<Vec<_>>()
    };

    let initial = window.snapshot().unwrap();
    assert_eq!(replies(&initial), expected[..20]);
    assert!(initial.info.next_cached);
    window
        .clone()
        .set_anchor(initial.revision, expected[2].clone())
        .await
        .unwrap();

    let late = make_reply(&root, time + 1, "newer sibling");
    session
        .clone()
        .ingest_event(late.as_json(), SocialCancellation::new())
        .await
        .unwrap();
    let pinned = wait_window(&window, |snapshot| snapshot.info.pending.count == 1).await;
    assert_eq!(replies(&pinned), expected[..20]);
    assert_eq!(pinned.info.anchor.as_deref(), Some(expected[2].as_str()));
    assert!(!pinned.info.previous_cached);
    window.clone().load_previous(pinned.revision).await.unwrap();
    let at_start = window.snapshot().unwrap();
    assert_eq!(at_start.posts, pinned.posts);
    assert_eq!(at_start.info.thread, pinned.info.thread);
    assert_eq!(at_start.info.anchor, pinned.info.anchor);
    assert_eq!(at_start.info.pending, pinned.info.pending);

    let mut reached = 20;
    let mut snapshot = at_start;
    for _ in 0..8 {
        let previous = snapshot.revision;
        window.clone().load_next(previous).await.unwrap();
        snapshot = window.snapshot().unwrap();
        let rows = replies(&snapshot);
        assert!(rows.len() <= 120);
        let start = expected.iter().position(|id| *id == rows[0]).unwrap();
        assert!(start <= reached);
        assert_eq!(rows, expected[start..start + rows.len()]);
        reached = start + rows.len();
        if !snapshot.info.next_cached {
            break;
        }
    }
    assert_eq!(reached, expected.len());
    assert!(snapshot.info.previous_cached);
    assert!(!snapshot.info.next_cached);
    let last_page = replies(&snapshot);
    window
        .clone()
        .load_previous(snapshot.revision)
        .await
        .unwrap();
    let prior_page = window.snapshot().unwrap();
    let prior_rows = replies(&prior_page);
    let start = expected.iter().position(|id| *id == last_page[0]).unwrap();
    assert_eq!(
        prior_rows,
        expected[start - 20..start - 20 + prior_rows.len()]
    );
    assert!(prior_page.posts.len() <= 120);
    window
        .clone()
        .jump_to_start(prior_page.revision)
        .await
        .unwrap();
    assert_eq!(replies(&window.snapshot().unwrap())[0], late.id.to_hex());

    let deep_focus = deep.last().unwrap();
    let deep_window = session
        .clone()
        .open_thread(target(deep_focus), 40, SocialCancellation::new())
        .await
        .unwrap();
    let deep_snapshot = deep_window.snapshot().unwrap();
    let context = deep_snapshot.info.thread.unwrap();
    assert_eq!(context.focus_id, Some(deep_focus.id.to_hex()));
    assert_eq!(context.root_id, Some(root.id.to_hex()));
    assert_eq!(context.ancestors.first(), Some(&root.id.to_hex()));
    assert!(context.replies.is_empty());
    assert_eq!(
        context.ancestors.last(),
        Some(&deep[deep.len() - 2].id.to_hex())
    );

    let hidden = deep[deep.len() - 2].id.to_hex();
    session
        .clone()
        .set_moderation_settings(boop_social::ModerationSettings {
            hidden_events: vec![hidden.clone()],
            ..Default::default()
        })
        .await
        .unwrap();
    let moderated = wait_window(&deep_window, |snapshot| {
        snapshot
            .posts
            .iter()
            .any(|post| post.id == hidden && post.content.is_none())
    })
    .await;
    assert!(
        moderated
            .info
            .thread
            .as_ref()
            .unwrap()
            .ancestors
            .contains(&hidden)
    );
    deep_window.close_window();
    assert!(matches!(deep_window.snapshot(), Err(SocialError::Closed)));
    engine.shutdown().await.unwrap();
}

#[rstest]
#[tokio::test]
#[ignore = "local performance replay"]
async fn phase5_cached_rank_replay(#[future(awt)] account: TestAccount) {
    let TestAccount {
        engine,
        session,
        signer,
        ..
    } = account;
    let now = Timestamp::now().as_secs();
    let authors: Vec<_> = (10_000..10_080)
        .map(|i| Keys::parse(&format!("{i:064x}")).unwrap())
        .collect();
    let follow = EventBuilder::new(Kind::ContactList, "")
        .tags(
            authors[..40]
                .iter()
                .map(|author| Tag::public_key(author.public_key())),
        )
        .finalize(&signer.0)
        .unwrap();
    session
        .clone()
        .ingest_event(follow.as_json(), SocialCancellation::new())
        .await
        .unwrap();
    for i in 0..1200 {
        let post = note(
            &authors[i % 80],
            now - ((i * 1667) % 735_727) as u64,
            &format!("Field journal {i} from the woodworking and astronomy club"),
        );
        session
            .clone()
            .ingest_event(post.as_json(), SocialCancellation::new())
            .await
            .unwrap();
        if i % 8 == 0 {
            for reaction in discover_likes(&post) {
                session
                    .clone()
                    .ingest_event(reaction.as_json(), SocialCancellation::new())
                    .await
                    .unwrap();
            }
        }
    }
    let mut opens = Vec::new();
    let mut pages = Vec::new();
    for _ in 0..12 {
        let before = std::time::Instant::now();
        let window = session
            .clone()
            .open_feed(FeedSource::Discover, 30, SocialCancellation::new())
            .await
            .unwrap();
        let mut snapshot = window.snapshot().unwrap();
        opens.push(before.elapsed().as_micros());
        assert_eq!(snapshot.posts.len(), 30);
        for _ in 0..8 {
            let before = std::time::Instant::now();
            window.clone().load_next(snapshot.revision).await.unwrap();
            snapshot = window.snapshot().unwrap();
            pages.push(before.elapsed().as_micros());
            assert!(!snapshot.posts.is_empty());
        }
        window.close_window();
    }
    opens.sort_unstable();
    pages.sort_unstable();
    let report = |label: &str, values: &[u128]| {
        println!(
            "REPLAY {label} n={} p50_us={} p95_us={} max_us={}",
            values.len(),
            values[(values.len() - 1) * 50 / 100],
            values[(values.len() * 95).div_ceil(100) - 1],
            values[values.len() - 1]
        );
    };
    report("open", &opens);
    report("next", &pages);
    engine.shutdown().await.unwrap();
}

/// Measure a single contact's edits without changing the rest of the signed
/// graph. Alternate introduction and removal of the only path to the target.
#[rstest]
#[tokio::test]
#[ignore = "local graph update performance replay"]
async fn signed_contact_update_replay(#[future(awt)] account: TestAccount) {
    let TestAccount {
        engine,
        session,
        signer,
        ..
    } = account;
    let now = Timestamp::now().as_secs() - 120;
    let key = |i: usize| Keys::parse(&format!("{i:064x}")).unwrap();
    let contacts = (20_000..20_256).map(key).collect::<Vec<_>>();
    let others = (30_000..30_512).map(key).collect::<Vec<_>>();
    let target = key(40_000).public_key();
    let latest = |index: usize, revision: u64| {
        let edges = (0..64).map(|offset| {
            Tag::public_key(others[(index * 3 + offset) % others.len()].public_key())
        });
        let changed = (revision % 2 == 1).then(|| Tag::public_key(target));
        EventBuilder::new(Kind::ContactList, "")
            .custom_created_at(Timestamp::from(now + revision))
            .tags(edges.chain(changed))
            .finalize(&contacts[index])
            .unwrap()
            .as_json()
    };
    let root = EventBuilder::new(Kind::ContactList, "")
        .custom_created_at(Timestamp::from(now))
        .tags(
            contacts
                .iter()
                .map(|contact| Tag::public_key(contact.public_key())),
        )
        .finalize(&signer.0)
        .unwrap();
    let ingest = |event| {
        session
            .clone()
            .ingest_event(event, SocialCancellation::new())
    };
    let read = || {
        session
            .clone()
            .graph_relationship(target.to_hex(), SocialCancellation::new())
    };
    ingest(root.as_json()).await.unwrap();
    for index in 0..contacts.len() {
        ingest(latest(index, 0)).await.unwrap();
    }
    let before = std::time::Instant::now();
    let initial = read().await.unwrap();
    let cold = before.elapsed().as_micros();
    assert_eq!(initial.distance, None);
    assert!(initial.distance_coverage_complete);
    let mut changed = Vec::new();
    let mut cached = Vec::new();
    for revision in 1..=32 {
        ingest(latest(0, revision)).await.unwrap();
        let expected = (revision % 2 == 1).then_some(2);
        for times in [&mut changed, &mut cached] {
            let before = std::time::Instant::now();
            let result = read().await.unwrap();
            times.push(before.elapsed().as_micros());
            assert_eq!(result.distance, expected);
            assert_eq!(result.mutual_connections, u32::from(expected.is_some()));
            assert!(result.distance_coverage_complete);
        }
    }
    for (label, mut values) in [("changed", changed), ("cached", cached)] {
        values.sort_unstable();
        println!(
            "GRAPH {label} n={} cold_us={cold} p50_us={} p95_us={}",
            values.len(),
            values[15],
            values[30]
        );
    }
    engine.shutdown().await.unwrap();
}
