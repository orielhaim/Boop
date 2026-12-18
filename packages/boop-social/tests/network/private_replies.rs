use super::*;
use boop_social::{ContentTarget, DraftContent, PrivateReply, PrivateReplyTarget};
use nostr::nips::nip59::UnwrappedGift;

fn reply(post: &Event, parent: Option<&PrivateReply>, text: &str) -> DraftContent {
    DraftContent::PrivateReply {
        text: text.into(),
        target: PrivateReplyTarget {
            post_id: post.id.to_hex(),
            parent_id: parent.map(|p| p.id.clone()),
        },
    }
}

async fn device(keys: &Keys) -> TestAccount {
    let root = tempfile::tempdir().unwrap();
    let signer = Arc::new(TestSigner(keys.clone()));
    let engine = SocialEngine::new_restricted(options(&root, 5000, true)).unwrap();
    let session = enable(&engine, &signer).await;
    TestAccount {
        _root: root,
        signer,
        engine,
        session,
    }
}

async fn open(account: &TestAccount, post: &Event, url: &str) -> Arc<SocialWindow> {
    let session = &account.session;
    session
        .clone()
        .ingest_event(post.as_json(), SocialCancellation::new())
        .await
        .unwrap();
    let window = session
        .clone()
        .open_thread(
            ContentTarget::Event {
                id: post.id.to_hex(),
            },
            20,
            SocialCancellation::new(),
        )
        .await
        .unwrap();
    session
        .clone()
        .configure_relays(vec![write_relay(url)])
        .await
        .unwrap();
    window
}

async fn rows(window: &SocialWindow, n: usize) -> Vec<PrivateReply> {
    let snapshot = wait_window(window, |value| {
        value.info.thread.as_ref().unwrap().private_replies.len() == n
    })
    .await;
    assert_eq!(snapshot.posts.len(), 1);
    assert_eq!(snapshot.posts[0].engagement.known_replies, 0);
    assert_eq!(snapshot.info.pending.count, 0);
    let thread = snapshot.info.thread.unwrap();
    assert!(thread.replies.is_empty());
    thread.private_replies
}

async fn send(session: &Arc<SocialSession>, token: &str, draft: DraftContent) {
    let result = session
        .clone()
        .publish_post(token.into(), draft, SocialCancellation::new())
        .await
        .unwrap();
    assert_eq!(result.event_id, None);
    assert!(result.private_post_id.is_some());
    let receipt = await_publication(session, token, Duration::from_secs(12), |r| {
        r.state == PublicationState::Replicated
    })
    .await;
    assert_eq!(receipt.relays.len(), 2);
    assert!(receipt.relays[1].sender_copy);
    assert!(!receipt.local_cache_pending);
}

#[tokio::test]
async fn private_thread_round_trip_syncs_a_second_device_without_public_activity() {
    let relay = LocalRelay::builder().build();
    relay.run().await.unwrap();
    let url = relay.url().await.to_string();
    let alice = Keys::generate();
    let bob = Keys::generate();
    let post = note(&alice, Timestamp::now().as_secs(), "public anchor");
    let b = device(&bob).await;
    let sender = open(&b, &post, &url).await;
    send(&b.session, "one", reply(&post, None, "private from Bob")).await;
    let first = rows(&sender, 1).await.pop().unwrap();
    assert_eq!(first.peer, alice.public_key().to_hex());
    // Alice was offline. Restore from the relay, then answer the existing
    // branch while the originating device has the thread open.
    let a = device(&alice).await;
    let receiver = open(&a, &post, &url).await;
    let received = rows(&receiver, 1).await.pop().unwrap();
    assert_eq!(received.peer, bob.public_key().to_hex());
    assert_eq!(received.id, first.id);
    assert_eq!(received.text, "private from Bob");
    send(
        &a.session,
        "two",
        reply(&post, Some(&received), "private from Alice"),
    )
    .await;
    let restored = rows(&sender, 2).await;
    let response = restored
        .iter()
        .find(|r| r.text == "private from Alice")
        .unwrap();
    assert_eq!(response.target.parent_id.as_ref(), Some(&first.id));
    assert_eq!(response.peer, alice.public_key().to_hex());
    // Replying to one's own private reply must still route to the original peer.
    send(
        &a.session,
        "three",
        reply(&post, Some(response), "Alice adding a detail"),
    )
    .await;
    rows(&sender, 3).await;
    rows(&receiver, 3).await;
    let b2 = device(&bob).await;
    let synced = open(&b2, &post, &url).await;
    let history = rows(&synced, 3).await;
    assert!(history.iter().any(|r| r.id == first.id));
    assert!(
        history
            .iter()
            .all(|r| r.peer == alice.public_key().to_hex())
    );
    for account in [&a, &b, &b2] {
        assert!(
            account
                .session
                .clone()
                .notifications(10, None)
                .await
                .unwrap()
                .notifications
                .is_empty()
        );
        let feed = account
            .session
            .clone()
            .open_feed(
                FeedSource::Profile {
                    public_key: bob.public_key().to_hex(),
                },
                20,
                SocialCancellation::new(),
            )
            .await
            .unwrap();
        assert!(feed.snapshot().unwrap().posts.is_empty());
        assert!(
            account
                .session
                .clone()
                .cached_event_json(first.id.clone())
                .await
                .unwrap()
                .is_none()
        );
        let public = account
            .session
            .clone()
            .publish_post(
                "must-fail".into(),
                DraftContent::Reply {
                    post: match common::text_post("must never be posted") {
                        DraftContent::Post { post } => post,
                        _ => unreachable!(),
                    },
                    parent: ContentTarget::Event {
                        id: first.id.clone(),
                    },
                },
                SocialCancellation::new(),
            )
            .await;
        assert!(matches!(public, Err(SocialError::ContentUnavailable)));
        feed.close_window();
    }
    sender.close_window();
    receiver.close_window();
    synced.close_window();
    for account in [a, b, b2] {
        account.engine.shutdown().await.unwrap();
    }
    relay.shutdown();
}

#[rstest]
#[case(false)]
#[case(true)]
#[tokio::test]
async fn copies_have_distinct_outer_keys_and_preserve_thread_tags(#[case] article: bool) {
    let author = Keys::generate();
    let sender = Keys::generate();
    let peer = author.public_key();
    let post = if article {
        EventBuilder::new(Kind::from(30023), "An article")
            .tag(Tag::identifier("identifier"))
            .finalize(&author)
            .unwrap()
    } else {
        note(&author, Timestamp::now().as_secs(), "Post")
    };
    let account = device(&sender).await;
    let mut relay = TestRelay::run(History::Eose, vec![], false).await;
    let window = open(&account, &post, &relay.url).await;
    let content = reply(&post, None, "confidential test 123 🧪");
    let draft = account
        .session
        .clone()
        .create_draft(content.clone())
        .await
        .unwrap();
    assert!(matches!(
        account
            .session
            .clone()
            .update_draft(
                draft.id.clone(),
                draft.revision,
                common::text_post("never public")
            )
            .await,
        Err(SocialError::DraftConflict)
    ));
    let token = format!("draft:{}:{}", draft.id, draft.revision);
    let saved = account
        .session
        .clone()
        .read_draft(draft.id.clone())
        .await
        .unwrap()
        .unwrap();
    assert_eq!(saved.content, content);
    let receipt = account
        .session
        .clone()
        .publish_draft(
            token.clone(),
            draft.id.clone(),
            draft.revision,
            SocialCancellation::new(),
        )
        .await
        .unwrap();
    assert_eq!(receipt.private_post_id, Some(post.id.to_hex()));
    let to_peer = relay.next_published().await;
    let to_self = relay.next_published().await;
    for (wrap, recipient) in [(&to_peer, peer), (&to_self, sender.public_key())] {
        wrap.verify().unwrap();
        assert_eq!(wrap.kind, Kind::GiftWrap);
        assert_eq!(wrap.tags.as_slice(), [Tag::public_key(recipient)]);
        assert_ne!(wrap.pubkey, sender.public_key());
        assert!(!wrap.as_json().contains("confidential"));
        assert!(!wrap.as_json().contains(&post.id.to_hex()));
        assert!(!wrap.as_json().contains("private"));
        assert!(
            account
                .session
                .clone()
                .ingest_event(wrap.as_json(), SocialCancellation::new())
                .await
                .is_err()
        );
    }
    assert_ne!(to_peer.pubkey, to_self.pubkey);
    assert_ne!(to_peer.id, to_self.id);
    assert!(UnwrappedGift::from_gift_wrap(&sender, &to_peer).is_err());
    let gift = UnwrappedGift::from_gift_wrap(&author, &to_peer).unwrap();
    assert_eq!(
        gift.rumor,
        UnwrappedGift::from_gift_wrap(&sender, &to_self)
            .unwrap()
            .rumor
    );
    assert_eq!(gift.rumor.content, "confidential test 123 🧪");
    assert_eq!(
        gift.rumor.kind,
        if article {
            Kind::Comment
        } else {
            Kind::TextNote
        }
    );
    if article {
        for name in ["A", "K", "P", "a", "k", "p", "e"] {
            assert!(gift.rumor.tags.iter().any(|t| t.kind() == name), "{name}");
        }
    } else {
        assert!(gift.rumor.tags.iter().any(|t| t.kind() == "e"
            && t.as_slice()[1] == post.id.to_hex()
            && t.as_slice()[3] == "root"));
    }
    let id = gift.rumor.id.unwrap().to_hex();
    let archived = rows(&window, 1).await;
    assert_eq!(archived[0].id, id);
    assert!(
        account
            .session
            .clone()
            .ingest_event(
                sender.sign_event(gift.rumor).unwrap().as_json(),
                SocialCancellation::new()
            )
            .await
            .is_err()
    );

    account
        .session
        .clone()
        .publish_draft(
            token.clone(),
            draft.id,
            draft.revision,
            SocialCancellation::new(),
        )
        .await
        .unwrap();
    assert!(
        tokio::time::timeout(Duration::from_millis(100), relay.received.recv())
            .await
            .is_err()
    );
    window.close_window();
    account.engine.shutdown().await.unwrap();
    relay.shutdown().await;
}

#[tokio::test]
async fn sender_ack_is_not_recipient_delivery() {
    let author = Keys::generate();
    let a = device(&Keys::generate()).await;
    let post = note(&author, Timestamp::now().as_secs(), "Public");
    let relay = TestRelay::run(History::RejectFor(author.public_key()), vec![], false).await;
    let window = open(&a, &post, &relay.url).await;
    a.session
        .clone()
        .publish_post(
            "private".into(),
            reply(&post, None, "a reply"),
            SocialCancellation::new(),
        )
        .await
        .unwrap();
    let receipt = await_publication(&a.session, "private", Duration::from_secs(10), |r| {
        r.relays
            .iter()
            .any(|d| d.sender_copy && d.state == RelayPublicationState::Acknowledged)
    })
    .await;
    assert_eq!(receipt.state, PublicationState::Rejected);
    assert_eq!(receipt.event_id, None);
    window.close_window();
    a.engine.shutdown().await.unwrap();
    relay.shutdown().await;
}

fn first_rumor(post: &Event, sender: &Keys, text: &str) -> UnsignedEvent {
    use nostr::nips::nip10::TextNoteReplyBuilder;
    use nostr::prelude::{FinalizeUnsignedEvent, IntoEventBuilder};
    let mut rumor = TextNoteReplyBuilder::new(text, post)
        .root(post)
        .into_event_builder()
        .tag(Tag::parse(["private".to_owned(), post.id.to_hex(), post.pubkey.to_hex()]).unwrap())
        .finalize_unsigned(sender.public_key());
    rumor.ensure_id();
    rumor
}

fn make_wrap(rumor: UnsignedEvent, signer: &Keys, to: &Keys) -> Event {
    nostr::nips::nip59::GiftWrapBuilder::new(to.public_key(), rumor)
        .finalize(signer)
        .unwrap()
}

fn raw_wrap(
    author: &Keys,
    owner: &Keys,
    raw: &str,
    tagged_seal: bool,
    corrupt_seal: bool,
) -> Event {
    use nostr::nips::nip44::{Version, encrypt};
    let mut seal = EventBuilder::new(
        Kind::Seal,
        encrypt(author.secret_key(), &owner.public_key(), raw, Version::V2).unwrap(),
    )
    .tag_maybe(tagged_seal.then(|| Tag::public_key(owner.public_key())))
    .finalize(author)
    .unwrap();
    if corrupt_seal {
        seal.sig = note(owner, 1, "unrelated").sig;
    }
    let ephemeral = Keys::generate();
    EventBuilder::new(
        Kind::GiftWrap,
        encrypt(
            ephemeral.secret_key(),
            &owner.public_key(),
            seal.as_json(),
            Version::V2,
        )
        .unwrap(),
    )
    .tag(Tag::public_key(owner.public_key()))
    .finalize(&ephemeral)
    .unwrap()
}

#[tokio::test]
async fn malformed_wraps_and_third_party_injections_never_join_a_private_branch() {
    use nostr::prelude::FinalizeUnsignedEvent;
    let owner = Keys::generate();
    let sender = Keys::generate();
    let attacker = Keys::generate();
    let post = note(&owner, Timestamp::now().as_secs(), "Original");
    let first = first_rumor(&post, &sender, "real first reply");
    let id = first.id.unwrap();
    let nested = |author: &Keys, text: &str| {
        let mut value = EventBuilder::new(Kind::TextNote, text)
            .tag(
                Tag::parse([
                    "e".to_owned(),
                    post.id.to_hex(),
                    String::new(),
                    "root".to_owned(),
                    post.pubkey.to_hex(),
                ])
                .unwrap(),
            )
            .tag(
                Tag::parse([
                    "e".to_owned(),
                    id.to_hex(),
                    String::new(),
                    "reply".to_owned(),
                    sender.public_key().to_hex(),
                ])
                .unwrap(),
            )
            .tag(Tag::public_key(sender.public_key()))
            .tag(
                Tag::parse([
                    "private".to_owned(),
                    post.id.to_hex(),
                    owner.public_key().to_hex(),
                ])
                .unwrap(),
            )
            .finalize_unsigned(author.public_key());
        value.ensure_id();
        make_wrap(value, author, &owner)
    };
    let mut bad = first_rumor(&post, &sender, "malformed");
    let bad_json = bad.as_json();
    let signed = sender.sign_event(bad.clone()).unwrap();
    let mut broken = make_wrap(bad.clone(), &sender, &owner);
    broken.sig = note(&attacker, 1, "another signature").sig;
    let mut invalid = vec![
        broken,
        raw_wrap(&sender, &owner, &bad_json, true, false),
        raw_wrap(&sender, &owner, &bad_json, false, true),
        raw_wrap(&sender, &owner, &signed.as_json(), false, false),
        raw_wrap(&attacker, &owner, &bad_json, false, false),
        raw_wrap(
            &sender,
            &owner,
            &bad_json.replace("malformed", "tampered"),
            false,
            false,
        ),
        make_wrap(
            first_rumor(&note(&attacker, 1, "other post"), &sender, "different peer"),
            &sender,
            &owner,
        ),
        nested(&attacker, "third participant cannot join"),
    ];
    bad.tags.push(Tag::public_key(attacker.public_key()));
    bad.id = None;
    invalid.push(make_wrap(bad, &sender, &owner));
    // Force both a backwards arrival and an independent re-wrap of the
    // identical unsigned event. Neither can create an extra visible row.
    invalid.push(nested(&sender, "real second reply"));
    invalid.push(make_wrap(first.clone(), &sender, &owner));
    invalid.push(make_wrap(first, &sender, &owner));
    invalid.push(make_wrap(
        first_rumor(&post, &sender, "last marker"),
        &sender,
        &owner,
    ));
    let mut relay = TestRelay::run(History::Eose, invalid, false).await;
    let a = device(&owner).await;
    let window = open(&a, &post, &relay.url).await;
    let snapshot = wait_window(&window, |s| {
        s.info
            .thread
            .as_ref()
            .unwrap()
            .private_replies
            .iter()
            .any(|r| r.text == "last marker")
    })
    .await;
    let branch = snapshot.info.thread.unwrap().private_replies;
    assert_eq!(branch.len(), 3);
    let child = branch
        .iter()
        .find(|r| r.text == "real second reply")
        .unwrap();
    assert_eq!(child.parent_excerpt.as_deref(), Some("real first reply"));
    assert!(
        branch
            .iter()
            .all(|r| r.peer == sender.public_key().to_hex())
    );
    let draft = a
        .session
        .clone()
        .create_draft(reply(&post, Some(child), "nested draft"))
        .await
        .unwrap();
    for replacement in [reply(&post, None, "reparent"), common::text_post("public")] {
        assert!(matches!(
            a.session
                .clone()
                .update_draft(draft.id.clone(), draft.revision, replacement)
                .await,
            Err(SocialError::DraftConflict)
        ));
    }
    while let Ok(filter) = relay.requests.try_recv() {
        for private in &branch {
            assert!(!filter.as_json().contains(&private.id))
        }
    }
    window.close_window();
    a.engine.shutdown().await.unwrap();
    relay.shutdown().await;
}

#[tokio::test]
async fn private_history_pages_across_blinded_timestamps_and_identical_seconds() {
    let owner = Keys::generate();
    let author = Keys::generate();
    let post = note(&owner, Timestamp::now().as_secs(), "history");
    let mut events = (0..115)
        .map(|n| {
            make_wrap(
                first_rumor(&post, &author, &format!("batch {n}")),
                &author,
                &owner,
            )
        })
        .collect::<Vec<_>>();
    events.sort_by_key(|wrap| std::cmp::Reverse(wrap.created_at));
    let relay = TestRelay::run(History::Eose, events, false).await;
    let account = device(&owner).await;
    let window = open(&account, &post, &relay.url).await;
    // A complete restore has 115 distinct rows over five bounded native pages.
    let mut seen = BTreeSet::new();
    let mut back = true;
    tokio::time::timeout(Duration::from_secs(30), async {
        loop {
            let s = window.snapshot().unwrap();
            let branch = s.info.thread.unwrap().private_replies;
            assert!(branch.len() <= 24);
            seen.extend(branch.iter().map(|r| r.id.clone()));
            if seen.len() == 115 {
                break;
            }
            let earlier = branch
                .first()
                .filter(|r| r.older)
                .map(|r| (r.id.clone(), true));
            let later = branch
                .last()
                .filter(|r| r.newer)
                .map(|r| (r.id.clone(), false));
            if earlier.is_none() {
                back = false;
            } else if later.is_none() {
                back = true;
            }
            let step = if back { earlier } else { later };
            if let Some((id, older)) = step {
                let _ = window
                    .clone()
                    .page_private_replies(s.revision, id, older)
                    .await;
            }
            tokio::time::sleep(Duration::from_millis(25)).await;
        }
    })
    .await
    .expect("complete paginated private history");
    window.close_window();
    account.engine.shutdown().await.unwrap();
    relay.shutdown().await;
}

#[tokio::test]
async fn interrupted_private_send_reuses_the_two_envelopes_across_restart_and_cache_reset() {
    let author = Keys::generate();
    let sender = Keys::generate();
    let post = note(&author, Timestamp::now().as_secs(), "public post");
    let a = device(&sender).await;
    let mut relay = TestRelay::run(History::Eose, vec![], true).await;
    let window = open(&a, &post, &relay.url).await;
    let text = "Unique phrase held only inside encrypted state";
    let draft = a
        .session
        .clone()
        .create_draft(reply(&post, None, text))
        .await
        .unwrap();
    let token = format!("draft:{}:{}", draft.id, draft.revision);
    a.session
        .clone()
        .publish_draft(
            token.clone(),
            draft.id.clone(),
            draft.revision,
            SocialCancellation::new(),
        )
        .await
        .unwrap();
    let first = relay.next_published().await;
    let rumor = UnwrappedGift::from_gift_wrap(&author, &first)
        .unwrap()
        .rumor;
    let first_id = rumor.id.unwrap().to_hex();
    await_publication(&a.session, &token, Duration::from_secs(8), |r| {
        r.relays.iter().any(|d| !d.sender_copy && d.uncertain)
    })
    .await;
    let saved = rows(&window, 1).await;
    assert_eq!(saved[0].id, first_id);
    window.close_window();
    a.session.clone().reset_cache().await.unwrap();
    a.engine.shutdown().await.unwrap();
    let account_path = a._root.path().join(sender.public_key().to_hex());
    let file = std::fs::read(account_path.join("private.sqlite3")).unwrap();
    assert!(!file.windows(text.len()).any(|s| s == text.as_bytes()));
    let engine = SocialEngine::new_restricted(options(&a._root, 5000, true)).unwrap();
    let session = enable(&engine, &a.signer).await;
    session
        .clone()
        .configure_relays(vec![write_relay(&relay.url)])
        .await
        .unwrap();
    let mut delivered = vec![relay.next_published().await, relay.next_published().await];
    assert!(delivered.iter().any(|w| w.as_json() == first.as_json()));
    delivered.retain(|w| w.id != first.id);
    assert_eq!(delivered.len(), 1);
    assert_eq!(
        UnwrappedGift::from_gift_wrap(&sender, &delivered[0])
            .unwrap()
            .rumor,
        rumor
    );
    let receipt = await_publication(&session, &token, Duration::from_secs(10), |r| {
        r.state == PublicationState::Replicated
    })
    .await;
    assert!(receipt.event_id.is_none());
    let drafts: serde_json::Value = serde_json::from_str(
        &session
            .clone()
            .action_json(r#"{"kind":"drafts"}"#.into(), SocialCancellation::new())
            .await
            .unwrap(),
    )
    .unwrap();
    assert_eq!(drafts[0]["preview"], "");
    assert_eq!(drafts[0]["kind"], "private_reply");
    assert_eq!(drafts[0]["published_event"], post.id.to_hex());
    assert!(!drafts.to_string().contains(text));
    assert!(!drafts.to_string().contains(&first_id));
    session
        .clone()
        .ingest_event(post.as_json(), SocialCancellation::new())
        .await
        .unwrap();
    let reopened = session
        .clone()
        .open_thread(
            ContentTarget::Event {
                id: post.id.to_hex(),
            },
            20,
            SocialCancellation::new(),
        )
        .await
        .unwrap();
    let restored = rows(&reopened, 1).await;
    assert_eq!(restored[0].text, text);
    assert_eq!(restored[0].id, first_id);
    assert_eq!(restored[0].delivery, Some(PublicationState::Acknowledged));
    reopened.close_window();
    engine.shutdown().await.unwrap();
    relay.shutdown().await;
}

#[tokio::test]
async fn private_reply_visibility_tracks_moderation_and_lock_without_exposing_hidden_history() {
    let owner = Keys::generate();
    let sender = Keys::generate();
    let post = note(&owner, Timestamp::now().as_secs(), "Visible thread");
    let stored = make_wrap(
        first_rumor(&post, &sender, "hidden by mute"),
        &sender,
        &owner,
    );
    let relay = TestRelay::run(History::Eose, vec![stored], false).await;
    let account = device(&owner).await;
    let window = open(&account, &post, &relay.url).await;
    let mut received = rows(&window, 1).await;
    let child = received.pop().unwrap();
    account
        .session
        .clone()
        .set_moderation_settings(boop_social::ModerationSettings {
            muted_authors: vec![sender.public_key().to_hex()],
            ..Default::default()
        })
        .await
        .unwrap();
    rows(&window, 0).await;
    assert!(matches!(
        account
            .session
            .clone()
            .publish_post(
                "denied".into(),
                reply(&post, Some(&child), "blocked"),
                SocialCancellation::new()
            )
            .await,
        Err(SocialError::ContentUnavailable)
    ));
    let lookup=serde_json::json!({"kind":"private_reply_context","target":{"post_id":post.id.to_hex(),"parent_id":child.id}}).to_string();
    assert!(
        account
            .session
            .clone()
            .browse_json(lookup.clone(), SocialCancellation::new())
            .await
            .is_err()
    );
    account
        .session
        .clone()
        .set_moderation_settings(Default::default())
        .await
        .unwrap();
    rows(&window, 1).await;
    let ctx = account
        .session
        .clone()
        .browse_json(lookup.clone(), SocialCancellation::new())
        .await
        .unwrap();
    assert!(ctx.contains("hidden by mute"));
    account
        .session
        .clone()
        .set_policy(boop_social::SessionPolicy {
            unlocked: false,
            ..common::ENABLED
        })
        .unwrap();
    assert!(window.snapshot().is_err());
    assert!(
        account
            .session
            .clone()
            .browse_json(lookup, SocialCancellation::new())
            .await
            .is_err()
    );
    window.close_window();
    account.engine.shutdown().await.unwrap();
    relay.shutdown().await;
}

#[tokio::test]
async fn auth_required_reopens_only_the_inbox_on_an_isolated_connection() {
    let owner = Keys::generate();
    let sender = Keys::generate();
    let post = note(&owner, Timestamp::now().as_secs(), "Public");
    let wrap = make_wrap(
        first_rumor(&post, &sender, "Delivered behind NIP-42"),
        &sender,
        &owner,
    );
    let mut relay = TestRelay::run(History::AuthInbox(owner.public_key()), vec![wrap], false).await;
    let a = device(&owner).await;
    let window = open(&a, &post, &relay.url).await;
    assert_eq!(rows(&window, 1).await[0].text, "Delivered behind NIP-42");
    let other = a
        .session
        .clone()
        .open_thread(
            ContentTarget::Event {
                id: post.id.to_hex(),
            },
            20,
            SocialCancellation::new(),
        )
        .await
        .unwrap();
    assert_eq!(rows(&other, 1).await[0].text, "Delivered behind NIP-42");
    // Public writes must still use a connection without a reading identity.
    a.session
        .clone()
        .publish_post(
            "after-auth".into(),
            common::text_post("still public"),
            SocialCancellation::new(),
        )
        .await
        .unwrap();
    let event = relay.next_published().await;
    assert_eq!(event.kind, Kind::TextNote);
    let mut inbox_reads = 0;
    while let Ok(filter) = relay.requests.try_recv() {
        if filter
            .kinds
            .as_ref()
            .is_some_and(|k| k.contains(&Kind::GiftWrap))
        {
            inbox_reads += 1;
        }
    }
    assert_eq!(
        inbox_reads, 1,
        "two threads share a single authorized inbox"
    );
    other.close_window();
    window.close_window();
    a.engine.shutdown().await.unwrap();
    relay.shutdown().await;
}

#[tokio::test]
async fn thread_order_filters_public_branches_without_counting_or_losing_private_replies() {
    use boop_social::ReplyOrder;
    let relay = LocalRelay::builder().build();
    relay.run().await.unwrap();
    let url = relay.url().await.to_string();
    let alice = Keys::generate();
    let bob = Keys::generate();
    let post = note(&alice, Timestamp::now().as_secs(), "anchor");
    let b = device(&bob).await;
    let branch = |text: &str, at: u64| {
        EventBuilder::new(Kind::TextNote, text)
            .tag(Tag::event(post.id))
            .custom_created_at(Timestamp::from_secs(at))
            .finalize(&alice)
            .unwrap()
    };
    let older = branch("With private replies", post.created_at.as_secs() - 1);
    let newest = branch("Public only", post.created_at.as_secs());
    for event in [&older, &newest] {
        b.session
            .clone()
            .ingest_event(event.as_json(), SocialCancellation::new())
            .await
            .unwrap();
    }
    let window = open(&b, &post, &url).await;
    let snapshot = window.snapshot().unwrap();
    let initial = snapshot.info.thread.unwrap();
    assert_eq!(initial.order, ReplyOrder::Newest);
    assert_eq!(initial.replies.len(), 2);
    assert_eq!(initial.replies[0].post_id, newest.id.to_hex());
    window
        .clone()
        .order_replies(snapshot.revision, ReplyOrder::Private)
        .await
        .unwrap();
    let filtered = window.snapshot().unwrap();
    assert_eq!(filtered.posts.len(), 1);
    assert!(filtered.info.thread.unwrap().replies.is_empty());
    send(
        &b.session,
        "private-filter",
        reply(&older, None, "A private follow-up"),
    )
    .await;
    let updated = wait_window(&window, |snapshot| {
        snapshot
            .info
            .thread
            .as_ref()
            .is_some_and(|thread| thread.private_replies.len() == 1)
    })
    .await;
    let context = updated.info.thread.unwrap();
    assert_eq!(context.order, ReplyOrder::Private);
    assert_eq!(context.replies.len(), 1);
    assert_eq!(context.replies[0].post_id, older.id.to_hex());
    assert_eq!(updated.posts.len(), 2);
    assert_eq!(
        updated
            .posts
            .iter()
            .find(|p| p.id == older.id.to_hex())
            .unwrap()
            .engagement
            .known_replies,
        0
    );
    window
        .clone()
        .order_replies(updated.revision, ReplyOrder::Popular)
        .await
        .unwrap();
    let popular = window.snapshot().unwrap().info.thread.unwrap();
    assert_eq!(popular.order, ReplyOrder::Popular);
    assert_eq!(popular.replies[0].post_id, newest.id.to_hex());
    assert_eq!(popular.private_replies.len(), 1);
    window.close_window();
    b.engine.shutdown().await.unwrap();
}
