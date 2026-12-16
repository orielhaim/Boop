use super::*;
use crate::moderation::Moderation;
use nostr::prelude::{EventBuilder, FinalizeEvent, Keys, Tag, Timestamp};
use tokio_util::sync::CancellationToken;
use zeroize::Zeroizing;

fn operation() -> Operation {
    Operation::background(&CancellationToken::new(), None)
}

fn contacts(author: &Keys, at: u64, keys: &[PublicKey]) -> Event {
    EventBuilder::new(Kind::ContactList, "")
        .custom_created_at(Timestamp::from_secs(at))
        .tags(keys.iter().copied().map(Tag::public_key))
        .finalize(author)
        .unwrap()
}

fn open(viewer: &Keys) -> (tempfile::TempDir, AccountStore) {
    let dir = tempfile::tempdir().unwrap();
    let store = AccountStore::open(
        dir.path(),
        &viewer.public_key().to_hex(),
        Zeroizing::new(vec![42; 32]),
        16,
    )
    .unwrap();
    (dir, store)
}

async fn commit(store: &AccountStore, event: Event) {
    let mut changes = store.notification_revision.subscribe();
    store.public().unwrap().enqueue(&event).unwrap();
    tokio::time::timeout(std::time::Duration::from_secs(5), changes.changed())
        .await
        .unwrap()
        .unwrap();
}

fn moderation(blocked: &[PublicKey], muted: &[PublicKey]) -> Moderation {
    let mut state = Moderation::default();
    state
        .update_host(crate::HostModerationSnapshot {
            revision: 1,
            blocked: blocked.iter().map(|key| key.to_hex()).collect(),
            mute_list: Some(crate::HostMuteList {
                event_id: None,
                created_at: None,
                public_tags: vec![],
                private_tags: muted
                    .iter()
                    .map(|key| vec!["p".into(), key.to_hex()])
                    .collect(),
            }),
        })
        .unwrap();
    state
}

#[tokio::test]
async fn updates_one_winning_head_and_forgets_removed_edges() {
    let viewer = Keys::generate();
    let a = Keys::generate();
    let b = Keys::generate();
    let old = Keys::generate().public_key();
    let new = Keys::generate().public_key();
    let (_dir, mut store) = open(&viewer);
    let op = operation();
    commit(
        &store,
        contacts(&viewer, 10, &[a.public_key(), b.public_key()]),
    )
    .await;
    commit(&store, contacts(&a, 10, &[old])).await;
    store.refresh_graph(&op).unwrap();
    assert!(!store.graph.discover.coverage_complete);
    assert_eq!(store.graph.neighborhood().unwrap()[&old].distance(), 2);
    commit(&store, contacts(&b, 10, &[old])).await;
    store.refresh_graph(&op).unwrap();
    assert!(store.graph.discover.coverage_complete);
    commit(&store, contacts(&a, 20, &[new])).await;
    store.refresh_graph(&op).unwrap();
    assert_eq!(store.graph.neighborhood().unwrap()[&old].distance(), 2);
    assert_eq!(store.graph.neighborhood().unwrap()[&new].distance(), 2);
    assert_eq!(store.graph.inserted_edges, 5, "no complete re-ingestion");
    commit(&store, contacts(&a, 15, &[old])).await;
    commit(&store, contacts(&b, 25, &[])).await;
    store.refresh_graph(&op).unwrap();
    assert!(!store.graph.neighborhood().unwrap().contains_key(&old));
    assert_eq!(store.graph.neighborhood().unwrap()[&new].distance(), 2);
    let withdrawal = EventBuilder::new(Kind::EventDeletion, "")
        .tag(Tag::event(contacts(&a, 20, &[new]).id))
        .custom_created_at(Timestamp::from_secs(30))
        .finalize(&a)
        .unwrap();
    commit(&store, withdrawal).await;
    store.refresh_graph(&op).unwrap();
    assert!(!store.graph.neighborhood().unwrap().contains_key(&new));
    assert!(!store.graph.discover.coverage_complete);
}

#[tokio::test]
async fn muted_intermediaries_cannot_vote_for_discovery_or_enter_its_sync_frontier() {
    let viewer = Keys::generate();
    let active = Keys::generate();
    let muted = Keys::generate();
    let blocked = Keys::generate();
    let only_muted = Keys::generate().public_key();
    let shared = Keys::generate().public_key();
    let (_dir, mut store) = open(&viewer);
    let op = operation();
    let all = [
        active.public_key(),
        muted.public_key(),
        blocked.public_key(),
    ];
    commit(&store, contacts(&viewer, 10, &all)).await;
    commit(&store, contacts(&active, 11, &[shared])).await;
    for author in [&muted, &blocked] {
        commit(&store, contacts(author, 12, &[only_muted, shared])).await;
    }
    store.refresh_graph(&op).unwrap();
    let graph = &mut store.graph;
    let normal = graph.discover(1, &moderation(&[], &[]), &op).unwrap();
    assert_eq!(normal.candidates.len(), 2);
    assert_eq!(normal.neighborhood[&normal.candidates[0]].paths(), 3);
    let settings = moderation(&[blocked.public_key()], &[muted.public_key()]);
    let discover = graph.discover(2, &settings, &op).unwrap();
    assert_eq!(discover.candidates.len(), 1);
    assert_eq!(discover.candidates[0], shared);
    assert_eq!(discover.neighborhood[&shared].paths(), 1);
    assert_eq!(discover.allowed_frontier, vec![active.public_key()]);
    assert_eq!(discover.neighborhood[&only_muted].distance(), 2);
    for author in all {
        assert_eq!(discover.neighborhood[&author].distance(), 1);
    }
    assert_eq!(discover.neighborhood[&only_muted].paths(), 0);
    assert!(discover.neighborhood[&shared].influence() > 0.0);
    assert_eq!(discover.neighborhood[&only_muted].influence(), 0.0);
    let candidates = discover
        .suggest_people(vec![active.public_key(); 24], true)
        .collect::<Vec<_>>();
    assert_eq!(
        candidates,
        vec![shared],
        "the frontier cannot fill suggestion slots with existing follows"
    );
    assert!(
        discover
            .suggest_people(vec![active.public_key(); 24], false)
            .next()
            .is_none()
    );
}

#[tokio::test]
async fn personalized_rank_favors_a_concentrated_follow_and_filters_before_limiting() {
    let viewer = Keys::generate();
    let broad = Keys::generate();
    let narrow = Keys::generate();
    let distinct = Keys::generate().public_key();
    let mut many: Vec<_> = (0..MAX_DISCOVER * 3)
        .map(|_| Keys::generate().public_key())
        .collect();
    many.sort_unstable();
    let (_dir, mut store) = open(&viewer);
    commit(
        &store,
        contacts(&viewer, 1, &[broad.public_key(), narrow.public_key()]),
    )
    .await;
    commit(&store, contacts(&broad, 2, &many)).await;
    commit(&store, contacts(&narrow, 3, &[distinct])).await;
    store.refresh_graph(&operation()).unwrap();
    let discover = store
        .graph
        .discover(1, &moderation(&[], &many[..1]), &operation())
        .unwrap();
    assert_eq!(discover.candidates.len(), MAX_DISCOVER);
    assert_eq!(discover.candidates[0], distinct);
    assert_eq!(discover.candidates[1], many[1]);
    assert_eq!(*discover.candidates.last().unwrap(), many[MAX_DISCOVER - 1]);
    assert!(
        discover.neighborhood[&distinct].influence() > discover.neighborhood[&many[1]].influence()
    );
}

#[tokio::test]
async fn incomplete_lists_never_claim_full_coverage() {
    let viewer = Keys::generate();
    let contact = Keys::generate();
    let (_dir, mut store) = open(&viewer);
    let many: Vec<_> = (0..=MAX_EXPANSION_EDGES)
        .map(|_| Keys::generate().public_key())
        .collect();
    commit(&store, contacts(&viewer, 10, &[contact.public_key()])).await;
    commit(&store, contacts(&contact, 10, &many)).await;
    store.refresh_graph(&operation()).unwrap();
    let cache = &store.graph;
    assert!(cache.discover.frontier_truncated);
    assert!(!cache.discover.coverage_complete);
    assert!(
        !cache
            .graph
            .get_list_revision(&contact.public_key().to_hex(), 3)
            .unwrap()
            .complete
    );
    assert_eq!(cache.neighborhood().unwrap().len(), MAX_EXPANSION_EDGES + 2);
}

#[test]
fn rejected_future_list_does_not_count_as_an_observed_head() {
    let viewer = Keys::generate();
    let event = contacts(
        &viewer,
        Timestamp::now().as_secs() + 3600,
        &[Keys::generate().public_key()],
    );
    let mut graph = SocialGraph::new(&viewer.public_key().to_hex());
    assert!(apply_list(&mut graph, &event, public_keys(&event).into_iter(), false).is_none());
    assert!(graph.get_list_revision(graph.get_root(), 3).is_none());
}

#[tokio::test]
async fn extending_a_frontier_reuses_observed_heads_and_promotes_indirect_contacts() {
    let viewer = Keys::generate();
    let first = Keys::generate();
    let second = Keys::generate();
    let old = Keys::generate().public_key();
    let last = Keys::generate().public_key();
    let (_dir, mut store) = open(&viewer);
    let op = operation();
    commit(&store, contacts(&viewer, 10, &[first.public_key()])).await;
    commit(&store, contacts(&first, 11, &[old])).await;
    commit(&store, contacts(&second, 12, &[last])).await;
    store.refresh_graph(&op).unwrap();
    commit(&store, contacts(&first, 15, &[second.public_key()])).await;
    store.refresh_graph(&op).unwrap();
    assert_eq!(
        store.graph.neighborhood().unwrap()[&second.public_key()].distance(),
        2
    );
    assert!(!store.graph.neighborhood().unwrap().contains_key(&last));
    commit(
        &store,
        contacts(&viewer, 16, &[first.public_key(), second.public_key()]),
    )
    .await;
    store.refresh_graph(&op).unwrap();
    let cache = &store.graph;
    assert_eq!(
        cache.inserted_edges, 5,
        "an addition must not replay existing lists"
    );
    assert_eq!(
        cache.neighborhood().unwrap()[&second.public_key()].distance(),
        1
    );
    assert_eq!(cache.neighborhood().unwrap()[&last].distance(), 2);
    assert!(cache.discover.coverage_complete);
    commit(&store, contacts(&viewer, 17, &[first.public_key()])).await;
    store.refresh_graph(&op).unwrap();
    let cache = &store.graph;
    assert_eq!(
        cache.neighborhood().unwrap()[&second.public_key()].distance(),
        2
    );
    assert!(!cache.neighborhood().unwrap().contains_key(&last));
}

#[tokio::test]
async fn clipped_lists_can_be_replaced_without_losing_other_evidence() {
    let viewer = Keys::generate();
    let broad = Keys::generate();
    let narrow = Keys::generate();
    let old = Keys::generate().public_key();
    let current = Keys::generate().public_key();
    let (_dir, mut store) = open(&viewer);
    let op = operation();
    let many: Vec<_> = (0..=MAX_EXPANSION_EDGES)
        .map(|_| Keys::generate().public_key())
        .collect();
    commit(
        &store,
        contacts(&viewer, 10, &[broad.public_key(), narrow.public_key()]),
    )
    .await;
    commit(&store, contacts(&broad, 11, &many)).await;
    commit(&store, contacts(&narrow, 12, &[old])).await;
    store.refresh_graph(&op).unwrap();
    commit(&store, contacts(&narrow, 13, &[current])).await;
    store.refresh_graph(&op).unwrap();
    assert_eq!(store.graph.inserted_edges, MAX_EXPANSION_EDGES + 4);
    assert!(store.graph.discover.frontier_truncated);
    commit(&store, contacts(&broad, 14, &[current])).await;
    store.refresh_graph(&op).unwrap();
    assert!(!store.graph.discover.frontier_truncated);
    assert!(store.graph.discover.coverage_complete);
    assert_eq!(store.graph.neighborhood().unwrap().len(), 4);
    let discover = store.graph.discover(1, &moderation(&[], &[]), &op).unwrap();
    assert_eq!(discover.neighborhood[&current].paths(), 2);
}

#[tokio::test]
async fn signed_ties_keep_the_lower_id_independent_of_arrival_order() {
    let viewer = Keys::generate();
    let author = Keys::generate();
    let a = Keys::generate().public_key();
    let b = Keys::generate().public_key();
    let mut lists = [contacts(&author, 11, &[a]), contacts(&author, 11, &[b])];
    lists.sort_by_key(|event| event.id);
    let expected = *public_keys(&lists[0]).first().unwrap();
    for reverse in [true, false] {
        let (_dir, mut store) = open(&viewer);
        commit(&store, contacts(&viewer, 10, &[author.public_key()])).await;
        for index in [usize::from(reverse), usize::from(!reverse)] {
            commit(&store, lists[index].clone()).await;
            store.refresh_graph(&operation()).unwrap();
        }
        let cache = &store.graph;
        assert_eq!(cache.neighborhood().unwrap().len(), 3);
        assert_eq!(cache.neighborhood().unwrap()[&expected].distance(), 2);
        assert_eq!(
            cache
                .graph
                .get_list_revision(&author.public_key().to_hex(), 3)
                .unwrap()
                .id,
            lists[0].id.to_hex()
        );
    }
}
