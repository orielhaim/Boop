use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet};

use nostr::prelude::{Event, EventId, Filter, Kind};

use crate::SocialError;
use crate::presentation::{
    ContentTarget, PostView, ReadView, Reference, Target, post_kind, reference_filters,
    reply_references, repost_reference, resolution_filters,
};

const ANCESTOR_LIMIT: usize = 16;
const DEPTH_LIMIT: usize = 16;
const MAX_REPLIES: usize = 120;
const MAX_HINTS: usize = 8;

#[derive(Clone, Debug, PartialEq, Eq, uniffi::Record)]
pub struct ThreadView {
    pub posts: Vec<PostView>,
    pub context: ThreadContext,
}

#[derive(Clone, Debug, PartialEq, Eq, uniffi::Record)]
pub struct ThreadContext {
    pub focus: ContentTarget,
    pub focus_id: Option<String>,
    pub root: ContentTarget,
    pub root_id: Option<String>,
    pub ancestors: Vec<String>,
    pub replies: Vec<ThreadReply>,
    pub incomplete: bool,
    pub limited: bool,
}

#[derive(Clone, Debug, PartialEq, Eq, uniffi::Record)]
pub struct ThreadReply {
    pub post_id: String,
    pub parent: ContentTarget,
    pub depth: u32,
    pub detached: bool,
}

pub(crate) struct ThreadProjection {
    pub(crate) view: ThreadView,
    pub(crate) related: Vec<Filter>,
    pub(crate) poll_votes: Vec<crate::polls::VoteScope>,
    pub(crate) missing: Vec<Filter>,
    pub(crate) hints: Vec<String>,
    pub(crate) next_expiration: Option<jiff::Timestamp>,
}

pub(crate) fn build(
    view: &ReadView<'_>,
    target: &ContentTarget,
    limit: usize,
) -> Result<ThreadProjection, SocialError> {
    if !(1..=MAX_REPLIES).contains(&limit) {
        return Err(SocialError::InvalidConfiguration);
    }
    let focus = Target::parse(target)?;
    let mut context = Reconstruction::new(view);
    let focus_event = context.resolve(&focus)?;
    let focus_id = focus_event.as_ref().map(|event| event.id);
    let path = if let Some(repost) = focus_event.as_ref().and_then(repost_reference) {
        context.hint(&repost);
        let event = context.resolve(&repost.target)?;
        if event
            .as_ref()
            .is_some_and(|event| !repost.matches(event) || Some(event.id) == focus_id)
        {
            context.inconsistent = true;
            context.ancestry(&focus, focus_event.clone())?
        } else {
            context.ancestry(&repost.target, event)?
        }
    } else {
        context.ancestry(&focus, focus_event.clone())?
    };
    let (replies, mut posts) = context.replies(&path, limit)?;
    for event in path.events.iter().rev() {
        if !posts.iter().any(|post| post.id == event.id) {
            posts.push(event.clone());
        }
    }
    if let Some(event) = focus_event
        && !posts.iter().any(|post| post.id == event.id)
    {
        posts.push(event);
    }
    let projected = view.posts(&posts)?;
    context.related.extend(projected.related);
    context
        .missing
        .extend(resolution_filters(context.unavailable.iter()));
    context.missing.extend(projected.missing);
    context.hints.extend(projected.hints);
    context.hints.sort_unstable();
    context.hints.dedup();
    context.hints.truncate(MAX_HINTS);
    let mut ancestors: Vec<_> = path
        .events
        .iter()
        .rev()
        .filter(|event| Some(event.id) != focus_id)
        .map(|event| event.id.to_hex())
        .collect();
    if let Some(root_id) = path.root_id
        && Some(root_id) != focus_id
        && !ancestors.contains(&root_id.to_hex())
    {
        ancestors.insert(0, root_id.to_hex());
    }
    Ok(ThreadProjection {
        view: ThreadView {
            posts: projected.posts,
            context: ThreadContext {
                focus: focus.view(),
                focus_id: focus_id.map(|id| id.to_hex()),
                root: path.root.view(),
                root_id: path.root_id.map(|id| id.to_hex()),
                ancestors,
                replies,
                incomplete: context.inconsistent || !context.unavailable.is_empty(),
                limited: context.limited,
            },
        },
        related: dedup_filters(context.related),
        poll_votes: projected.poll_votes,
        missing: dedup_filters(context.missing),
        hints: context.hints,
        next_expiration: projected.next_expiration,
    })
}

struct Path {
    root: Target,
    root_id: Option<EventId>,
    // Focus first, followed by ancestors.
    events: Vec<Event>,
}

struct Reconstruction<'a, 'db> {
    view: &'a ReadView<'db>,
    resolved: BTreeMap<Target, Option<Event>>,
    unavailable: BTreeSet<Target>,
    related: Vec<Filter>,
    missing: Vec<Filter>,
    hints: Vec<String>,
    inconsistent: bool,
    limited: bool,
}

impl<'a, 'db> Reconstruction<'a, 'db> {
    fn new(view: &'a ReadView<'db>) -> Self {
        Self {
            view,
            resolved: BTreeMap::new(),
            unavailable: BTreeSet::new(),
            related: Vec::new(),
            missing: Vec::new(),
            hints: Vec::new(),
            inconsistent: false,
            limited: false,
        }
    }

    fn resolve(&mut self, target: &Target) -> Result<Option<Event>, SocialError> {
        if let Some(result) = self.resolved.get(target) {
            return Ok(result.clone());
        }
        let result = self
            .view
            .resolve(target)?
            .filter(|event| post_kind(event.kind));
        if result.is_none() && !matches!(target, Target::External(_)) {
            self.unavailable.insert(target.clone());
        }
        self.resolved.insert(target.clone(), result.clone());
        Ok(result)
    }

    fn hint(&mut self, reference: &Reference) {
        if self.hints.len() < MAX_HINTS
            && let Some(hint) = reference.hint(self.view.allow_loopback)
            && !self.hints.contains(&hint)
        {
            self.hints.push(hint);
        }
    }

    fn ancestry(&mut self, focus: &Target, event: Option<Event>) -> Result<Path, SocialError> {
        let mut path = Path {
            root: focus.clone(),
            root_id: None,
            events: Vec::new(),
        };
        let Some(mut cursor) = event else {
            return Ok(path);
        };
        let mut preferred = None;
        let mut seen = HashSet::new();
        for _ in 0..ANCESTOR_LIMIT {
            if !seen.insert(cursor.id) {
                self.inconsistent = true;
                break;
            }
            let links = reply_references(&cursor);
            let cursor_kind = cursor.kind;
            path.events.push(cursor);
            if let Some(root) = &links.root
                && links.explicit_root
            {
                self.hint(root);
                if preferred.is_none() {
                    preferred = Some(root.clone());
                }
            }
            let Some(parent) = links.parent else {
                break;
            };
            self.hint(&parent);
            if matches!(parent.target, Target::External(_)) {
                path.root = parent.target;
                break;
            }
            let Some(event) = self.resolve(&parent.target)? else {
                path.root = parent.target;
                break;
            };
            if !parent.matches(&event) || !valid_parent(cursor_kind, event.kind) {
                self.inconsistent = true;
                break;
            }
            cursor = event;
        }
        self.limited |= path.events.len() == ANCESTOR_LIMIT;
        if let Some(terminal) = path.events.last() {
            let links = reply_references(terminal);
            if links.parent.is_none() {
                path.root = Target::Event(terminal.id);
                path.root_id = Some(terminal.id);
            }
        }
        if let Some(root) = preferred {
            let checked = self.resolve(&root.target)?;
            match checked {
                Some(event) if root.matches(&event) && !seen.contains(&event.id) => {
                    self.inconsistent |= path.root_id.is_some();
                    if path.root_id.is_none() {
                        path.root = root.target;
                        path.root_id = Some(event.id);
                        path.events.push(event);
                    }
                }
                Some(event) if root.matches(&event) => {
                    if path.root_id.is_none() || path.root_id == Some(event.id) {
                        path.root = root.target;
                        path.root_id = Some(event.id);
                    } else {
                        self.inconsistent = true;
                    }
                }
                Some(_) => self.inconsistent = true,
                None if path.root_id.is_none() => path.root = root.target,
                None => self.inconsistent = true,
            }
        }
        if path.root_id == path.events.first().map(|event| event.id)
            && matches!(focus, Target::Address(_))
        {
            path.root = focus.clone();
        }
        Ok(path)
    }

    fn replies(
        &mut self,
        path: &Path,
        limit: usize,
    ) -> Result<(Vec<ThreadReply>, Vec<Event>), SocialError> {
        let mut root_aliases = BTreeSet::from([path.root.clone()]);
        if let Some(root) = path
            .events
            .iter()
            .find(|event| Some(event.id) == path.root_id)
        {
            root_aliases.extend(Target::aliases(root));
        }
        let mut discovered: HashMap<EventId, Event> = path
            .events
            .iter()
            .filter(|event| Some(event.id) != path.root_id)
            .map(|event| (event.id, event.clone()))
            .collect();
        let mut frontier = root_aliases.clone();
        for event in discovered.values() {
            frontier.extend(Target::aliases(event));
        }
        let root_filters = reference_filters(
            root_aliases.iter(),
            &[('E', &[1111]), ('A', &[1111]), ('I', &[1111])],
        );
        let mut filters = root_filters;
        for level in 0..DEPTH_LIMIT {
            filters.extend(reference_filters(
                frontier.iter(),
                &[('e', &[1, 1111]), ('a', &[1111]), ('i', &[1111])],
            ));
            frontier.clear();
            let max_scan = (limit * 4).max(64);
            let batch = dedup_filters(std::mem::take(&mut filters));
            let (mut next, limited) = self.view.read_related(&batch, max_scan)?;
            self.limited |= limited;
            self.related.extend(batch);
            next.sort_unstable_by_key(|event| (event.created_at, event.id));
            for event in next {
                if Some(event.id) == path.root_id || discovered.contains_key(&event.id) {
                    continue;
                }
                let links = reply_references(&event);
                if links.parent.is_none() {
                    continue;
                }
                if event.kind == Kind::Comment
                    && links
                        .root
                        .as_ref()
                        .is_none_or(|root| !root_aliases.contains(&root.target))
                {
                    continue;
                }
                if discovered.len() >= max_scan {
                    self.limited = true;
                    break;
                }
                frontier.extend(Target::aliases(&event));
                discovered.insert(event.id, event);
            }
            if frontier.is_empty() || self.limited {
                break;
            }
            if level + 1 == DEPTH_LIMIT {
                self.limited = true;
            }
        }
        let edges: HashMap<_, _> = discovered
            .values()
            .filter_map(|event| {
                let links = reply_references(event);
                Some((
                    event.id,
                    Edge {
                        parent: links.parent?,
                        root: links.root,
                        explicit_root: links.explicit_root,
                    },
                ))
            })
            .collect();
        let mut children: BTreeMap<Target, Vec<&Event>> = BTreeMap::new();
        for (id, edge) in &edges {
            children
                .entry(edge.parent.target.clone())
                .or_default()
                .push(&discovered[id]);
        }
        for events in children.values_mut() {
            events.sort_unstable_by_key(|event| (event.created_at, event.id));
        }

        let mut anchors = HashMap::new();
        for event in discovered.values().chain(path.events.iter()) {
            anchors.insert(Target::Event(event.id), event);
        }
        let root = path
            .events
            .iter()
            .find(|event| Some(event.id) == path.root_id);
        for target in &root_aliases {
            if let Some(root) = root {
                anchors.insert(target.clone(), root);
            }
        }
        let mut output = Vec::new();
        let mut events = Vec::new();
        let mut seen = HashSet::new();
        if let Some(root_id) = path.root_id {
            seen.insert(root_id);
        }
        let mut direct: Vec<_> = root_aliases
            .iter()
            .filter_map(|target| children.get(target))
            .flatten()
            .copied()
            .collect();
        direct.sort_unstable_by_key(|event| (event.created_at, event.id));
        let mut stack: Vec<_> = direct
            .into_iter()
            .rev()
            .map(|event| (event, 1_u32, false))
            .collect();
        let mut detached: Vec<_> = discovered
            .values()
            .filter(|event| {
                edges.get(&event.id).is_some_and(|edge| {
                    edge.root
                        .as_ref()
                        .is_some_and(|root| root_aliases.contains(&root.target))
                        && !anchors.contains_key(&edge.parent.target)
                        && !root_aliases.contains(&edge.parent.target)
                })
            })
            .collect();
        detached.sort_unstable_by_key(|event| (event.created_at, event.id));
        let mut detached = detached.into_iter();
        loop {
            let Some((event, depth, detached_node)) = stack
                .pop()
                .or_else(|| detached.next().map(|event| (event, 1, true)))
            else {
                break;
            };
            if !seen.insert(event.id) {
                continue;
            }
            if output.len() >= limit {
                self.limited = true;
                break;
            }
            let edge = &edges[&event.id];
            if let Some(parent) = anchors.get(&edge.parent.target)
                && (!edge.parent.matches(parent) || !valid_parent(event.kind, parent.kind))
            {
                self.inconsistent = true;
                continue;
            }
            if edge.root.as_ref().is_some_and(|root| {
                !root_aliases.contains(&root.target)
                    && (edge.explicit_root || root.target != edge.parent.target)
            }) {
                self.inconsistent = true;
                continue;
            }
            self.hint(&edge.parent);
            if let Some(root) = &edge.root {
                self.hint(root);
            }
            if detached_node && let Some(parent) = self.resolve(&edge.parent.target)? {
                if !edge.parent.matches(&parent) || !valid_parent(event.kind, parent.kind) {
                    self.inconsistent = true;
                    continue;
                }
                let parent_path = self.ancestry(&edge.parent.target, Some(parent))?;
                let same_root = match (path.root_id, parent_path.root_id) {
                    (Some(root), Some(parent_root)) => root == parent_root,
                    _ => root_aliases.contains(&parent_path.root),
                };
                if !same_root {
                    self.inconsistent = true;
                    continue;
                }
            }
            output.push(ThreadReply {
                post_id: event.id.to_hex(),
                parent: edge.parent.target.view(),
                depth,
                detached: detached_node,
            });
            events.push(event.clone());
            let mut descendants: Vec<_> = Target::aliases(event)
                .filter_map(|target| children.get(&target))
                .flatten()
                .copied()
                .collect();
            if depth as usize >= DEPTH_LIMIT {
                self.limited |= !descendants.is_empty();
                continue;
            }
            descendants.sort_unstable_by_key(|event| (event.created_at, event.id));
            stack.extend(
                descendants
                    .into_iter()
                    .rev()
                    .map(|event| (event, depth + 1, detached_node)),
            );
        }
        Ok((output, events))
    }
}

struct Edge {
    parent: Reference,
    root: Option<Reference>,
    explicit_root: bool,
}

fn valid_parent(child_kind: Kind, parent_kind: Kind) -> bool {
    match child_kind {
        Kind::TextNote => parent_kind == Kind::TextNote,
        Kind::Comment => parent_kind != Kind::TextNote && post_kind(parent_kind),
        _ => false,
    }
}

fn dedup_filters(filters: Vec<Filter>) -> Vec<Filter> {
    let mut used = HashSet::new();
    filters
        .into_iter()
        .filter(|filter| used.insert(filter.clone()))
        .collect()
}

#[cfg(test)]
mod tests {
    use std::time::Duration;

    use futures::StreamExt;
    use nostr::nips::nip10::TextNoteReplyBuilder;
    use nostr::nips::nip18::{Nip18Tag, RepostBuilder};
    use nostr::nips::nip22::CommentBuilder;
    use nostr::nips::nip25::ReactionBuilder;
    use nostr::prelude::{EventBuilder, FinalizeEvent, Keys, Tag, Timestamp};
    use rusqlite::Connection;

    use super::*;
    use crate::PostVisibility;
    use crate::storage::PublicStore;

    async fn store(public: &PublicStore, event: &Event) {
        let mut stream = public.subscribe_event(event.id).unwrap();
        public.enqueue_from(event, None).unwrap();
        let keys = tokio::time::timeout(Duration::from_secs(5), stream.next())
            .await
            .expect("native writer commits")
            .expect("subscription still open");
        assert!(!keys.is_empty());
    }

    #[tokio::test]
    async fn cached_reply_arriving_before_parent_joins_the_same_thread_after_commit() {
        let directory = tempfile::tempdir().unwrap();
        let public = PublicStore::open(directory.path(), 16, None).unwrap();
        let private = Connection::open_in_memory().unwrap();
        crate::publication::migrate(&private).unwrap();
        crate::lists::migrate(&private).unwrap();
        let author = Keys::generate();
        let viewer = Keys::generate();
        let root = EventBuilder::new(Kind::TextNote, "root")
            .finalize(&author)
            .unwrap();
        let parent = TextNoteReplyBuilder::new("parent", &root)
            .finalize(&viewer)
            .unwrap();
        let nested = TextNoteReplyBuilder::new("nested", &parent)
            .root(&root)
            .finalize(&author)
            .unwrap();
        let target = Target::Event(root.id).view();
        store(&public, &nested).await;
        store(&public, &root).await;
        {
            let read = ReadView::new(&public.db, &private, viewer.public_key(), false).unwrap();
            let result = build(&read, &target, 20).unwrap();
            assert_eq!(result.view.context.root_id, Some(root.id.to_hex()));
            assert!(result.view.context.incomplete);
            assert_eq!(
                result.view.context.replies,
                [ThreadReply {
                    post_id: nested.id.to_hex(),
                    parent: Target::Event(parent.id).view(),
                    depth: 1,
                    detached: true,
                }]
            );
            assert!(result.missing.iter().any(|filter| {
                filter
                    .ids
                    .as_ref()
                    .is_some_and(|ids| ids.contains(&parent.id))
            }));
        }
        store(&public, &parent).await;
        let read = ReadView::new(&public.db, &private, viewer.public_key(), false).unwrap();
        let result = build(&read, &target, 20).unwrap();
        assert!(!result.view.context.incomplete);
        assert_eq!(
            result.view.context.replies,
            [
                ThreadReply {
                    post_id: parent.id.to_hex(),
                    parent: target,
                    depth: 1,
                    detached: false
                },
                ThreadReply {
                    post_id: nested.id.to_hex(),
                    parent: Target::Event(parent.id).view(),
                    depth: 2,
                    detached: false,
                },
            ]
        );
        assert_eq!(result.view.posts.len(), 3);
    }

    #[tokio::test]
    async fn known_parent_from_another_thread_does_not_attach_detached_reply() {
        let directory = tempfile::tempdir().unwrap();
        let public = PublicStore::open(directory.path(), 16, None).unwrap();
        let private = Connection::open_in_memory().unwrap();
        crate::publication::migrate(&private).unwrap();
        crate::lists::migrate(&private).unwrap();
        let author = Keys::generate();
        let root = EventBuilder::new(Kind::TextNote, "selected thread")
            .finalize(&author)
            .unwrap();
        let foreign_root = EventBuilder::new(Kind::TextNote, "foreign thread")
            .finalize(&author)
            .unwrap();
        let foreign_parent = TextNoteReplyBuilder::new("foreign parent", &foreign_root)
            .finalize(&author)
            .unwrap();
        let misplaced = TextNoteReplyBuilder::new("misplaced", &foreign_parent)
            .root(&root)
            .finalize(&author)
            .unwrap();
        for event in [&root, &foreign_root, &foreign_parent, &misplaced] {
            store(&public, event).await;
        }

        let read = ReadView::new(&public.db, &private, author.public_key(), false).unwrap();
        let result = build(&read, &Target::Event(root.id).view(), 20).unwrap();

        assert!(result.view.context.incomplete);
        assert!(result.view.context.replies.is_empty());
    }

    #[tokio::test]
    async fn projection_uses_signed_article_context_and_keeps_withdrawn_content_out_of_previews() {
        let directory = tempfile::tempdir().unwrap();
        let public = PublicStore::open(directory.path(), 16, None).unwrap();
        let private = Connection::open_in_memory().unwrap();
        crate::publication::migrate(&private).unwrap();
        crate::lists::migrate(&private).unwrap();
        let author = Keys::generate();
        let viewer = Keys::generate();
        let article = EventBuilder::new(Kind::LongFormTextNote, "**original**")
            .tag(Tag::identifier("article"))
            .finalize(&author)
            .unwrap();
        let comment = CommentBuilder::new("comment", &article)
            .root(&article)
            .finalize(&viewer)
            .unwrap();
        let another_article = EventBuilder::new(Kind::LongFormTextNote, "Unrelated")
            .tag(Tag::identifier("other"))
            .finalize(&author)
            .unwrap();
        let conflicting = CommentBuilder::new("wrong thread", &article)
            .root(&another_article)
            .finalize(&viewer)
            .unwrap();
        let quote = EventBuilder::new(Kind::TextNote, "my quote")
            .tag(Tag::from(Nip18Tag::QuoteAddress {
                coordinate: article.coordinate().unwrap(),
                relay_hint: None,
            }))
            .finalize(&viewer)
            .unwrap();
        let reaction = ReactionBuilder::new(&article, "+")
            .finalize(&viewer)
            .unwrap();
        let repost = RepostBuilder::new(&article).finalize(&viewer).unwrap();
        let withdrawal = EventBuilder::new(Kind::EventDeletion, "")
            .tag(Tag::event(article.id))
            .finalize(&author)
            .unwrap();
        let timestamp = Timestamp::now();
        let mut profiles: Vec<_> = (0..5)
            .map(|index| {
                EventBuilder::new(
                    Kind::Metadata,
                    serde_json::json!({"name": format!("profile {index}")}).to_string(),
                )
                .custom_created_at(timestamp)
                .finalize(&author)
                .unwrap()
            })
            .collect();
        profiles.sort_unstable_by_key(|profile| profile.id);
        let profile_winner = profiles[0].id.to_hex();
        for event in [
            &article,
            &comment,
            &another_article,
            &conflicting,
            &quote,
            &reaction,
            &repost,
        ] {
            store(&public, event).await;
        }
        for profile in &profiles {
            store(&public, profile).await;
        }
        let target = Target::Address(article.coordinate().unwrap()).view();
        {
            let read = ReadView::new(&public.db, &private, viewer.public_key(), false).unwrap();
            let result = build(&read, &target, 20).unwrap();
            assert_eq!(
                result
                    .view
                    .context
                    .replies
                    .iter()
                    .map(|reply| &reply.post_id)
                    .collect::<Vec<_>>(),
                [&comment.id.to_hex()]
            );
            let article_view = result
                .view
                .posts
                .iter()
                .find(|post| post.id == article.id.to_hex())
                .unwrap();
            assert_eq!(
                article_view.author.metadata_event_id.as_deref(),
                Some(profile_winner.as_str())
            );
            assert_eq!(article_view.engagement.known_quotes, 1);
            assert_eq!(article_view.engagement.known_replies, 1);
            assert_eq!(article_view.engagement.known_reposts, 1);
            assert_eq!(article_view.engagement.your_reactions[0].text, "❤️");
            let repost_thread = build(&read, &Target::Event(repost.id).view(), 20).unwrap();
            assert_eq!(
                repost_thread.view.context.focus_id,
                Some(repost.id.to_hex())
            );
            assert_eq!(
                repost_thread.view.context.root_id,
                Some(article.id.to_hex())
            );
        }
        store(&public, &withdrawal).await;
        let read = ReadView::new(&public.db, &private, viewer.public_key(), false).unwrap();
        let view = read.posts(&[quote, article.clone()]).unwrap();
        let quote = view.posts[0]
            .quote
            .as_ref()
            .unwrap()
            .preview
            .as_ref()
            .unwrap();
        assert_eq!(quote.visibility, PostVisibility::Withdrawn);
        assert_eq!(quote.excerpt, None);
        assert_eq!(view.posts[1].content, None);
        assert!(read.event(article.id).unwrap().is_some());
    }
}
