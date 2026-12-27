use super::*;

use boop_social::{FeedSource, WindowActivity};

#[rstest]
#[tokio::test]
async fn liked_feed_paginates_and_removes_withdrawn_likes_live(
    #[future(awt)] account: TestAccount,
) {
    let TestAccount {
        engine,
        session,
        signer,
        ..
    } = account;
    let now = Timestamp::now().as_secs();
    let mut posts = Vec::new();
    let mut likes = Vec::new();
    for index in 0..13 {
        let author = Keys::generate();
        let post = note(
            &author,
            now.saturating_sub(index),
            &format!("liked {index}"),
        );
        let like = EventBuilder::new(Kind::Reaction, "+")
            .tag(Tag::event(post.id))
            .finalize(&signer.0)
            .unwrap();
        session
            .clone()
            .ingest_event(post.as_json(), SocialCancellation::new())
            .await
            .unwrap();
        session
            .clone()
            .ingest_event(like.as_json(), SocialCancellation::new())
            .await
            .unwrap();
        posts.push(post);
        likes.push(like);
    }

    let window = session
        .clone()
        .open_feed(FeedSource::Liked, 4, SocialCancellation::new())
        .await
        .unwrap();
    let mut snapshot = wait_window(&window, |snapshot| snapshot.posts.len() == 4).await;
    assert!(snapshot.info.next_cached);
    while snapshot.info.next_cached {
        window.clone().load_next(snapshot.revision).await.unwrap();
        snapshot = window.snapshot().unwrap();
    }
    let visible = snapshot
        .posts
        .iter()
        .map(|post| post.id.as_str())
        .collect::<BTreeSet<_>>();
    assert_eq!(visible.len(), posts.len());
    assert!(
        posts
            .iter()
            .all(|post| visible.contains(post.id.to_hex().as_str()))
    );

    let withdrawn = EventBuilder::new(Kind::EventDeletion, "")
        .tag(Tag::event(likes[0].id))
        .finalize(&signer.0)
        .unwrap();
    session
        .clone()
        .ingest_event(withdrawn.as_json(), SocialCancellation::new())
        .await
        .unwrap();
    let updated = wait_window(&window, |snapshot| {
        snapshot
            .posts
            .iter()
            .all(|post| post.id != posts[0].id.to_hex())
    })
    .await;
    assert_eq!(updated.posts.len(), posts.len() - 1);
    window.close_window();
    engine.shutdown().await.unwrap();
}

#[rstest]
#[tokio::test]
async fn liked_feed_syncs_own_likes_and_hydrates_uncached_targets(
    #[future(awt)] account: TestAccount,
) {
    let TestAccount {
        engine,
        session,
        signer,
        ..
    } = account;
    let author = Keys::generate();
    let post = note(&author, Timestamp::now().as_secs(), "relay-only liked post");
    let like = EventBuilder::new(Kind::Reaction, "+")
        .tag(Tag::event(post.id))
        .finalize(&signer.0)
        .unwrap();
    let removed = note(&author, Timestamp::now().as_secs(), "removed like");
    let unliked = EventBuilder::new(Kind::Reaction, "❤️")
        .tag(Tag::event(removed.id))
        .finalize(&signer.0)
        .unwrap();
    let withdrawal = EventBuilder::new(Kind::EventDeletion, "")
        .tag(Tag::event(unliked.id))
        .finalize(&signer.0)
        .unwrap();
    let other_reaction = EventBuilder::new(Kind::Reaction, "😂")
        .tag(Tag::event(removed.id))
        .finalize(&signer.0)
        .unwrap();
    let other_viewer = EventBuilder::new(Kind::Reaction, "+")
        .tag(Tag::event(removed.id))
        .finalize(&author)
        .unwrap();
    let mut relay = TestRelay::run(
        History::Eose,
        vec![
            post.clone(),
            like.clone(),
            removed.clone(),
            unliked,
            withdrawal.clone(),
            other_reaction,
            other_viewer,
        ],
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
        .open_feed(FeedSource::Liked, 8, SocialCancellation::new())
        .await
        .unwrap();
    window
        .set_activity(WindowActivity::Visible, Vec::new())
        .unwrap();
    let snapshot = wait_window(&window, |snapshot| {
        snapshot
            .posts
            .iter()
            .any(|item| item.id == post.id.to_hex())
    })
    .await;
    assert_eq!(snapshot.posts.len(), 1);
    let filters = std::iter::from_fn(|| relay.requests.try_recv().ok()).collect::<Vec<_>>();
    for event in [&like, &withdrawal] {
        assert!(filters.iter().any(|filter| {
            filter.authors.as_ref().is_some_and(|authors| {
                authors.len() == 1 && authors.contains(&signer.0.public_key())
            }) && filter.match_event(event, MatchEventOptions::default())
        }));
    }
    assert!(!filters.iter().any(|filter| {
        filter
            .ids
            .as_ref()
            .is_some_and(|ids| ids.contains(&removed.id))
    }));
    window.close_window();
    engine.shutdown().await.unwrap();
    relay.shutdown().await;
}
