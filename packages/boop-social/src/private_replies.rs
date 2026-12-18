//! A private branch is anchored to one public event. It never becomes an NDB
//! event, an engagement target, or an input to public relay discovery.
use nostr::nips::nip10::{Marker, Nip10Tag};
use nostr::nips::nip22::CommentTarget;
use nostr::prelude::{
    Coordinate, Event, EventBuilder, EventId, FinalizeUnsignedEvent, Kind, PublicKey, Tag,
    UnsignedEvent,
};
use rusqlite::{Connection, OptionalExtension, params};
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, HashMap};

use crate::compose::{build_reply, interaction_view, read_target};
use crate::host::parse_account;
use crate::moderation::Moderation;
use crate::presentation::{ReadView, Target};
use crate::runtime::Operation;
use crate::storage::private_error;
use crate::{PostView, Publication, SocialError, SocialSession, private_events, publication};

#[derive(Clone, Debug, PartialEq, Eq, uniffi::Record, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct PrivateReplyTarget {
    /// The exact public event, even when it is addressable or a reply itself.
    pub post_id: String,
    /// Only set when answering another private reply.
    #[serde(deserialize_with = "Option::<String>::deserialize")]
    pub parent_id: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Eq, uniffi::Record, Serialize)]
pub struct PrivateReply {
    pub id: String,
    pub target: PrivateReplyTarget,
    pub author: String,
    pub author_name: Option<String>,
    pub peer: String,
    pub peer_name: Option<String>,
    pub text: String,
    pub created_at: u64,
    pub parent_excerpt: Option<String>,
    pub older: bool,
    pub newer: bool,
    pub delivery: Option<crate::PublicationState>,
}

fn parse_id(raw: &str) -> Result<EventId, SocialError> {
    EventId::from_hex(raw)
        .ok()
        .filter(|id| id.to_hex() == raw)
        .ok_or(SocialError::InvalidEvent)
}

impl PrivateReplyTarget {
    pub(crate) fn check(&self, text: &str) -> Result<(), SocialError> {
        parse_id(&self.post_id)?;
        if let Some(parent) = &self.parent_id {
            parse_id(parent)?;
            if parent == &self.post_id {
                return Err(SocialError::InvalidEvent);
            }
        }
        if text.len() > crate::config::MAX_EVENT_BYTES
            || text.contains('\0')
            || crate::content::contains_secret_identifier(text)
        {
            return Err(SocialError::InvalidEvent);
        }
        Ok(())
    }
}

pub(crate) fn migrate(db: &Connection) -> Result<(), SocialError> {
    db.execute_batch(
        "CREATE TABLE private_replies (
            id TEXT PRIMARY KEY, post_id TEXT NOT NULL, parent_id TEXT, root_ref TEXT NOT NULL,
            author TEXT NOT NULL, peer TEXT NOT NULL, created_at INTEGER NOT NULL,
            body TEXT NOT NULL, pending_tags TEXT
        ) WITHOUT ROWID;
        CREATE INDEX private_reply_root ON private_replies(root_ref,post_id);
        CREATE INDEX private_reply_page ON private_replies(post_id,created_at DESC,id DESC)
            WHERE pending_tags IS NULL;
        CREATE INDEX private_reply_pending ON private_replies(post_id,parent_id)
            WHERE pending_tags IS NOT NULL;",
    )
    .map_err(private_error)
}

pub(crate) fn allow(moderation: &Moderation, peer: PublicKey) -> Result<(), SocialError> {
    if !moderation.ready() {
        return Err(SocialError::ModerationUnavailable);
    }
    if !moderation.author_allowed(peer) {
        return Err(SocialError::ContentUnavailable);
    }
    Ok(())
}

struct Parent {
    id: EventId,
    author: PublicKey,
    peer: PublicKey,
}

fn parent(db: &Connection, target: &PrivateReplyTarget) -> Result<Option<Parent>, SocialError> {
    let Some(id) = &target.parent_id else {
        return Ok(None);
    };
    let (author,peer):(String,String)=db.query_row(
        "SELECT author,peer FROM private_replies WHERE id=?1 AND post_id=?2 AND pending_tags IS NULL",
        (id,&target.post_id),|row|Ok((row.get(0)?,row.get(1)?))
    ).optional().map_err(private_error)?.ok_or(SocialError::ContentUnavailable)?;
    Ok(Some(Parent {
        id: parse_id(id)?,
        author: parse_account(&author)?,
        peer: parse_account(&peer)?,
    }))
}

// Derive the standard root and direct-parent tags from the same builder as a
// public reply. Only the encrypted rumor binds its public anchor and intended
// recipient. In particular neither P nor other mentioned authors are routes.
fn reply_builder(
    base: &EventBuilder,
    anchor: &Event,
    parent: Option<&Parent>,
    recipient: PublicKey,
) -> Result<EventBuilder, SocialError> {
    let mut builder = base.clone();
    if let Some(parent) = parent {
        if base.kind == Kind::TextNote {
            builder.tags.retain(|tag| {
                tag.kind() == "e" && tag.as_slice().get(3).is_some_and(|v| v == "root")
            });
            builder = builder
                .tag(Nip10Tag::Event {
                    id: parent.id,
                    relay_hint: None,
                    marker: Some(Marker::Reply),
                    public_key: Some(parent.author),
                })
                .tag(Tag::public_key(parent.author));
        } else {
            builder
                .tags
                .retain(|tag| matches!(tag.kind(), "K" | "P" | "E" | "A" | "I"));
            builder = builder.tags(
                CommentTarget::event(parent.id, Kind::Comment, Some(parent.author), None)
                    .as_vec(false),
            );
        }
    } else if base.kind == Kind::Comment && anchor.coordinate().is_some() {
        // Addressable parents carry their address and the exact version.
        builder = builder.tag(Tag::event(anchor.id));
    }
    Ok(builder.tag(
        Tag::parse(["private".to_owned(), anchor.id.to_hex(), recipient.to_hex()])
            .map_err(|_| SocialError::InvalidEvent)?,
    ))
}

pub(crate) struct Prepared {
    rumor: UnsignedEvent,
    peer: PublicKey,
    target: PrivateReplyTarget,
}

pub(crate) fn prepare(
    read: &ReadView<'_>,
    target: PrivateReplyTarget,
    text: String,
    op: &Operation,
) -> Result<Prepared, SocialError> {
    target.check(&text)?;
    if text.trim().is_empty() {
        return Err(SocialError::InvalidEvent);
    }
    let anchor = read_target(read, &Target::Event(parse_id(&target.post_id)?))?;
    let base = build_reply(read, &anchor, String::new())?;
    if target.parent_id.is_some() {
        confirm(read, &anchor, &base, op)?
    }
    let parent = parent(read.private, &target)?;
    let peer = parent.as_ref().map_or(anchor.pubkey, |reply| reply.peer);
    if peer == read.viewer {
        return Err(SocialError::InvalidEvent);
    }
    allow(
        read.moderation.ok_or(SocialError::ModerationUnavailable)?,
        peer,
    )?;
    let mut builder = reply_builder(&base, &anchor, parent.as_ref(), peer)?;
    builder.content = text;
    let mut rumor = builder.finalize_unsigned(read.viewer);
    rumor.ensure_id();
    Ok(Prepared {
        rumor,
        peer,
        target,
    })
}

impl Prepared {
    pub(crate) async fn publish(
        self,
        session: &SocialSession,
        op: &Operation,
        token: &str,
        request: &str,
    ) -> Result<Publication, SocialError> {
        let envelopes = private_events::wrap(session, op, &self.rumor, self.peer).await?;
        let receipt = session
            .with_store(op, |store| {
                // Recheck authorization, moderation, the anchor and dispatch routes
                // after the two asynchronous native signing operations.
                let read = interaction_view(store, self.rumor.pubkey, op)?;
                read_target(&read, &Target::Event(parse_id(&self.target.post_id)?))?;
                allow(
                    read.moderation.ok_or(SocialError::ModerationUnavailable)?,
                    self.peer,
                )?;
                let routes = crate::routing::relays(read.private)?
                    .into_iter()
                    .filter(|relay| relay.write)
                    .map(|relay| relay.url)
                    .take(publication::MAX_RELAYS)
                    .collect::<Vec<_>>();
                if routes.is_empty() {
                    return Err(SocialError::NoWriteRelays);
                }
                drop(read);
                op.check()?;
                let receipt = publication::enqueue_private(
                    &mut store.private,
                    token,
                    request,
                    &self,
                    &envelopes,
                    &routes,
                )?;
                store.notify_thread_replies();
                Ok(receipt)
            })
            .await?;
        session.wake.notify_one();
        Ok(receipt)
    }

    pub(crate) fn persist(&self, db: &Connection) -> Result<(), SocialError> {
        insert(db, &self.target, self.peer, &self.rumor, None).map(|_| ())
    }

    pub(crate) fn rumor_id(&self) -> Result<String, SocialError> {
        self.rumor
            .id
            .map(|id| id.to_hex())
            .ok_or(SocialError::InvalidEvent)
    }
    pub(crate) fn post_id(&self) -> &str {
        &self.target.post_id
    }
    pub(crate) fn peer(&self) -> PublicKey {
        self.peer
    }
    pub(crate) fn sender(&self) -> PublicKey {
        self.rumor.pubkey
    }
    pub(crate) fn created_at(&self) -> i64 {
        self.rumor.created_at.as_secs() as i64
    }
}

fn insert(
    db: &Connection,
    target: &PrivateReplyTarget,
    peer: PublicKey,
    rumor: &UnsignedEvent,
    pending: Option<String>,
) -> Result<bool, SocialError> {
    let id = rumor.id.ok_or(SocialError::InvalidEvent)?;
    // An inbox hint for local lookup only. Confirmation still compares the
    // complete tag list with the builder for this exact public anchor.
    let root = rumor
        .tags
        .iter()
        .find(|tag| {
            matches!(tag.kind(), "E" | "A" | "I")
                || (tag.kind() == "e"
                    && tag.as_slice().get(3).is_some_and(|marker| marker == "root"))
        })
        .and_then(|tag| tag.as_slice().get(1))
        .ok_or(SocialError::InvalidEvent)?;
    db.execute(
        "INSERT INTO private_replies(id,post_id,parent_id,author,peer,created_at,body,pending_tags,root_ref)
         VALUES(?1,?2,?3,?4,?5,?6,?7,?8,?9) ON CONFLICT(id) DO NOTHING",
        params![
            id.to_hex(),
            target.post_id,
            target.parent_id,
            rumor.pubkey.to_hex(),
            peer.to_hex(),
            i64::try_from(rumor.created_at.as_secs()).map_err(|_| SocialError::InvalidEvent)?,
            rumor.content,
            pending,
            root
        ],
    )
    .map(|n| n != 0)
    .map_err(private_error)
}

pub(crate) fn receive(
    db: &Connection,
    moderation: &Moderation,
    viewer: PublicKey,
    rumor: UnsignedEvent,
) -> Result<bool, SocialError> {
    if !matches!(rumor.kind, Kind::TextNote | Kind::Comment)
        || rumor.content.trim().is_empty()
        || rumor.tags.len() > 16
    {
        return Err(SocialError::InvalidEvent);
    }
    let mut binding = rumor.tags.iter().filter(|tag| tag.kind() == "private");
    let Some([_, post_id, recipient]) = binding.next().map(Tag::as_slice) else {
        return Err(SocialError::InvalidEvent);
    };
    let recipient = parse_account(recipient)?;
    if binding.next().is_some()
        || recipient == rumor.pubkey
        || (viewer != recipient && viewer != rumor.pubkey)
    {
        return Err(SocialError::InvalidEvent);
    }
    let peer = if viewer == recipient {
        rumor.pubkey
    } else {
        recipient
    };
    allow(moderation, peer)?;
    let parent_id = rumor
        .tags
        .iter()
        .find_map(|tag| {
            let fields = tag.as_slice();
            (tag.kind() == "e"
                && (rumor.kind == Kind::Comment || fields.get(3).is_some_and(|v| v == "reply")))
            .then(|| fields.get(1).cloned())
            .flatten()
        })
        .filter(|id| id != post_id);
    let target = PrivateReplyTarget {
        post_id: post_id.to_owned(),
        parent_id,
    };
    target.check(&rumor.content)?;
    // Out-of-order events remain quarantined until the verified public post
    // and the complete private ancestry are present. Never fetch a private ID.
    let pending =
        serde_json::to_string(&(rumor.kind, &rumor.tags)).map_err(|_| SocialError::InvalidEvent)?;
    insert(db, &target, peer, &rumor, Some(pending))
}

fn confirm(
    read: &ReadView<'_>,
    anchor: &Event,
    base: &EventBuilder,
    op: &Operation,
) -> Result<(), SocialError> {
    let post_id = anchor.id.to_hex();
    // A parent is eligible only once its own chain has been verified. Processing
    // ready nodes iteratively works for arbitrarily deep, reverse-order sync.
    let tx = read
        .private
        .unchecked_transaction()
        .map_err(private_error)?;
    loop {
        op.check()?;
        let rows =
            {
                let mut q=tx.prepare_cached(
                "SELECT r.id,r.author,r.peer,r.parent_id,r.pending_tags FROM private_replies r
                 WHERE r.post_id=?1 AND r.pending_tags IS NOT NULL AND
                 (r.parent_id IS NULL OR EXISTS(SELECT 1 FROM private_replies p
                    WHERE p.id=r.parent_id AND p.pending_tags IS NULL)) LIMIT 64"
            ).map_err(private_error)?;
                q.query_map([&post_id], |r| {
                    Ok((
                        r.get::<_, String>(0)?,
                        r.get::<_, String>(1)?,
                        r.get::<_, String>(2)?,
                        r.get::<_, Option<String>>(3)?,
                        r.get::<_, String>(4)?,
                    ))
                })
                .map_err(private_error)?
                .collect::<Result<Vec<_>, _>>()
                .map_err(private_error)?
            };
        if rows.is_empty() {
            break;
        }
        for (id, author, peer, parent_id, pending) in rows {
            let author = parse_account(&author)?;
            let peer = parse_account(&peer)?;
            let target = PrivateReplyTarget {
                post_id: post_id.clone(),
                parent_id,
            };
            let recipient = if author == read.viewer {
                peer
            } else {
                read.viewer
            };
            let valid = match parent(&tx, &target) {
                Ok(parent)
                    if parent
                        .as_ref()
                        .map_or(recipient == anchor.pubkey, |parent| parent.peer == peer) =>
                {
                    let (kind, tags): (Kind, nostr::prelude::Tags) =
                        serde_json::from_str(&pending).map_err(|_| SocialError::PrivateStorage)?;
                    let expected = reply_builder(base, anchor, parent.as_ref(), recipient)?;
                    kind == expected.kind && tags == expected.tags
                }
                Ok(_) | Err(SocialError::ContentUnavailable) => false,
                Err(error) => return Err(error),
            };
            tx.execute(
                if valid {
                    "UPDATE private_replies SET pending_tags=NULL WHERE id=?1"
                } else {
                    "DELETE FROM private_replies WHERE id=?1"
                },
                [&id],
            )
            .map_err(private_error)?;
        }
    }
    tx.commit().map_err(private_error)
}

#[derive(Clone)]
pub(crate) struct Cursor {
    pub(crate) created_at: u64,
    pub(crate) id: String,
    pub(crate) older: bool,
}

fn name(
    read: &ReadView<'_>,
    cache: &mut HashMap<PublicKey, Option<String>>,
    key: PublicKey,
) -> Result<Option<String>, SocialError> {
    if let Some(value) = cache.get(&key) {
        return Ok(value.clone());
    }
    let metadata = read.latest(&Coordinate::new(Kind::Metadata, key))?;
    let metadata = match metadata {
        Some(event) if !event.is_expired() && read.withdrawals(&[&event])?.is_empty() => {
            Some(event)
        }
        _ => None,
    };
    let profile = crate::presentation::profile(key, metadata.as_ref());
    let name = profile.display_name.or(profile.name);
    cache.insert(key, name.clone());
    Ok(name)
}

#[derive(Serialize)]
pub(crate) struct ReplyContext {
    id: String,
    author: Person,
    recipient: Person,
    excerpt: String,
    expires_at: Option<u64>,
}

#[derive(Serialize)]
struct Person {
    public_key: String,
    name: Option<String>,
}

pub(crate) fn reply_context(
    read: &ReadView<'_>,
    target: &PrivateReplyTarget,
) -> Result<ReplyContext, SocialError> {
    let anchor = read_target(read, &Target::Event(parse_id(&target.post_id)?))?;
    let parent = parent(read.private, target)?.ok_or(SocialError::ContentUnavailable)?;
    allow(
        read.moderation.ok_or(SocialError::ModerationUnavailable)?,
        parent.peer,
    )?;
    let mut names = HashMap::new();
    let excerpt = read
        .private
        .query_row(
            "SELECT substr(body,1,512) FROM private_replies WHERE id=?1",
            [parent.id.to_hex()],
            |row| row.get(0),
        )
        .map_err(private_error)?;
    Ok(ReplyContext {
        id: parent.id.to_hex(),
        author: Person {
            public_key: parent.author.to_hex(),
            name: name(read, &mut names, parent.author)?,
        },
        recipient: Person {
            public_key: parent.peer.to_hex(),
            name: name(read, &mut names, parent.peer)?,
        },
        excerpt,
        expires_at: anchor.tags.expiration().map(|stamp| stamp.as_secs()),
    })
}

// This result is attached to the local thread context only *after* the public
// projection has constructed all its engagement, dependency and relay filters.
/// Resolve only locally authenticated public anchors for the selected conversation.
/// Never use an inbox tag to request an event from a relay.
pub(crate) fn thread_anchors<'a>(
    read: &ReadView<'_>,
    roots: impl Iterator<Item = &'a Target>,
    op: &Operation,
) -> Result<Vec<EventId>, SocialError> {
    let Some(moderation) = read.moderation.filter(|m| m.ready()) else {
        return Ok(vec![]);
    };
    let roots: Vec<_> = roots
        .map(|target| match target {
            Target::Event(id) => id.to_hex(),
            Target::Address(coordinate) => coordinate.to_string(),
            Target::External(identifier) => identifier.clone(),
        })
        .collect();
    let pending = {
        let mut pending = read.private.prepare_cached(
            "SELECT DISTINCT post_id FROM private_replies WHERE root_ref IN (SELECT value FROM json_each(?1)) AND pending_tags IS NOT NULL"
        ).map_err(private_error)?;
        pending
            .query_map([serde_json::json!(roots).to_string()], |r| {
                r.get::<_, String>(0)
            })
            .map_err(private_error)?
            .collect::<Result<Vec<_>, _>>()
            .map_err(private_error)?
    };
    for post in pending {
        op.check()?;
        let Some(anchor) = read.event(parse_id(&post)?)? else {
            continue;
        };
        if !read.permits_post(&anchor) {
            continue;
        }
        match build_reply(read, &anchor, String::new()) {
            Ok(base) => confirm(read, &anchor, &base, op)?,
            Err(SocialError::ContentUnavailable) => {}
            Err(e) => return Err(e),
        }
    }
    let mut stmt = read
        .private
        .prepare_cached(
            "SELECT post_id,peer,MAX(created_at) AS latest FROM private_replies
         WHERE root_ref IN (SELECT value FROM json_each(?1)) AND pending_tags IS NULL
         GROUP BY post_id, peer ORDER BY latest DESC,post_id",
        )
        .map_err(private_error)?;
    let mut rows = stmt
        .query([serde_json::json!(roots).to_string()])
        .map_err(private_error)?;
    let mut anchors = Vec::new();
    let mut seen = std::collections::HashSet::new();
    while let Some(row) = rows.next().map_err(private_error)? {
        op.check()?;
        let id = parse_id(&row.get::<_, String>(0).map_err(private_error)?)?;
        let peer = parse_account(&row.get::<_, String>(1).map_err(private_error)?)?;
        if moderation.author_allowed(peer) && seen.insert(id) {
            anchors.push(id)
        }
    }
    Ok(anchors)
}

pub(crate) fn project(
    read: &ReadView<'_>,
    posts: &[PostView],
    ancestors: &[String],
    cursors: &mut BTreeMap<String, Cursor>,
    op: &Operation,
) -> Result<Vec<PrivateReply>, SocialError> {
    let Some(moderation) = read.moderation.filter(|m| m.ready()) else {
        return Ok(vec![]);
    };
    if !read
        .private
        .query_row("SELECT EXISTS(SELECT 1 FROM private_replies)", [], |r| {
            r.get::<_, bool>(0)
        })
        .map_err(private_error)?
    {
        return Ok(vec![]);
    }
    let visible = posts
        .iter()
        .filter(|post| post.visibility.visible() && !ancestors.contains(&post.id))
        .map(|post| &post.id)
        .collect::<Vec<_>>();
    let anchors = {
        let mut present=read.private.prepare_cached(
            "SELECT wanted.value, EXISTS(SELECT 1 FROM private_replies r WHERE r.post_id=wanted.value AND r.pending_tags IS NOT NULL) AS pending
             FROM json_each(?1) wanted
             WHERE pending OR EXISTS(SELECT 1 FROM private_replies r WHERE r.post_id=wanted.value AND r.pending_tags IS NULL)"
        ).map_err(private_error)?;
        present
            .query_map([serde_json::json!(visible).to_string()], |row| {
                Ok((row.get::<_, String>(0)?, row.get::<_, bool>(1)?))
            })
            .map_err(private_error)?
            .collect::<Result<Vec<_>, _>>()
            .map_err(private_error)?
    };
    cursors.retain(|post, _| anchors.iter().any(|(id, _)| id == post));
    let limit = (120 / anchors.len().max(1)).clamp(1, 24);
    let mut replies = Vec::new();
    let mut names = HashMap::new();
    for (post, pending) in &anchors {
        op.check()?;
        if *pending && let Some(anchor) = read.event(parse_id(post)?)? {
            match build_reply(read, &anchor, String::new()) {
                Ok(base) => confirm(read, &anchor, &base, op)?,
                Err(SocialError::ContentUnavailable) => {}
                Err(error) => return Err(error),
            }
        }
        let cursor = cursors.get(post);
        let older = cursor.is_none_or(|cursor| cursor.older);
        let (compare, order) = if older { ("<", "DESC") } else { (">", "ASC") };
        let sql = format!(
            "SELECT r.id,r.parent_id,r.author,r.peer,r.created_at,r.body,substr(p.body,1,128)
             FROM private_replies r LEFT JOIN private_replies p ON p.id=r.parent_id
             WHERE r.post_id=?1 AND r.pending_tags IS NULL AND (r.created_at,r.id) {compare} (?2,?3)
             ORDER BY r.created_at {order},r.id {order}"
        );
        let mut q = read.private.prepare_cached(&sql).map_err(private_error)?;
        let mut rows = q
            .query((
                post,
                cursor.map_or(i64::MAX, |value| value.created_at as i64),
                cursor.map_or("", |value| &value.id),
            ))
            .map_err(private_error)?;
        let start = replies.len();
        let mut extra = false;
        while let Some(row) = rows.next().map_err(private_error)? {
            op.check()?;
            let peer: String = row.get(3).map_err(private_error)?;
            let peer_key = parse_account(&peer)?;
            if !moderation.author_allowed(peer_key) {
                continue;
            }
            if replies.len() - start == limit {
                extra = true;
                break;
            }
            let author: String = row.get(2).map_err(private_error)?;
            replies.push(PrivateReply {
                id: row.get(0).map_err(private_error)?,
                target: PrivateReplyTarget {
                    post_id: post.to_owned(),
                    parent_id: row.get(1).map_err(private_error)?,
                },
                author_name: name(read, &mut names, parse_account(&author)?)?,
                author,
                peer_name: name(read, &mut names, peer_key)?,
                peer,
                created_at: u64::try_from(row.get::<_, i64>(4).map_err(private_error)?)
                    .map_err(|_| SocialError::PrivateStorage)?,
                text: row.get(5).map_err(private_error)?,
                parent_excerpt: row.get(6).map_err(private_error)?,
                older: false,
                newer: false,
                delivery: None,
            })
        }
        let slice = &mut replies[start..];
        if older {
            slice.reverse()
        }
        if let Some(first) = slice.first_mut() {
            first.older = if older { extra } else { true }
        }
        if let Some(last) = slice.last_mut() {
            last.newer = if older { cursor.is_some() } else { extra };
            if !last.newer {
                cursors.remove(post);
            }
        }
    }
    let own_ids = replies
        .iter()
        .filter(|entry| entry.author != entry.peer)
        .map(|entry| parse_id(&entry.id))
        .collect::<Result<Vec<_>, _>>()?;
    let states = publication::private_reply_states(read.private, &own_ids)?;
    for (entry, id) in replies
        .iter_mut()
        .filter(|entry| entry.author != entry.peer)
        .zip(own_ids)
    {
        entry.delivery = states.get(&id).copied();
    }
    Ok(replies)
}
