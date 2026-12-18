use std::collections::{BTreeMap, BTreeSet, HashSet, VecDeque};
use std::ops::ControlFlow;

use nostr::prelude::{Event, EventId, Filter, Kind, MatchEventOptions, Timestamp};

use crate::SocialError;
use crate::presentation::{
    ContentTarget, MAX_TAG_INDEX_BYTES, PostView, ReadView, Reference, Target, post_kind,
    reference_filters, reply_references, repost_reference, resolution_filters,
};
use crate::runtime::Operation;
use crate::storage::{event_from_note, native_filter, public_error};
use std::cmp::Reverse;

const ANCESTOR_LIMIT: usize = 16;
const MAX_REPLIES: usize = 120;
const MAX_THREAD_ITEMS: usize = 120;
const MAX_HINTS: usize = 8;
const SIBLING_BATCH: usize = 32;
const SIBLING_CACHE_SIZE: usize = 8;
const PARENT_TAGS: &[(char, &[u16])] = &[('e', &[1, 1111]), ('a', &[1111]), ('i', &[1111])];
const ROOT_TAGS: &[(char, &[u16])] = &[('e', &[1]), ('E', &[1111]), ('A', &[1111]), ('I', &[1111])];

#[derive(Clone, Debug, PartialEq, Eq, uniffi::Record)]
pub struct ThreadView {
    pub posts: Vec<PostView>,
    pub context: ThreadContext,
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, uniffi::Enum, serde::Serialize)]
#[serde(rename_all = "snake_case")]
pub enum ReplyOrder {
    #[default]
    Newest,
    Popular,
    Private,
}

#[derive(Clone, Debug, PartialEq, Eq, uniffi::Record, serde::Serialize)]
pub struct ThreadContext {
    pub order: ReplyOrder,
    pub focus: ContentTarget,
    pub focus_id: Option<String>,
    pub root: ContentTarget,
    pub root_id: Option<String>,
    pub ancestors: Vec<String>,
    pub replies: Vec<ThreadReply>,
    pub outgoing_replies: Vec<crate::publication::OutgoingReply>,
    pub private_replies: Vec<crate::PrivateReply>,
    /// A reference is missing or does not agree with the reconstructed ancestry.
    pub incomplete: bool,
    /// Known ancestry or replies extend beyond the current projection.
    pub limited: bool,
}

#[derive(Clone, Debug, PartialEq, Eq, uniffi::Record, serde::Serialize)]
pub struct ThreadReply {
    pub post_id: String,
    pub parent: ContentTarget,
    pub depth: u32,
    pub detached: bool,
}

pub(crate) struct ThreadProjection {
    pub(crate) view: ThreadView,
    pub(crate) root_author: Option<nostr::prelude::PublicKey>,
    pub(crate) related: Vec<Filter>,
    pub(crate) dependencies: Vec<Filter>,
    pub(crate) watched: Vec<Filter>,
    pub(crate) poll_votes: Vec<crate::polls::VoteScope>,
    pub(crate) missing: Vec<Filter>,
    pub(crate) hints: Vec<String>,
    pub(crate) next_expiration: Option<jiff::Timestamp>,
    pub(crate) next_cached: bool,
    pub(crate) previous_cached: bool,
    pub(crate) pending: crate::window::PendingContent,
    pub(crate) navigation_target: Option<String>,
    pub(crate) live: Vec<Filter>,
}

pub(crate) enum ThreadCommand {
    Next,
    Previous,
    Reveal(Option<EventId>),
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum PageDirection {
    Next,
    Previous,
}

#[derive(Clone, Default)]
pub(crate) struct ThreadLayout {
    pub(crate) order: ReplyOrder,
    start: Option<EventId>,
    anchor: Option<EventId>,
    count: usize,
    pending_page: Option<PageDirection>,
    initialized: bool,
    accepted: bool,
    next_cached: bool,
    retained: Vec<Position>,
    context: Option<ThreadContext>,
    supplemental: Vec<EventId>,
    pending: PendingReplies,
    pub(crate) private_cursors: BTreeMap<String, crate::private_replies::Cursor>,
}

#[derive(Clone, Default)]
struct PendingReplies {
    accepted: u64,
    scanned: u64,
    last: u64,
    observed: BTreeMap<u64, EventId>,
    capped: bool,
}

impl ThreadLayout {
    pub(crate) fn set_anchor(&mut self, id: EventId) {
        self.anchor = Some(id);
    }

    pub(crate) fn anchor(&self) -> Option<String> {
        self.anchor.map(|id| id.to_hex())
    }

    pub(crate) fn pending_scan_incomplete(&self) -> bool {
        self.pending.scanned < self.pending.last
    }

    pub(crate) fn waiting_for_page(&self) -> bool {
        self.pending_page.is_some()
    }

    pub(crate) fn finish_page_request(&mut self) {
        self.pending_page = None;
    }

    pub(crate) fn discard_missing(&mut self, view: &ReadView<'_>) {
        let cached = |id: EventId| {
            view.db
                .get_notekey_by_id(&view.transaction, id.as_bytes())
                .is_ok()
        };
        self.retained.retain(|position| cached(position.id));
        self.supplemental.retain(|id| cached(*id));
        self.start = self.start.filter(|id| cached(*id));
        self.anchor = self.anchor.filter(|id| cached(*id));
        self.next_cached = false;
        self.pending = PendingReplies::default();
    }
}

pub(crate) fn project(
    view: &ReadView<'_>,
    target: &ContentTarget,
    page: usize,
    layout: &mut ThreadLayout,
    command: Option<ThreadCommand>,
    operation: &Operation,
) -> Result<ThreadProjection, SocialError> {
    operation.check()?;
    let focus = Target::parse(target)?;
    let mut context = Reconstruction::new(view, operation);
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
    let root = path
        .events
        .iter()
        .find(|event| Some(event.id) == path.root_id);
    let fixed = path
        .events
        .iter()
        .chain(focus_event.iter())
        .map(|event| event.id)
        .collect::<HashSet<_>>();
    // Validate NIP-10/NIP-22 roots against the entire conversation, but only
    // traverse the branch opened by the user. Ancestors are fixed context.
    let branch = path
        .events
        .first()
        .filter(|event| Some(event.id) != path.root_id && reply_references(event).parent.is_some());
    let mut walk = Traversal::new(view, operation, &path.root, root, branch, layout.order);
    let revealing = matches!(command, Some(ThreadCommand::Reveal(_)));
    let mut pending_ids = if layout.order == ReplyOrder::Private
        || matches!(&command, Some(ThreadCommand::Reveal(Some(_))))
    {
        Vec::new()
    } else {
        walk.pending_replies(&mut layout.pending, revealing)?
    };
    let navigation_id = match &command {
        Some(ThreadCommand::Reveal(Some(id))) => Some(*id),
        Some(ThreadCommand::Reveal(None)) => pending_ids.first().copied(),
        _ => None,
    };
    let passive = command.is_none();
    let frozen_context = (!revealing && layout.order != ReplyOrder::Private)
        .then(|| layout.context.clone())
        .flatten();
    let navigation_target = navigation_id.map(|id| id.to_hex());
    let supplemental = if let Some(id) = navigation_id {
        let target = Target::Event(id);
        let event = context.resolve(&target)?;
        let branch = context.ancestry(&target, event)?;
        branch
            .events
            .iter()
            .rev()
            .filter(|event| event.id != id)
            .map(|event| event.id)
            .take(ANCESTOR_LIMIT)
            .collect()
    } else if revealing {
        Vec::new()
    } else {
        layout.supplemental.clone()
    };
    let mut context_ids = if let Some(context) = &frozen_context {
        context
            .ancestors
            .iter()
            .chain(context.focus_id.iter())
            .filter_map(|id| EventId::from_hex(id).ok())
            .collect::<HashSet<_>>()
    } else {
        fixed.clone()
    };
    context_ids.extend(supplemental.iter().copied());
    let reply_limit = MAX_THREAD_ITEMS.saturating_sub(context_ids.len()).max(page);
    let was_waiting_for_page = layout.pending_page.is_some()
        || matches!(command, Some(ThreadCommand::Next | ThreadCommand::Previous));
    let previously_retained: HashSet<_> =
        layout.retained.iter().map(|position| position.id).collect();
    let page = if layout.order == ReplyOrder::Private {
        walk.private_page(layout, command, page, &fixed, reply_limit)?
    } else {
        walk.page(layout, command, page, &fixed, navigation_id, reply_limit)?
    };
    let pagination_completed = was_waiting_for_page
        && layout.pending_page.is_none()
        && page
            .rows
            .iter()
            .any(|position| !previously_retained.contains(&position.id));
    if revealing {
        layout.supplemental = supplemental.clone();
    }
    let mut replies = Vec::new();
    let mut supplemental_replies = Vec::new();
    let mut posts = Vec::new();
    let mut retained = HashSet::new();
    let mut child_targets = BTreeSet::new();
    for position in &page.rows {
        let event = walk.event(position.id)?;
        let links = reply_references(&event);
        let parent = links.parent.expect("reply position has a parent");
        context.hint(&parent);
        if let Some(root) = links.root {
            context.hint(&root);
        }
        if position.detached && position.depth == 1 {
            context.resolve(&parent.target)?;
        }
        replies.push(ThreadReply {
            post_id: event.id.to_hex(),
            parent: parent.target.view(),
            depth: position.depth,
            detached: position.detached,
        });
        child_targets.extend(Target::aliases(&event));
        retained.insert(event.id);
        posts.push(event);
    }
    let mut reply_ids: HashSet<_> = page.rows.iter().map(|position| position.id).collect();
    for id in &layout.supplemental {
        if fixed.contains(id) || !reply_ids.insert(*id) {
            continue;
        }
        let Some(position) = walk.position(*id)? else {
            continue;
        };
        let event = walk.event(*id)?;
        let Some(parent) = reply_references(&event).parent else {
            continue;
        };
        context.hint(&parent);
        supplemental_replies.push(ThreadReply {
            post_id: event.id.to_hex(),
            parent: parent.target.view(),
            depth: position.depth,
            detached: position.detached,
        });
        child_targets.extend(Target::aliases(&event));
        retained.insert(event.id);
        posts.push(event);
    }
    supplemental_replies.append(&mut replies);
    let mut replies = supplemental_replies;
    let context_events = if let Some(context) = &frozen_context {
        let mut ids = context.ancestors.clone();
        ids.extend(layout.supplemental.iter().map(EventId::to_hex));
        ids.extend(context.focus_id.clone());
        let mut events = Vec::new();
        for id in &ids {
            let id = EventId::from_hex(id).map_err(|_| SocialError::PublicStorage)?;
            if let Some(event) = view.event(id)? {
                events.push(event);
            }
        }
        events
    } else {
        let mut events: Vec<_> = path
            .events
            .iter()
            .rev()
            .chain(focus_event.iter())
            .cloned()
            .collect();
        for id in &layout.supplemental {
            if !events.iter().any(|event| event.id == *id)
                && let Some(event) = view.event(*id)?
            {
                events.push(event);
            }
        }
        events
    };
    for event in &context_events {
        child_targets.extend(Target::aliases(event));
        if retained.insert(event.id) {
            posts.push(event.clone());
        }
    }
    // Merge our own newly indexed replies into this window without accepting
    // anyone else's pending arrivals or moving the reader's scroll anchor.
    let mut merged = false;
    if !revealing && !pending_ids.is_empty() {
        let local = crate::publication::states_for_events(view.private, &pending_ids)?;
        for &id in pending_ids.iter().rev() {
            if !local.contains_key(&id) || retained.contains(&id) {
                continue;
            }
            let event = walk.event(id)?;
            if event.pubkey != view.viewer {
                continue;
            }
            let Some(parent) = reply_references(&event).parent else {
                continue;
            };
            let Some(parent_event) = posts.iter().find(|post| parent.target.matches(post)) else {
                continue;
            };
            let (index, depth) = if Some(parent_event.id) == focus_id {
                (0, 1)
            } else if let Some(index) = replies
                .iter()
                .position(|row| row.post_id == parent_event.id.to_hex())
            {
                (index + 1, replies[index].depth.saturating_add(1))
            } else {
                continue;
            };
            retained.insert(id);
            child_targets.extend(Target::aliases(&event));
            replies.insert(
                index,
                ThreadReply {
                    post_id: id.to_hex(),
                    parent: parent.target.view(),
                    depth,
                    detached: false,
                },
            );
            posts.push(event);
            merged = true;
        }
        pending_ids.retain(|id| !retained.contains(id));
    }
    for alias in &walk.aliases {
        child_targets.remove(alias);
    }
    for missing in &walk.watched {
        context.resolve(missing)?;
    }
    let projected = view.posts(&posts)?;
    let visible: HashSet<_> = projected.posts.iter().map(|post| post.id.clone()).collect();
    replies.retain(|reply| visible.contains(&reply.post_id));
    operation.check()?;
    let related = reference_filters(child_targets.iter(), PARENT_TAGS);
    let missing = resolution_filters(context.unavailable.iter());
    let dependencies = projected
        .related
        .into_iter()
        .chain(projected.missing)
        .collect();
    context.hints.extend(projected.hints);
    for event in root.into_iter().chain(focus_event.as_ref()) {
        context.hints.extend(observed_relay_hints(view, event.id)?);
    }
    context.hints.sort_unstable();
    context.hints.dedup();
    context.hints.truncate(MAX_HINTS);
    let ancestors = path
        .events
        .iter()
        .rev()
        .filter(|event| Some(event.id) != focus_id)
        .map(|event| event.id.to_hex())
        .collect();
    let current_context = ThreadContext {
        order: layout.order,
        focus: focus.view(),
        focus_id: focus_id.map(|id| id.to_hex()),
        root: path.root.view(),
        root_id: path.root_id.map(|id| id.to_hex()),
        ancestors,
        replies,
        outgoing_replies: Vec::new(),
        private_replies: Vec::new(),
        incomplete: context.inconsistent || walk.inconsistent || !context.unavailable.is_empty(),
        limited: context.limited || page.next_cached || page.previous_cached,
    };
    let (thread_context, unresolved_context) = if let Some(mut previous) = frozen_context {
        let unresolved = current_context
            .ancestors
            .iter()
            .any(|id| !previous.ancestors.contains(id))
            || (current_context.root_id.is_some() && current_context.root_id != previous.root_id);
        if pagination_completed || merged {
            previous.replies = current_context.replies;
            previous.limited = current_context.limited;
        } else {
            previous
                .replies
                .retain(|reply| visible.contains(reply.post_id.as_str()));
        }
        previous
            .ancestors
            .retain(|id| visible.contains(id.as_str()));
        if previous
            .focus_id
            .as_ref()
            .is_some_and(|id| !visible.contains(id.as_str()))
        {
            previous.focus_id = None;
        }
        if previous
            .root_id
            .as_ref()
            .is_some_and(|id| !visible.contains(id.as_str()))
        {
            previous.root_id = None;
        }
        (previous, unresolved)
    } else {
        (current_context, false)
    };
    let pending = crate::window::PendingContent {
        count: pending_ids.len().min(crate::window::PENDING_LIMIT) as u32,
        more: pending_ids.len() > crate::window::PENDING_LIMIT
            || (!pending_ids.is_empty() && layout.pending_scan_incomplete())
            || unresolved_context,
        eligibility_changed: false,
    };
    if !projected.posts.is_empty() && !layout.accepted {
        layout.accepted = true;
    }
    if !passive || pagination_completed || layout.context.is_none() {
        layout.context = layout.accepted.then(|| thread_context.clone());
    }
    Ok(ThreadProjection {
        view: ThreadView {
            posts: projected.posts,
            context: thread_context,
        },
        root_author: root
            .map(|event| event.pubkey)
            .or_else(|| focus_event.as_ref().map(|event| event.pubkey)),
        related: dedup_filters(related),
        dependencies: dedup_filters(dependencies),
        watched: {
            let mut filters = resolution_filters(context.watched.iter());
            if !context.address_kinds.is_empty() {
                filters.push(Filter::new().kinds(context.address_kinds));
            }
            filters
        },
        poll_votes: projected.poll_votes,
        missing: dedup_filters(missing),
        hints: context.hints,
        next_expiration: projected.next_expiration,
        next_cached: page.next_cached,
        previous_cached: page.previous_cached,
        pending,
        navigation_target,
        live: walk.root_filters(),
    })
}

fn observed_relay_hints(view: &ReadView<'_>, id: EventId) -> Result<Vec<String>, SocialError> {
    let note = match view.db.get_note_by_id(&view.transaction, id.as_bytes()) {
        Ok(note) => note,
        Err(nostrdb::Error::NotFound) => return Ok(Vec::new()),
        Err(error) => return Err(public_error(error)),
    };
    Ok(note
        .relays(&view.transaction)
        .take(MAX_HINTS * 2)
        .filter_map(|relay| crate::relay::canonical_url(relay, view.allow_loopback).ok())
        .take(MAX_HINTS)
        .collect())
}

struct Path {
    root: Target,
    root_id: Option<EventId>,
    // Focus first, followed by retained ancestors and the root.
    events: Vec<Event>,
}

struct Reconstruction<'a, 'db> {
    view: &'a ReadView<'db>,
    operation: &'a Operation,
    watched: BTreeSet<Target>,
    address_kinds: BTreeSet<Kind>,
    unavailable: BTreeSet<Target>,
    hints: Vec<String>,
    inconsistent: bool,
    limited: bool,
}

impl<'a, 'db> Reconstruction<'a, 'db> {
    fn new(view: &'a ReadView<'db>, operation: &'a Operation) -> Self {
        Self {
            view,
            operation,
            watched: BTreeSet::new(),
            address_kinds: BTreeSet::new(),
            unavailable: BTreeSet::new(),
            hints: Vec::new(),
            inconsistent: false,
            limited: false,
        }
    }

    fn resolve(&mut self, target: &Target) -> Result<Option<Event>, SocialError> {
        self.operation.check()?;
        let result = self
            .view
            .resolve(target)?
            .filter(|event| post_kind(event.kind));
        // Keep watches for retained ancestry and replaceable targets. An event ID
        // cannot change after commit, so the omitted part of a deep path needs no
        // exact-ID watch except for the first missing parent.
        if result.is_none() && !matches!(target, Target::External(_)) {
            self.unavailable.insert(target.clone());
        }
        if self.watched.len() < ANCESTOR_LIMIT {
            self.watched.insert(target.clone());
        } else if let Target::Address(address) = target {
            self.address_kinds.insert(address.kind);
        }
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
        let mut cycle = Cycle::new(cursor.id);
        loop {
            let links = reply_references(&cursor);
            let cursor_kind = cursor.kind;
            if path.events.len() < ANCESTOR_LIMIT {
                path.events.push(cursor.clone());
            } else {
                self.limited = true;
            }
            if let Some(root) = &links.root
                && links.explicit_root
            {
                self.hint(root);
                if preferred.is_none() {
                    preferred = Some(root.clone());
                }
            }
            let Some(parent) = links.parent else {
                path.root = if path
                    .events
                    .first()
                    .is_some_and(|event| event.id == cursor.id)
                    && matches!(focus, Target::Address(_))
                {
                    focus.clone()
                } else {
                    Target::Event(cursor.id)
                };
                path.root_id = Some(cursor.id);
                if path.events.last().is_none_or(|event| event.id != cursor.id) {
                    path.events.push(cursor);
                }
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
            if !parent.matches(&event)
                || !valid_parent(cursor_kind, event.kind)
                || cycle.repeats(event.id)
            {
                self.inconsistent = true;
                break;
            }
            cursor = event;
        }
        if let Some(root) = preferred {
            let checked = self.resolve(&root.target)?;
            match checked {
                Some(event) if root.matches(&event) => {
                    if let Some(root_id) = path.root_id {
                        if root_id == event.id {
                            path.root = root.target;
                        } else {
                            self.inconsistent = true;
                        }
                    } else {
                        path.root = root.target;
                        path.root_id = Some(event.id);
                        if !path.events.iter().any(|ancestor| ancestor.id == event.id) {
                            path.events.push(event);
                        }
                    }
                }
                Some(_) => self.inconsistent = true,
                None if path.root_id.is_none() => path.root = root.target,
                None => self.inconsistent = true,
            }
        }
        Ok(path)
    }
}

// Brent's cycle detection follows parent links using constant space even for
// paths much deeper than the displayed ancestry.
struct Cycle {
    checkpoint: EventId,
    power: usize,
    distance: usize,
}

impl Cycle {
    fn new(checkpoint: EventId) -> Self {
        Self {
            checkpoint,
            power: 1,
            distance: 0,
        }
    }

    fn repeats(&mut self, next: EventId) -> bool {
        self.distance += 1;
        if next == self.checkpoint {
            return true;
        }
        if self.distance == self.power {
            self.checkpoint = next;
            self.power = self.power.saturating_mul(2);
            self.distance = 0;
        }
        false
    }
}

#[derive(Clone, Copy)]
struct Position {
    id: EventId,
    depth: u32,
    detached: bool,
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum Siblings {
    Attached,
    Detached,
    Children(EventId),
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum Direction {
    Forward,
    Backward,
}

// Sort siblings, never their descendants, so an answer cannot precede its parent.
#[derive(Clone, Copy, Debug, Eq, PartialEq, Ord, PartialOrd)]
struct ReplyKey {
    score: Reverse<u64>,
    time: Reverse<u64>,
    id: EventId,
}

struct SiblingBatch {
    group: Siblings,
    direction: Direction,
    after: Option<ReplyKey>,
    keys: VecDeque<ReplyKey>,
}

struct ReplyPage {
    rows: Vec<Position>,
    next_cached: bool,
    previous_cached: bool,
}

struct Traversal<'a, 'db> {
    read: &'a ReadView<'db>,
    operation: &'a Operation,
    aliases: BTreeSet<Target>,
    root: Option<&'a Event>,
    branch: Option<&'a Event>,
    order: ReplyOrder,
    batches: VecDeque<SiblingBatch>,
    watched: BTreeSet<Target>,
    inconsistent: bool,
    include_pending: bool,
}

impl<'a, 'db> Traversal<'a, 'db> {
    fn new(
        read: &'a ReadView<'db>,
        operation: &'a Operation,
        target: &Target,
        root: Option<&'a Event>,
        branch: Option<&'a Event>,
        order: ReplyOrder,
    ) -> Self {
        let mut aliases = BTreeSet::from([target.clone()]);
        aliases.extend(root.into_iter().flat_map(Target::aliases));
        Self {
            read,
            operation,
            aliases,
            root,
            branch,
            order,
            batches: VecDeque::new(),
            watched: BTreeSet::new(),
            inconsistent: false,
            include_pending: false,
        }
    }

    fn root_filters(&self) -> Vec<Filter> {
        let mut filters = self.attached_filters();
        filters.extend(reference_filters(self.aliases.iter(), ROOT_TAGS));
        dedup_filters(filters)
    }

    fn attached_filters(&self) -> Vec<Filter> {
        if let Some(branch) = self.branch {
            let aliases: BTreeSet<_> = Target::aliases(branch).collect();
            reference_filters(aliases.iter(), PARENT_TAGS)
        } else {
            reference_filters(self.aliases.iter(), PARENT_TAGS)
        }
    }

    fn attached(&self, parent: &Target) -> bool {
        self.branch.map_or_else(
            || self.aliases.contains(parent),
            |event| parent.matches(event),
        )
    }

    fn pending_replies(
        &mut self,
        pending: &mut PendingReplies,
        reveal: bool,
    ) -> Result<Vec<EventId>, SocialError> {
        const SCAN_BUDGET: u64 = 4096;
        let (accepted, last) = self.read.arrival_bounds();
        if pending.accepted != accepted {
            *pending = PendingReplies {
                accepted,
                scanned: accepted,
                ..PendingReplies::default()
            };
        }
        pending.last = last;
        let now = crate::time::to_nostr(crate::time::now());
        let mut traversal = Self {
            read: self.read,
            operation: self.operation,
            aliases: self.aliases.clone(),
            root: self.root,
            branch: self.branch,
            order: self.order,
            batches: VecDeque::new(),
            watched: BTreeSet::new(),
            inconsistent: false,
            include_pending: true,
        };
        let mut chunk = Vec::with_capacity(64);
        let through = last.min(pending.scanned.saturating_add(SCAN_BUDGET));
        let range = if reveal && through < last {
            last - SCAN_BUDGET + 1..=last
        } else {
            pending.scanned + 1..=through
        };
        let previously_capped = pending.capped;
        pending.capped = false;
        let cached = std::mem::take(&mut pending.observed);
        for (index, key) in cached.into_keys().chain(range).enumerate() {
            if index.is_multiple_of(64) {
                self.operation.check()?;
            }
            let note = self
                .read
                .db
                .get_note_by_key(&self.read.transaction, nostrdb::NoteKey::new(key))
                .map_err(public_error)?;
            if !matches!(note.kind(), 1 | 1111)
                || note.tags().count() == 0
                || !self.read.is_pending(&note)
            {
                continue;
            }
            let event = event_from_note(&note)?;
            let links = reply_references(&event);
            if links.parent.is_none()
                || links.explicit_root
                    && !links
                        .root
                        .as_ref()
                        .is_some_and(|root| self.aliases.contains(&root.target))
                || event.is_expired_at(now)
                || !self.read.permits_post(&event)
                || traversal.position(event.id)?.is_none()
            {
                continue;
            }
            chunk.push((key, event));
            if chunk.len() == 64 {
                self.collect_unwithdrawn(&mut chunk, pending)?;
            }
        }
        self.collect_unwithdrawn(&mut chunk, pending)?;
        if previously_capped && pending.observed.len() <= crate::window::PENDING_LIMIT {
            pending.scanned = accepted;
        } else {
            pending.scanned = through;
            pending.capped |= previously_capped;
        }
        if reveal && pending.observed.is_empty() && through < last {
            return Err(SocialError::Busy);
        }
        Ok(pending.observed.values().rev().copied().collect())
    }

    fn collect_unwithdrawn(
        &self,
        events: &mut Vec<(u64, Event)>,
        pending: &mut PendingReplies,
    ) -> Result<(), SocialError> {
        if events.is_empty() {
            return Ok(());
        }
        let targets: Vec<_> = events.iter().map(|(_, event)| event).collect();
        let withdrawn = self.read.withdrawals(&targets)?;
        for (key, event) in events.drain(..) {
            if !withdrawn.contains(&event.id) {
                pending.observed.insert(key, event.id);
                if pending.observed.len() > crate::window::PENDING_LIMIT + 1 {
                    pending.observed.pop_first();
                    pending.capped = true;
                }
            }
        }
        Ok(())
    }

    fn private_page(
        &mut self,
        layout: &mut ThreadLayout,
        command: Option<ThreadCommand>,
        size: usize,
        fixed: &HashSet<EventId>,
        limit: usize,
    ) -> Result<ReplyPage, SocialError> {
        let anchors =
            crate::private_replies::thread_anchors(self.read, self.aliases.iter(), self.operation)?;
        let mut positions = Vec::new();
        for id in anchors {
            if !fixed.contains(&id)
                && let Some(position) = self.position(id)?
                && !position.detached
            {
                positions.push(position);
            }
        }
        let mut start = layout
            .start
            .and_then(|id| positions.iter().position(|r| r.id == id))
            .unwrap_or_default();
        let mut count = layout.count.max(size);
        match command {
            Some(ThreadCommand::Next) => {
                let end = (start + count + size).min(positions.len());
                count = (end - start).min(limit);
                start = end - count;
            }
            Some(ThreadCommand::Previous) => {
                count = (count + start.min(size)).min(limit);
                start = start.saturating_sub(size);
            }
            Some(ThreadCommand::Reveal(_)) => {
                start = 0;
                count = size;
            }
            None => {}
        }
        let end = (start + count).min(positions.len());
        layout.count = count;
        layout.start = (start > 0).then(|| positions[start].id);
        Ok(ReplyPage {
            rows: positions[start..end].to_vec(),
            next_cached: end < positions.len(),
            previous_cached: start > 0,
        })
    }

    fn page(
        &mut self,
        layout: &mut ThreadLayout,
        command: Option<ThreadCommand>,
        size: usize,
        fixed: &HashSet<EventId>,
        reveal_target: Option<EventId>,
        limit: usize,
    ) -> Result<ReplyPage, SocialError> {
        if matches!(command, Some(ThreadCommand::Reveal(_))) || layout.count == 0 {
            *layout = ThreadLayout {
                order: self.order,
                count: size,
                ..ThreadLayout::default()
            };
        }
        if let Some(id) = reveal_target {
            let Some(event) = self.read.event(id)? else {
                return Err(SocialError::ContentUnavailable);
            };
            let withdrawn = self.read.withdrawals(&[&event])?;
            if !self.read.permits_post(&event)
                || event.is_expired_at(crate::time::to_nostr(crate::time::now()))
                || withdrawn.contains(&id)
                || self.position(id)?.is_none()
            {
                return Err(SocialError::ContentUnavailable);
            }
            layout.start = Some(id);
            layout.anchor = Some(id);
        }
        if matches!(command, Some(ThreadCommand::Next)) {
            layout.start = layout
                .start
                .or_else(|| layout.retained.first().map(|position| position.id));
            layout.pending_page = Some(PageDirection::Next);
        }
        if matches!(command, Some(ThreadCommand::Previous)) {
            layout.start = layout
                .start
                .or_else(|| layout.retained.first().map(|position| position.id));
            layout.pending_page = Some(PageDirection::Previous);
        }
        if layout.initialized
            && layout.accepted
            && command.is_none()
            && layout.pending_page.is_none()
        {
            return self.finish_page(layout, layout.retained.clone(), layout.next_cached);
        }
        let mut first = None;
        if let Some(start) = layout.start {
            let frozen = layout
                .retained
                .iter()
                .find(|position| position.id == start)
                .copied();
            if let Some(position) = frozen {
                first = Some(position);
            }
            if first.is_none() {
                for id in
                    std::iter::once(start).chain(layout.retained.iter().map(|position| position.id))
                {
                    if let Some(position) = self.position(id)? {
                        first = Some(position);
                        break;
                    }
                }
            }
            layout.start = first.map(|position| position.id);
        }
        if first.is_none() {
            first = self.first()?;
        }

        if layout.pending_page == Some(PageDirection::Previous) && layout.initialized {
            let mut preceding = self.preceding(first, size)?;
            if preceding.is_empty() {
                return self.finish_page(layout, layout.retained.clone(), layout.next_cached);
            }
            preceding.extend_from_slice(&layout.retained);
            let next_cached = layout.next_cached || preceding.len() > limit;
            preceding.truncate(limit);
            layout.count = preceding.len();
            layout.start = preceding.first().map(|position| position.id);
            layout.pending_page = None;
            if layout.anchor.is_some_and(|anchor| {
                !fixed.contains(&anchor) && !preceding.iter().any(|position| position.id == anchor)
            }) {
                layout.anchor = None;
            }
            return self.finish_page(layout, preceding, next_cached);
        }

        let current_count = if layout.initialized {
            layout.retained.len()
        } else {
            layout.count
        };
        let shifting = layout.pending_page == Some(PageDirection::Next) && current_count == limit;
        let requested = if shifting {
            limit + size
        } else if layout.pending_page == Some(PageDirection::Next) {
            (current_count + size).min(limit)
        } else {
            current_count
        };
        let mut rows = self.collect(first, requested + 1)?;
        let next_cached = rows.len() > requested;
        rows.truncate(requested);
        // A reveal is a navigation target, not the lower bound of the thread.
        // Fill a short final page from earlier siblings without displacing the
        // selected reply or advancing the cache boundary a second time.
        if reveal_target.is_some() && rows.len() < requested {
            let mut earlier = self.preceding(first, requested - rows.len())?;
            if !earlier.is_empty() {
                layout.start = earlier.first().map(|position| position.id);
                earlier.append(&mut rows);
                rows = earlier;
            }
        }
        if layout.pending_page == Some(PageDirection::Next) && rows.len() > current_count {
            if current_count < limit {
                layout.count = requested.min(limit);
            }
            layout.pending_page = None;
        }
        if rows.len() > limit {
            rows.drain(..rows.len() - limit);
            layout.start = rows.first().map(|position| position.id);
        }
        if let Some(anchor) = layout.anchor
            && !rows.iter().any(|position| position.id == anchor)
            && !fixed.contains(&anchor)
        {
            if !matches!(command, Some(ThreadCommand::Next | ThreadCommand::Previous))
                && let Some(position) = self.position(anchor)?
            {
                rows = self.collect(Some(position), layout.count + 1)?;
                let next_cached = rows.len() > layout.count;
                rows.truncate(layout.count);
                layout.start = Some(anchor);
                return self.finish_page(layout, rows, next_cached);
            }
            layout.anchor = None;
        }
        self.finish_page(layout, rows, next_cached)
    }

    fn preceding(
        &mut self,
        mut cursor: Option<Position>,
        count: usize,
    ) -> Result<Vec<Position>, SocialError> {
        let mut rows = Vec::new();
        while rows.len() < count {
            let Some(top) = cursor else { break };
            cursor = self.prior(top)?;
            let Some(previous) = cursor else { break };
            rows.push(previous);
        }
        rows.reverse();
        Ok(rows)
    }

    fn collect(
        &mut self,
        mut position: Option<Position>,
        count: usize,
    ) -> Result<Vec<Position>, SocialError> {
        let mut rows = Vec::new();
        while let Some(current) = position {
            rows.push(current);
            if rows.len() >= count {
                break;
            }
            position = self.next(current)?;
        }
        Ok(rows)
    }

    fn finish_page(
        &mut self,
        layout: &mut ThreadLayout,
        rows: Vec<Position>,
        next_cached: bool,
    ) -> Result<ReplyPage, SocialError> {
        let previous_cached = if layout.start.is_some()
            && let Some(first) = rows.first()
        {
            if first.depth > 1 {
                true
            } else {
                let event = self.event(first.id)?;
                let group = self.group(*first, &event)?;
                self.sibling(group, Direction::Backward, Some(self.key(&event)?))?
                    .is_some()
                    || (first.detached
                        && self
                            .sibling(Siblings::Attached, Direction::Backward, None)?
                            .is_some())
            }
        } else {
            false
        };
        layout.initialized = true;
        layout.next_cached = next_cached;
        layout.retained = rows.clone();
        Ok(ReplyPage {
            rows,
            next_cached,
            previous_cached,
        })
    }

    fn first(&mut self) -> Result<Option<Position>, SocialError> {
        if let Some(id) = self.sibling(Siblings::Attached, Direction::Forward, None)? {
            return Ok(Some(Position {
                id,
                depth: 1,
                detached: false,
            }));
        }
        self.first_detached()
    }

    fn first_detached(&mut self) -> Result<Option<Position>, SocialError> {
        if self.branch.is_some() {
            return Ok(None);
        }
        Ok(self
            .sibling(Siblings::Detached, Direction::Forward, None)?
            .map(|id| Position {
                id,
                depth: 1,
                detached: true,
            }))
    }

    fn position(&mut self, id: EventId) -> Result<Option<Position>, SocialError> {
        let Some(mut event) = self.read.event(id)? else {
            return Ok(None);
        };
        let mut cycle = Cycle::new(id);
        let mut depth: u32 = 1;
        loop {
            self.operation.check()?;
            let links = reply_references(&event);
            if !self.valid_root(&links)
                || self.root.is_some_and(|root| root.id == event.id)
                || self.branch.is_some_and(|branch| branch.id == event.id)
            {
                return Ok(None);
            }
            let Some(parent) = links.parent else {
                return Ok(None);
            };
            if self.attached(&parent.target) {
                return Ok(self
                    .matches_anchor(&parent, event.kind)
                    .then_some(Position {
                        id,
                        depth,
                        detached: false,
                    }));
            }
            let Some(next) = self.parent_event(&parent.target)? else {
                if self.watched.len() < MAX_REPLIES {
                    self.watched.insert(parent.target);
                }
                if self.branch.is_some() {
                    return Ok(None);
                }
                return Ok(links
                    .root
                    .is_some_and(|root| self.aliases.contains(&root.target))
                    .then_some(Position {
                        id,
                        depth,
                        detached: true,
                    }));
            };
            if !parent.matches(&next)
                || !valid_parent(event.kind, next.kind)
                || cycle.repeats(next.id)
            {
                return Ok(None);
            }
            event = next;
            depth = depth.saturating_add(1);
        }
    }

    fn event(&self, id: EventId) -> Result<Event, SocialError> {
        self.operation.check()?;
        self.read.event(id)?.ok_or(SocialError::PublicStorage)
    }

    fn parent_event(&self, target: &Target) -> Result<Option<Event>, SocialError> {
        let Some(event) = self.read.resolve(target)? else {
            return Ok(None);
        };
        if self.include_pending {
            return Ok(Some(event));
        }
        let note = self
            .read
            .db
            .get_note_by_id(&self.read.transaction, event.id.as_bytes())
            .map_err(public_error)?;
        Ok(self.read.allows_history(&note).then_some(event))
    }

    fn group(&self, position: Position, event: &Event) -> Result<Siblings, SocialError> {
        if position.depth == 1 {
            return Ok(if position.detached {
                Siblings::Detached
            } else {
                Siblings::Attached
            });
        }
        let parent = reply_references(event)
            .parent
            .expect("reply position has a parent");
        if let Target::Event(parent) = parent.target {
            return Ok(Siblings::Children(parent));
        }
        let parent = self
            .read
            .resolve(&parent.target)?
            .ok_or(SocialError::PublicStorage)?;
        Ok(Siblings::Children(parent.id))
    }

    fn next(&mut self, mut position: Position) -> Result<Option<Position>, SocialError> {
        if let Some(id) = self.sibling(Siblings::Children(position.id), Direction::Forward, None)? {
            return Ok(Some(Position {
                id,
                depth: position.depth.saturating_add(1),
                ..position
            }));
        }
        loop {
            let event = self.event(position.id)?;
            let group = self.group(position, &event)?;
            if let Some(id) = self.sibling(group, Direction::Forward, Some(self.key(&event)?))? {
                return Ok(Some(Position { id, ..position }));
            }
            match group {
                Siblings::Children(parent) => {
                    position = Position {
                        id: parent,
                        depth: position.depth - 1,
                        ..position
                    };
                }
                Siblings::Attached => return self.first_detached(),
                Siblings::Detached => return Ok(None),
            }
        }
    }

    fn prior(&mut self, position: Position) -> Result<Option<Position>, SocialError> {
        let event = self.event(position.id)?;
        let group = self.group(position, &event)?;
        if let Some(id) = self.sibling(group, Direction::Backward, Some(self.key(&event)?))? {
            return self.last_descendant(Position { id, ..position }).map(Some);
        }
        match group {
            Siblings::Attached => Ok(None),
            Siblings::Children(id) => Ok(Some(Position {
                id,
                depth: position.depth - 1,
                ..position
            })),
            Siblings::Detached => {
                let Some(id) = self.sibling(Siblings::Attached, Direction::Backward, None)? else {
                    return Ok(None);
                };
                self.last_descendant(Position {
                    id,
                    depth: 1,
                    detached: false,
                })
                .map(Some)
            }
        }
    }

    fn last_descendant(&mut self, mut position: Position) -> Result<Position, SocialError> {
        while let Some(id) =
            self.sibling(Siblings::Children(position.id), Direction::Backward, None)?
        {
            position = Position {
                id,
                depth: position.depth.saturating_add(1),
                ..position
            };
        }
        Ok(position)
    }

    fn key(&self, event: &Event) -> Result<ReplyKey, SocialError> {
        // Use the same moderated, per-actor public evidence as Discover. It
        // ignores duplicates and self-promotion and never reads private rows.
        let score = if self.order == ReplyOrder::Popular {
            self.read.recommendation_engagement(event)?.popularity
        } else {
            0
        };
        Ok(ReplyKey {
            score: Reverse(score),
            time: Reverse(event.created_at.as_secs()),
            id: event.id,
        })
    }

    fn sibling(
        &mut self,
        group: Siblings,
        direction: Direction,
        after: Option<ReplyKey>,
    ) -> Result<Option<EventId>, SocialError> {
        self.operation.check()?;
        let mut batch = if let Some(index) = self.batches.iter().position(|batch| {
            batch.group == group && batch.direction == direction && batch.after == after
        }) {
            self.batches.remove(index).expect("matching batch")
        } else {
            SiblingBatch {
                group,
                direction,
                after,
                keys: self.siblings(group, direction, after)?,
            }
        };
        let next = batch.keys.pop_front();
        if !batch.keys.is_empty() || next.is_none() {
            batch.after = next.or(after);
            self.batches.push_front(batch);
            self.batches.truncate(SIBLING_CACHE_SIZE);
        }
        Ok(next.map(|key| key.id))
    }

    fn siblings(
        &mut self,
        group: Siblings,
        direction: Direction,
        after: Option<ReplyKey>,
    ) -> Result<VecDeque<ReplyKey>, SocialError> {
        let parent = match group {
            Siblings::Children(id) => Some(self.event(id)?),
            _ => None,
        };
        let filters = match group {
            Siblings::Attached => self.attached_filters(),
            Siblings::Detached => reference_filters(self.aliases.iter(), ROOT_TAGS),
            Siblings::Children(_) => {
                let aliases =
                    BTreeSet::from_iter(Target::aliases(parent.as_ref().expect("child parent")));
                reference_filters(aliases.iter(), PARENT_TAGS)
            }
        };
        let mut chosen = BTreeSet::new();
        let mut scanned = 0usize;
        for mut filter in filters {
            if self.order == ReplyOrder::Newest
                && let Some(after) = after
            {
                let timestamp = Timestamp::from_secs(after.time.0);
                filter = match direction {
                    Direction::Forward => filter.until(timestamp),
                    Direction::Backward => filter.since(timestamp),
                };
            }
            // NostrDB does not index long address or external tags. Match the
            // original filter in Rust when scanning its indexed kind and time.
            let mut indexed = filter.clone();
            indexed.generic_tags.retain(|_, values| {
                values
                    .iter()
                    .all(|value| value.len() <= MAX_TAG_INDEX_BYTES)
            });
            let unindexed = indexed != filter;
            let native = native_filter(&indexed)?;
            self.read
                .db
                .try_fold(&self.read.transaction, &[native], Ok(()), |_, note| {
                    scanned += 1;
                    if scanned.is_multiple_of(64)
                        && let Err(error) = self.operation.check()
                    {
                        return ControlFlow::Break(Err(error));
                    }
                    if !self.include_pending && !self.read.allows_history(&note) {
                        return ControlFlow::Continue(Ok(()));
                    }
                    let id = EventId::from_byte_array(*note.id());
                    if self.root.is_some_and(|root| root.id == id)
                        || self.branch.is_some_and(|branch| branch.id == id)
                    {
                        return ControlFlow::Continue(Ok(()));
                    }
                    // NostrDB scans newest first. Once the batch is full only
                    // ties can still improve the boundary of a chronological page.
                    if self.order == ReplyOrder::Newest
                        && direction == Direction::Forward
                        && chosen.len() == SIBLING_BATCH
                        && chosen
                            .last()
                            .is_some_and(|end: &ReplyKey| note.created_at() < end.time.0)
                    {
                        return ControlFlow::Break(Ok(()));
                    }
                    let event = match event_from_note(&note) {
                        Ok(event) => event,
                        Err(error) => return ControlFlow::Break(Err(error)),
                    };
                    if unindexed && !filter.match_event(&event, MatchEventOptions::default()) {
                        return ControlFlow::Continue(Ok(()));
                    }
                    let valid = match self.candidate(&event, group, parent.as_ref()) {
                        Ok(valid) => valid,
                        Err(error) => return ControlFlow::Break(Err(error)),
                    };
                    if valid {
                        let key = match self.key(&event) {
                            Ok(key) => key,
                            Err(error) => return ControlFlow::Break(Err(error)),
                        };
                        if after.is_some_and(|after| match direction {
                            Direction::Forward => key <= after,
                            Direction::Backward => key >= after,
                        }) {
                            return ControlFlow::Continue(Ok(()));
                        }
                        chosen.insert(key);
                        if chosen.len() > SIBLING_BATCH {
                            match direction {
                                Direction::Forward => chosen.pop_last(),
                                Direction::Backward => chosen.pop_first(),
                            };
                        }
                    }
                    ControlFlow::Continue(Ok(()))
                })
                .map_err(public_error)??;
        }
        Ok(match direction {
            Direction::Forward => chosen.into_iter().collect(),
            Direction::Backward => chosen.into_iter().rev().collect(),
        })
    }

    fn candidate(
        &mut self,
        event: &Event,
        group: Siblings,
        known_parent: Option<&Event>,
    ) -> Result<bool, SocialError> {
        let links = reply_references(event);
        let Some(parent) = links.parent.as_ref() else {
            return Ok(false);
        };
        let scoped = match group {
            Siblings::Attached => self.attached(&parent.target),
            Siblings::Children(_) => parent
                .target
                .matches(known_parent.expect("children have a parent")),
            Siblings::Detached => {
                !self.aliases.contains(&parent.target)
                    && links
                        .root
                        .as_ref()
                        .is_some_and(|root| self.aliases.contains(&root.target))
            }
        };
        if !scoped {
            return Ok(false);
        }
        if !self.valid_root(&links) {
            self.inconsistent = true;
            return Ok(false);
        }
        if group == Siblings::Attached {
            return Ok(self.matches_anchor(parent, event.kind));
        }
        if let Some(parent_event) = known_parent {
            let valid = parent.matches(parent_event) && valid_parent(event.kind, parent_event.kind);
            self.inconsistent |= !valid;
            return Ok(valid);
        }
        let Some(parent_event) = self.parent_event(&parent.target)? else {
            return Ok(true);
        };
        let parent_links = reply_references(&parent_event);
        self.inconsistent |= !parent.matches(&parent_event)
            || !valid_parent(event.kind, parent_event.kind)
            || parent_links.parent.is_none()
            || !self.valid_root(&parent_links)
            || (!parent_links.explicit_root && self.position(parent_event.id)?.is_none());
        Ok(false)
    }

    fn valid_root(&self, links: &crate::presentation::ReplyReferences) -> bool {
        let Some(root) = &links.root else {
            return !links.explicit_root;
        };
        if self.aliases.contains(&root.target) {
            return self.root.is_none_or(|event| root.matches(event));
        }
        !links.explicit_root
            && links
                .parent
                .as_ref()
                .is_some_and(|parent| parent.target == root.target)
    }

    fn matches_anchor(&mut self, parent: &Reference, kind: Kind) -> bool {
        let valid = self
            .branch
            .or(self.root)
            .is_none_or(|root| parent.matches(root) && valid_parent(kind, root.kind));
        self.inconsistent |= !valid;
        valid
    }
}

#[cfg(test)]
fn build(
    view: &ReadView<'_>,
    target: &ContentTarget,
    limit: usize,
) -> Result<ThreadProjection, SocialError> {
    project(
        view,
        target,
        limit,
        &mut ThreadLayout::default(),
        None,
        &Operation::background(&tokio_util::sync::CancellationToken::new(), None),
    )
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
        let preview = result
            .view
            .posts
            .iter()
            .find(|row| row.id == nested.id.to_hex())
            .and_then(|row| row.reply_to.as_ref())
            .and_then(|reference| reference.preview.as_ref())
            .unwrap();
        assert_eq!(preview.id, parent.id.to_hex());
        assert_eq!(preview.excerpt.as_deref(), Some("parent"));
        drop(read);
        let sibling = TextNoteReplyBuilder::new("sibling", &root)
            .finalize(&author)
            .unwrap();
        store(&public, &sibling).await;
        let read = ReadView::new(&public.db, &private, viewer.public_key(), false).unwrap();
        let focused = build(&read, &Target::Event(parent.id).view(), 20)
            .unwrap()
            .view;
        assert_eq!(focused.context.focus_id, Some(parent.id.to_hex()));
        assert_eq!(focused.context.ancestors, [root.id.to_hex()]);
        assert_eq!(
            focused.context.replies,
            [ThreadReply {
                post_id: nested.id.to_hex(),
                parent: Target::Event(parent.id).view(),
                depth: 1,
                detached: false
            }]
        );
        assert!(
            !focused
                .posts
                .iter()
                .any(|post| post.id == sibling.id.to_hex())
        );
        let leaf = build(&read, &Target::Event(nested.id).view(), 20)
            .unwrap()
            .view;
        assert_eq!(
            leaf.context.ancestors,
            [root.id.to_hex(), parent.id.to_hex()]
        );
        assert!(leaf.context.replies.is_empty());
    }

    #[tokio::test]
    async fn late_legacy_nested_reply_stays_pending_until_explicit_reveal() {
        let directory = tempfile::tempdir().unwrap();
        let public = PublicStore::open(directory.path(), 16, None).unwrap();
        let private = Connection::open_in_memory().unwrap();
        crate::publication::migrate(&private).unwrap();
        crate::lists::migrate(&private).unwrap();
        let author = Keys::generate();
        let root = EventBuilder::new(Kind::TextNote, "root")
            .finalize(&author)
            .unwrap();
        let parent = TextNoteReplyBuilder::new("parent", &root)
            .finalize(&author)
            .unwrap();
        store(&public, &root).await;
        store(&public, &parent).await;
        let target = Target::Event(root.id).view();
        let mut layout = ThreadLayout::default();
        let operation = Operation::background(&tokio_util::sync::CancellationToken::new(), None);
        let initial = ReadView::new(&public.db, &private, author.public_key(), false).unwrap();
        let before = project(&initial, &target, 20, &mut layout, None, &operation).unwrap();
        assert_eq!(before.view.context.replies.len(), 1);
        drop(initial);

        let late = EventBuilder::new(Kind::TextNote, "legacy nested reply")
            .tag(Tag::event(parent.id))
            .finalize(&author)
            .unwrap();
        store(&public, &late).await;
        let transaction = nostrdb::Transaction::new(&public.db).unwrap();
        let last = crate::storage::last_note_key(&public.db, &transaction).unwrap();
        let accepted = last - 1;
        drop(transaction);
        let arrivals = crate::storage::WindowArrivals::default();
        let pending = ReadView::new(&public.db, &private, author.public_key(), false)
            .unwrap()
            .with_arrivals(&arrivals, accepted, last, false);
        let stable = project(&pending, &target, 20, &mut layout, None, &operation).unwrap();
        assert_eq!(stable.pending.count, 1);
        assert!(!stable.pending.more);
        assert_eq!(stable.view.context.replies, before.view.context.replies);
        drop(pending);

        let reveal = ReadView::new(&public.db, &private, author.public_key(), false)
            .unwrap()
            .with_arrivals(&arrivals, accepted, last, true);
        let revealed = project(
            &reveal,
            &target,
            20,
            &mut layout,
            Some(ThreadCommand::Reveal(None)),
            &operation,
        )
        .unwrap();
        assert_eq!(revealed.navigation_target, Some(late.id.to_hex()));
        assert_eq!(revealed.view.context.replies.len(), 2);
        assert_eq!(revealed.view.context.replies[1].post_id, late.id.to_hex());
        assert_eq!(revealed.view.context.replies[1].depth, 2);
    }

    #[tokio::test]
    async fn revealing_a_new_reply_retains_previous_siblings_up_to_the_page_limit() {
        let directory = tempfile::tempdir().unwrap();
        let public = PublicStore::open(directory.path(), 16, None).unwrap();
        let private = Connection::open_in_memory().unwrap();
        crate::publication::migrate(&private).unwrap();
        crate::lists::migrate(&private).unwrap();
        let author = Keys::generate();
        let root = EventBuilder::new(Kind::TextNote, "root")
            .finalize(&author)
            .unwrap();
        store(&public, &root).await;
        let mut ids = Vec::new();
        for at in (100..104).rev() {
            let note = EventBuilder::new(Kind::TextNote, at.to_string())
                .tag(Tag::event(root.id))
                .custom_created_at(Timestamp::from_secs(at))
                .finalize(&author)
                .unwrap();
            store(&public, &note).await;
            ids.push(note.id);
        }
        for _ in 0..2 {
            let vote = EventBuilder::new(Kind::Reaction, "+")
                .tag(Tag::event(ids[3]))
                .finalize(&Keys::generate())
                .unwrap();
            store(&public, &vote).await;
        }
        let target = Target::Event(root.id).view();
        let operation = Operation::background(&tokio_util::sync::CancellationToken::new(), None);
        let read = ReadView::new(&public.db, &private, author.public_key(), false).unwrap();
        // A popular reply outside the first chronological page still ranks first.
        let newest = build(&read, &target, 2).unwrap();
        assert_eq!(newest.view.context.replies[0].post_id, ids[0].to_hex());
        let mut popular = ThreadLayout {
            order: ReplyOrder::Popular,
            ..Default::default()
        };
        let first = project(&read, &target, 2, &mut popular, None, &operation).unwrap();
        assert_eq!(first.view.context.replies[0].post_id, ids[3].to_hex());
        assert_eq!(first.view.context.replies[1].post_id, ids[0].to_hex());
        assert!(first.next_cached);
        let next = project(
            &read,
            &target,
            2,
            &mut popular,
            Some(ThreadCommand::Next),
            &operation,
        )
        .unwrap();
        assert_eq!(
            next.view
                .context
                .replies
                .iter()
                .map(|row| row.post_id.clone())
                .collect::<Vec<_>>(),
            [ids[3], ids[0], ids[1], ids[2]].map(|id| id.to_hex())
        );
        for (selected, page, expected) in [(3, 20, 0..4), (3, 2, 2..4), (2, 3, 1..4), (0, 2, 0..2)]
        {
            let mut layout = ThreadLayout::default();
            let result = project(
                &read,
                &target,
                page,
                &mut layout,
                Some(ThreadCommand::Reveal(Some(ids[selected]))),
                &operation,
            )
            .unwrap();
            assert_eq!(result.navigation_target, Some(ids[selected].to_hex()));
            assert_eq!(
                result
                    .view
                    .context
                    .replies
                    .iter()
                    .map(|row| row.post_id.clone())
                    .collect::<Vec<_>>(),
                ids[expected]
                    .iter()
                    .map(|id| id.to_hex())
                    .collect::<Vec<_>>()
            );
            let next = project(&read, &target, page, &mut layout, None, &operation).unwrap();
            assert_eq!(next.view.context.replies, result.view.context.replies);
        }
    }

    #[tokio::test]
    async fn completed_async_next_page_updates_posts_and_reply_context_together() {
        let directory = tempfile::tempdir().unwrap();
        let public = PublicStore::open(directory.path(), 16, None).unwrap();
        let private = Connection::open_in_memory().unwrap();
        crate::publication::migrate(&private).unwrap();
        crate::lists::migrate(&private).unwrap();
        let author = Keys::generate();
        let root = EventBuilder::new(Kind::TextNote, "root")
            .finalize(&author)
            .unwrap();
        let first = EventBuilder::new(Kind::TextNote, "first")
            .tag(Tag::event(root.id))
            .custom_created_at(Timestamp::from_secs(100))
            .finalize(&author)
            .unwrap();
        store(&public, &root).await;
        store(&public, &first).await;
        let target = Target::Event(root.id).view();
        let operation = Operation::background(&tokio_util::sync::CancellationToken::new(), None);
        let mut layout = ThreadLayout::default();

        let initial_read = ReadView::new(&public.db, &private, author.public_key(), false).unwrap();
        let initial = project(&initial_read, &target, 1, &mut layout, None, &operation).unwrap();
        assert_eq!(initial.view.context.replies.len(), 1);
        drop(initial_read);

        let waiting_read = ReadView::new(&public.db, &private, author.public_key(), false).unwrap();
        let waiting = project(
            &waiting_read,
            &target,
            1,
            &mut layout,
            Some(ThreadCommand::Next),
            &operation,
        )
        .unwrap();
        assert_eq!(waiting.view.context.replies.len(), 1);
        assert!(layout.waiting_for_page());
        drop(waiting_read);

        let second = EventBuilder::new(Kind::TextNote, "second")
            .tag(Tag::event(root.id))
            .custom_created_at(Timestamp::from_secs(99))
            .finalize(&author)
            .unwrap();
        store(&public, &second).await;

        let arrived_read = ReadView::new(&public.db, &private, author.public_key(), false).unwrap();
        let arrived = project(&arrived_read, &target, 1, &mut layout, None, &operation).unwrap();
        assert!(!layout.waiting_for_page());
        assert_eq!(arrived.view.context.replies.len(), 2);
        let reply_ids: HashSet<_> = arrived
            .view
            .context
            .replies
            .iter()
            .map(|reply| reply.post_id.as_str())
            .collect();
        let post_ids: HashSet<_> = arrived
            .view
            .posts
            .iter()
            .map(|post| post.id.as_str())
            .collect();
        assert!(reply_ids.contains(first.id.to_hex().as_str()));
        assert!(reply_ids.contains(second.id.to_hex().as_str()));
        assert!(reply_ids.is_subset(&post_ids));
    }

    #[tokio::test]
    async fn completed_async_previous_page_moves_posts_and_context_together() {
        let directory = tempfile::tempdir().unwrap();
        let public = PublicStore::open(directory.path(), 16, None).unwrap();
        let private = Connection::open_in_memory().unwrap();
        crate::publication::migrate(&private).unwrap();
        crate::lists::migrate(&private).unwrap();
        let author = Keys::generate();
        let root = EventBuilder::new(Kind::TextNote, "root")
            .finalize(&author)
            .unwrap();
        let first = EventBuilder::new(Kind::TextNote, "first")
            .tag(Tag::event(root.id))
            .custom_created_at(Timestamp::from_secs(100))
            .finalize(&author)
            .unwrap();
        store(&public, &root).await;
        store(&public, &first).await;
        let target = Target::Event(root.id).view();
        let operation = Operation::background(&tokio_util::sync::CancellationToken::new(), None);
        let mut layout = ThreadLayout::default();

        let initial_read = ReadView::new(&public.db, &private, author.public_key(), false).unwrap();
        let initial = project(&initial_read, &target, 1, &mut layout, None, &operation).unwrap();
        assert_eq!(initial.view.context.replies.len(), 1);
        drop(initial_read);

        let waiting_read = ReadView::new(&public.db, &private, author.public_key(), false).unwrap();
        let waiting = project(
            &waiting_read,
            &target,
            1,
            &mut layout,
            Some(ThreadCommand::Previous),
            &operation,
        )
        .unwrap();
        assert_eq!(waiting.view.context.replies.len(), 1);
        assert!(layout.waiting_for_page());
        drop(waiting_read);

        let newer = EventBuilder::new(Kind::TextNote, "newer")
            .tag(Tag::event(root.id))
            .custom_created_at(Timestamp::from_secs(101))
            .finalize(&author)
            .unwrap();
        store(&public, &newer).await;

        let arrived_read = ReadView::new(&public.db, &private, author.public_key(), false).unwrap();
        let arrived = project(&arrived_read, &target, 1, &mut layout, None, &operation).unwrap();
        assert!(!layout.waiting_for_page());
        assert_eq!(arrived.view.context.replies.len(), 2);
        assert_eq!(arrived.view.context.replies[0].post_id, newer.id.to_hex());
        assert_eq!(arrived.view.context.replies[1].post_id, first.id.to_hex());
        let reply_ids: HashSet<_> = arrived
            .view
            .context
            .replies
            .iter()
            .map(|reply| reply.post_id.as_str())
            .collect();
        let post_ids: HashSet<_> = arrived
            .view
            .posts
            .iter()
            .map(|post| post.id.as_str())
            .collect();
        assert!(reply_ids.is_subset(&post_ids));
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
        let article = EventBuilder::new(
            Kind::LongFormTextNote,
            "**original** https://example.com/preview.jpg",
        )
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
            let references = read
                .posts(&[quote.clone(), comment.clone(), repost.clone()])
                .unwrap();
            for reference in [
                references.posts[0].quote.as_ref(),
                references.posts[1].reply_to.as_ref(),
                references.posts[2].repost.as_ref(),
            ] {
                let reference = reference.unwrap();
                assert_eq!(reference.preview.as_ref().unwrap().id, article.id.to_hex());
                assert_eq!(
                    reference.preview_attachment.as_ref().unwrap().url,
                    "https://example.com/preview.jpg"
                );
            }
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
        assert!(
            view.posts[0]
                .quote
                .as_ref()
                .unwrap()
                .preview_attachment
                .is_none()
        );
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
