use std::{collections::BTreeSet, sync::Arc};

use nostr::nips::nip10::TextNoteReplyBuilder;
use nostr::nips::nip18::{Nip18Tag, RepostBuilder};
use nostr::nips::nip22::{self, CommentBuilder, CommentTarget};
use nostr::nips::nip25::ReactionBuilder;
use nostr::nips::nip30::Nip30Tag;
use nostr::prelude::{
    Coordinate, Event, EventBuilder, Filter, FinalizeUnsignedEvent, IntoEventBuilder, Kind,
    PublicKey, Tag, Timestamp,
};
use rusqlite::{Connection, OptionalExtension};
use serde::{Deserialize, Serialize};

use crate::presentation::{
    ReadView, Target, post_kind, reaction_label, reaction_target, reference_filters,
    reply_references,
};
use crate::runtime::Operation;
use crate::storage::{AccountStore, private_error};
use crate::{
    ContentTarget, GraphRelationship, ProfileSummary, Publication, RelayReadCoverage,
    SocialCancellation, SocialError, SocialSession, content, graph, publication,
};

const MAX_DRAFTS: u32 = 256;

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, uniffi::Record)]
pub struct PostComposition {
    pub text: String,
    pub hashtags: Vec<String>,
    pub mentioned_authors: Vec<String>,
    pub sensitive: bool,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub attachments: Vec<crate::PostAttachment>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, uniffi::Enum)]
pub enum DraftContent {
    Post {
        post: PostComposition,
    },
    Reply {
        post: PostComposition,
        parent: ContentTarget,
    },
    PrivateReply {
        text: String,
        target: crate::PrivateReplyTarget,
    },
    Quote {
        post: PostComposition,
        target: ContentTarget,
    },
    Poll {
        poll: crate::polls::PollComposition,
    },
    Article {
        article: ArticleComposition,
    },
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, uniffi::Record)]
pub struct ArticleComposition {
    #[serde(flatten)]
    pub extras: PostExtras,
    pub identifier: String,
    pub title: String,
    pub summary: Option<String>,
    pub text: String,
}

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize, uniffi::Record)]
pub struct PostExtras {
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub hashtags: Vec<String>,
    #[serde(default)]
    pub sensitive: bool,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub attachments: Vec<crate::PostAttachment>,
}

impl PostExtras {
    fn compose(
        &self,
        text: &str,
        title: Option<&str>,
        summary: Option<&str>,
    ) -> Result<(String, Vec<Tag>), SocialError> {
        let (body, mut tags) = compose_body(
            text,
            &self.hashtags,
            &[],
            self.sensitive,
            &self.attachments,
            crate::config::MAX_NOTE_BYTES,
        )?;
        for (key, value, limit) in [("title", title, 512), ("summary", summary, 1024)] {
            if let Some(value) = value.filter(|v| !v.trim().is_empty()) {
                if value.len() > limit
                    || value.contains('\0')
                    || content::contains_secret_identifier(value)
                {
                    return Err(SocialError::InvalidEvent);
                }
                tags.push(Tag::parse([key, value]).map_err(|_| SocialError::InvalidEvent)?);
            }
        }
        Ok((body, tags))
    }
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, uniffi::Record)]
pub struct LocalDraft {
    pub id: String,
    #[serde(serialize_with = "crate::browsing::decimal")]
    pub revision: u64,
    pub updated_at: i64,
    pub content: DraftContent,
}

#[derive(Clone, Debug, PartialEq, Eq, uniffi::Record)]
pub struct DraftSummary {
    pub id: String,
    pub revision: u64,
    pub updated_at: i64,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, uniffi::Enum)]
pub enum SocialReaction {
    Like,
    Dislike,
    Emoji {
        text: String,
    },
    CustomEmoji {
        shortcode: String,
        image_url: String,
    },
}

#[derive(Clone, Debug, uniffi::Record, serde::Serialize)]
pub struct ProfileView {
    pub profile: ProfileSummary,
    pub relationship: GraphRelationship,
    pub relay_coverage: Vec<RelayReadCoverage>,
}

#[derive(Clone, Copy, Debug, uniffi::Enum)]
pub enum ProfileLookup {
    CacheOnly,
    Refresh,
    RefreshWithFollowers,
}

enum PreparedAction {
    Public(nostr::prelude::UnsignedEvent, Option<BTreeSet<String>>),
    Private(crate::private_replies::Prepared),
}

enum Action {
    Compose(DraftContent),
    Repost(ContentTarget),
    React(ContentTarget, SocialReaction),
}

pub(crate) fn migrate(db: &Connection) -> Result<(), SocialError> {
    db.execute_batch(
        "CREATE TABLE social_drafts (
            id TEXT PRIMARY KEY DEFAULT (lower(hex(randomblob(16)))),
            revision INTEGER NOT NULL DEFAULT 1,
            updated_at INTEGER NOT NULL,
            content TEXT NOT NULL
        ) WITHOUT ROWID;",
    )
    .map_err(private_error)
}

#[derive(Debug, Serialize)]
pub(crate) struct EditorDraft {
    id: String,
    #[serde(serialize_with = "crate::browsing::decimal")]
    revision: u64,
    updated_at: i64,
    kind: &'static str,
    preview: String,
    attachments: usize,
    published_event: Option<String>,
}

fn editor_draft_index(db: &Connection) -> Result<Vec<EditorDraft>, SocialError> {
    // Load only one full draft at a time. Don't bridge entire articles, poll
    // choices, attachment URLs or reply targets just to paint the drafts list.
    let mut statement = db
        .prepare_cached(
            "SELECT d.id,d.revision,d.updated_at,d.content,coalesce(p.private_post_id,p.event_id)
         FROM social_drafts d LEFT JOIN publications p
           ON p.token='draft:'||d.id||':'||d.revision
           AND EXISTS(SELECT 1 FROM publication_relays r
                      WHERE r.token=p.token AND r.copy!=2 AND r.state='acknowledged')
         ORDER BY p.event_id IS NOT NULL, d.updated_at DESC, d.id",
        )
        .map_err(private_error)?;
    let mut rows = statement.query([]).map_err(private_error)?;
    let mut drafts = Vec::new();
    while let Some(row) = rows.next().map_err(private_error)? {
        let id: String = row.get(0).map_err(private_error)?;
        validate_draft_id(&id)?;
        let content: DraftContent = serde_json::from_str(
            row.get_ref(3)
                .map_err(private_error)?
                .as_str()
                .map_err(|_| SocialError::PrivateStorage)?,
        )
        .map_err(|_| SocialError::PrivateStorage)?;
        let (kind, text, attachments) = match content {
            DraftContent::Post { post } => ("post", post.text, post.attachments.len()),
            DraftContent::Reply { post, .. } => ("reply", post.text, post.attachments.len()),
            DraftContent::PrivateReply { .. } => ("private_reply", String::new(), 0),
            DraftContent::Quote { post, .. } => ("quote", post.text, post.attachments.len()),
            DraftContent::Article { article } => (
                "article",
                if article.title.trim().is_empty() {
                    article.text
                } else {
                    article.title
                },
                article.extras.attachments.len(),
            ),
            DraftContent::Poll { poll } => ("poll", poll.question, poll.extras.attachments.len()),
        };
        drafts.push(EditorDraft {
            id,
            revision: row
                .get::<_, i64>(1)
                .map_err(private_error)?
                .try_into()
                .map_err(|_| SocialError::PrivateStorage)?,
            updated_at: row.get(2).map_err(private_error)?,
            kind,
            preview: text.trim().chars().take(192).collect(),
            attachments,
            published_event: row.get(4).map_err(private_error)?,
        });
    }
    Ok(drafts)
}

fn validate_draft_id(id: &str) -> Result<(), SocialError> {
    if id.len() != 32
        || !id
            .bytes()
            .all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte))
    {
        return Err(SocialError::InvalidConfiguration);
    }
    Ok(())
}

fn read_draft(db: &Connection, id: &str) -> Result<Option<LocalDraft>, SocialError> {
    validate_draft_id(id)?;
    let row = db
        .query_row(
            "SELECT revision,updated_at,content FROM social_drafts WHERE id=?1",
            [id],
            |row| {
                Ok((
                    row.get::<_, i64>(0)?,
                    row.get::<_, i64>(1)?,
                    row.get::<_, String>(2)?,
                ))
            },
        )
        .optional()
        .map_err(private_error)?;
    row.map(|(revision, updated_at, content)| {
        Ok(LocalDraft {
            id: id.to_owned(),
            revision: revision
                .try_into()
                .map_err(|_| SocialError::PrivateStorage)?,
            updated_at,
            content: serde_json::from_str(&content).map_err(|_| SocialError::PrivateStorage)?,
        })
    })
    .transpose()
}

fn text_and_tags(
    post: &PostComposition,
    byte_limit: usize,
) -> Result<(String, Vec<Tag>), SocialError> {
    compose_body(
        &post.text,
        &post.hashtags,
        &post.mentioned_authors,
        post.sensitive,
        &post.attachments,
        byte_limit,
    )
}

fn compose_body(
    text: &str,
    hashtags: &[String],
    mentioned_authors: &[String],
    sensitive: bool,
    attachments: &[crate::PostAttachment],
    byte_limit: usize,
) -> Result<(String, Vec<Tag>), SocialError> {
    if text.len() > byte_limit
        || text.contains('\0')
        || content::contains_secret_identifier(text)
        || hashtags.len() > 32
        || mentioned_authors.len() > 32
    {
        return Err(SocialError::InvalidEvent);
    }
    let mut tags = Vec::new();
    for hashtag in hashtags {
        let hashtag = content::normalize_hashtag(hashtag).ok_or(SocialError::InvalidEvent)?;
        tags.push(Tag::hashtag(hashtag));
    }
    for mention in mentioned_authors {
        tags.push(Tag::public_key(crate::host::parse_account(mention)?));
    }
    if sensitive {
        tags.push(Tag::parse(["content-warning"]).map_err(|_| SocialError::InvalidEvent)?);
    }
    let text = crate::media::compose_attachments(text.to_owned(), attachments, &mut tags)?;
    if text.len() > byte_limit {
        return Err(SocialError::InvalidEvent);
    }
    Ok((text, tags))
}

impl DraftContent {
    // Replies are limited by the serialized wire event, never a character count.
    fn body_budget(&self) -> usize {
        if matches!(self, Self::Reply { .. } | Self::PrivateReply { .. }) {
            crate::config::MAX_EVENT_BYTES
        } else {
            crate::config::MAX_NOTE_BYTES
        }
    }

    fn encode(&self) -> Result<String, SocialError> {
        match self {
            Self::Post { post } => {
                text_and_tags(post, self.body_budget())?;
            }
            Self::Reply { post, parent }
            | Self::Quote {
                post,
                target: parent,
            } => {
                Target::parse(parent)?;
                text_and_tags(post, self.body_budget())?;
            }
            Self::PrivateReply { text, target } => target.check(text)?,
            Self::Poll { poll } => {
                poll.check_draft()?;
                poll.extras.compose(
                    &poll.question,
                    poll.title.as_deref(),
                    poll.summary.as_deref(),
                )?;
            }
            Self::Article { article } => {
                if article.identifier.len() > 180 {
                    return Err(SocialError::InvalidEvent);
                }
                article.extras.compose(
                    &article.text,
                    Some(&article.title),
                    article.summary.as_deref(),
                )?;
            }
        };
        serde_json::to_string(self).map_err(|_| SocialError::InvalidEvent)
    }
}

pub(crate) fn read_target(read: &ReadView<'_>, target: &Target) -> Result<Event, SocialError> {
    let event = read
        .resolve(target)?
        .ok_or(SocialError::ContentUnavailable)?;
    if !post_kind(event.kind)
        || event.is_expired()
        || !read.permits_post(&event)
        || read.withdrawals(&[&event])?.contains(&event.id)
    {
        return Err(SocialError::ContentUnavailable);
    }
    Ok(event)
}

fn reply_builder(
    read: &ReadView<'_>,
    parent: ContentTarget,
    text: String,
) -> Result<EventBuilder, SocialError> {
    let parent = read_target(read, &Target::parse(&parent)?)?;
    build_reply(read, &parent, text)
}

pub(crate) fn build_reply(
    read: &ReadView<'_>,
    parent: &Event,
    text: String,
) -> Result<EventBuilder, SocialError> {
    let ancestry = reply_references(parent);
    if ancestry
        .root
        .as_ref()
        .is_some_and(|root| matches!(root.target, Target::External(_)))
        && let Some(root @ CommentTarget::External { .. }) = nip22::extract_root(parent)
    {
        return Ok(CommentBuilder::new(text, parent)
            .root(root)
            .into_event_builder());
    }
    let root = match ancestry.root.or(ancestry.parent) {
        Some(reference) if !reference.target.matches(parent) => {
            read_target(read, &reference.target)?
        }
        _ => parent.clone(),
    };
    if parent.kind == Kind::TextNote && root.kind == Kind::TextNote {
        return Ok(TextNoteReplyBuilder::new(text, parent)
            .root(&root)
            .into_event_builder());
    }
    Ok(CommentBuilder::new(text, parent)
        .root(&root)
        .into_event_builder())
}

fn compose(read: &ReadView<'_>, content: DraftContent) -> Result<EventBuilder, SocialError> {
    if let DraftContent::Article { article } = content {
        let (body, tags) = article.extras.compose(
            &article.text,
            Some(&article.title),
            article.summary.as_deref(),
        )?;
        if !crate::lists::safe_text(&article.identifier, 180)
            || !crate::lists::safe_text(&article.title, 512)
            || article.title.trim().is_empty()
            || body.trim().is_empty()
        {
            return Err(SocialError::InvalidEvent);
        }
        return Ok(EventBuilder::new(Kind::from(30023u16), body)
            .tag(Tag::identifier(article.identifier))
            .tags(tags));
    }
    let post = match &content {
        DraftContent::Post { post }
        | DraftContent::Reply { post, .. }
        | DraftContent::Quote { post, .. } => post,
        DraftContent::PrivateReply { .. }
        | DraftContent::Poll { .. }
        | DraftContent::Article { .. } => {
            return Err(SocialError::InvalidEvent);
        }
    };
    let (text, tags) = text_and_tags(post, content.body_budget())?;
    let builder = match content {
        DraftContent::Post { .. } => {
            if text.trim().is_empty() {
                return Err(SocialError::InvalidEvent);
            }
            EventBuilder::new(Kind::TextNote, text)
        }
        DraftContent::Reply { parent, .. } => {
            if text.trim().is_empty() {
                return Err(SocialError::InvalidEvent);
            }
            reply_builder(read, parent, text)?
        }
        DraftContent::Quote { target, .. } => {
            let event = read_target(read, &Target::parse(&target)?)?;
            let quote = match event.coordinate().filter(|_| event.kind.is_addressable()) {
                Some(coordinate) => Nip18Tag::QuoteAddress {
                    coordinate,
                    relay_hint: None,
                },
                None => Nip18Tag::Quote {
                    id: event.id,
                    relay_hint: None,
                    public_key: Some(event.pubkey),
                },
            };
            EventBuilder::new(Kind::TextNote, text)
                .tag(quote)
                .tag(Tag::public_key(event.pubkey))
        }
        DraftContent::PrivateReply { .. }
        | DraftContent::Poll { .. }
        | DraftContent::Article { .. } => {
            return Err(SocialError::InvalidEvent);
        }
    };
    Ok(builder.tags(tags))
}

fn build(read: &ReadView<'_>, action: Action) -> Result<EventBuilder, SocialError> {
    match action {
        Action::Compose(draft) => compose(read, draft),
        Action::Repost(target) => {
            let event = read_target(read, &Target::parse(&target)?)?;
            Ok(RepostBuilder::new(&event).into_event_builder())
        }
        Action::React(target, reaction) => {
            use unicode_segmentation::UnicodeSegmentation;
            let event = read_target(read, &Target::parse(&target)?)?;
            let (text, emoji) = match reaction {
                SocialReaction::Like => ("+".to_owned(), None),
                SocialReaction::Dislike => ("-".to_owned(), None),
                SocialReaction::Emoji { text }
                    if crate::lists::safe_text(&text, 64)
                        && text.graphemes(true).count() == 1
                        && !text.chars().any(char::is_whitespace) =>
                {
                    (text, None)
                }
                SocialReaction::CustomEmoji {
                    shortcode,
                    image_url,
                } if (1..=32).contains(&shortcode.len())
                    && shortcode.bytes().all(|byte| {
                        byte.is_ascii_alphanumeric() || matches!(byte, b'_' | b'-')
                    }) =>
                {
                    let url = crate::media::safe_public_url(&image_url)
                        .ok_or(SocialError::InvalidMedia)?;
                    (
                        format!(":{shortcode}:"),
                        Some(Tag::from(Nip30Tag::Emoji {
                            shortcode,
                            image_url: url,
                            emoji_set: None,
                        })),
                    )
                }
                _ => return Err(SocialError::InvalidEvent),
            };
            Ok(ReactionBuilder::new(&event, text)
                .into_event_builder()
                .tag_maybe(emoji))
        }
    }
}

pub(crate) fn interaction_view<'a>(
    store: &'a mut AccountStore,
    account: PublicKey,
    operation: &Operation,
) -> Result<ReadView<'a>, SocialError> {
    if !store.moderation.ready() {
        return Err(SocialError::ModerationUnavailable);
    }
    crate::moderation::refresh_distance(store, account, operation)?;
    Ok(
        ReadView::new(&store.public()?.db, &store.private, account, false)?
            .with_state(&store.moderation, &store.lists)
            .with_neighborhood(store.graph.neighborhood()),
    )
}

impl SocialSession {
    pub(crate) async fn editor_drafts(self: Arc<Self>) -> Result<Vec<EditorDraft>, SocialError> {
        self.run(
            SocialCancellation::new(),
            move |session, operation, _| async move {
                session
                    .with_store(&operation, |store| editor_draft_index(&store.private))
                    .await
            },
        )
        .await
    }

    pub(crate) async fn set_like(
        self: Arc<Self>,
        token: String,
        target: ContentTarget,
        liked: bool,
        previous: Option<String>,
        cancellation: Arc<SocialCancellation>,
    ) -> Result<Option<Publication>, SocialError> {
        let request = serde_json::to_string(&("set_like", &target, liked, &previous))
            .map_err(|_| SocialError::InvalidEvent)?;
        self.run(
            cancellation,
            move |session, operation, network| async move {
                if let Some(receipt) = session
                    .with_store(&operation, |store| {
                        publication::status_for_request(&store.private, &token, &request)
                    })
                    .await?
                {
                    return Ok(Some(receipt));
                }
                session.ensure_blocks(&operation).await?;
                let account = session.account_signer()?.account;
                let parsed = Target::parse(&target)?;
                let prepared = session
                    .with_store(&operation, |store| {
                        let prior = match previous.as_deref() {
                            Some(token) => publication::signed_for_token(&store.private, token)?
                                .filter(|event| event.pubkey == account),
                            None => None,
                        };
                        let mut destinations = BTreeSet::new();
                        if let Some(token) = previous.as_deref()
                            && prior
                                .as_ref()
                                .is_some_and(|event| event.kind == Kind::Reaction)
                            && !liked
                            && let Some(receipt) = publication::status(&store.private, token)?
                        {
                            destinations.extend(receipt.relays.into_iter().map(|relay| relay.url));
                        }
                        let read = interaction_view(store, account, &operation)?;
                        let post = read_target(&read, &parsed)?;

                        let aliases = Target::aliases(&post).collect::<Vec<_>>();
                        let filters =
                            reference_filters(aliases.iter(), &[('e', &[7]), ('a', &[7])])
                                .into_iter()
                                .map(|filter| filter.author(account))
                                .collect::<Vec<_>>();
                        let (mut events, _) = read.read_related(&filters, 64)?;
                        let is_like = |event: &Event| {
                            event.kind == Kind::Reaction
                                && event.pubkey == account
                                && reaction_target(event)
                                    .is_some_and(|reference| reference.matches(&post))
                                && reaction_label(event).is_some_and(|label| label.text == "❤️")
                        };
                        events.retain(is_like);
                        let deletion = prior
                            .as_ref()
                            .filter(|event| event.kind == Kind::EventDeletion);
                        if liked {
                            let withdrawn = read.withdrawals(&events.iter().collect::<Vec<_>>())?;
                            if deletion.is_none()
                                && events.iter().any(|event| !withdrawn.contains(&event.id))
                            {
                                return Ok(None);
                            }
                            // Reusing a timestamp can recreate an already withdrawn reaction ID.
                            let created = events
                                .iter()
                                .chain(deletion)
                                .map(|event| event.created_at.as_secs().saturating_add(1))
                                .fold(Timestamp::now().as_secs(), u64::max);
                            let builder = ReactionBuilder::new(&post, "+")
                                .into_event_builder()
                                .custom_created_at(Timestamp::from_secs(created));
                            return Ok(Some((builder.finalize_unsigned(account), BTreeSet::new())));
                        }
                        if let Some(event) = prior.filter(is_like) {
                            events.push(event);
                        } else {
                            destinations.clear();
                        }
                        let withdrawn = read.withdrawals(&events.iter().collect::<Vec<_>>())?;
                        let created = events
                            .iter()
                            .map(|event| event.created_at.as_secs())
                            .fold(Timestamp::now().as_secs(), u64::max);
                        let ids = events
                            .into_iter()
                            .map(|event| event.id)
                            .filter(|id| !withdrawn.contains(id))
                            .collect::<BTreeSet<_>>();
                        if ids.is_empty() {
                            return Ok(None);
                        }
                        let tags = ids.into_iter().map(Tag::event);
                        let builder = EventBuilder::new(Kind::EventDeletion, "")
                            .tags(tags)
                            .custom_created_at(Timestamp::from_secs(created))
                            .tag(Tag::parse(["k", "7"]).map_err(|_| SocialError::InvalidEvent)?);
                        Ok(Some((builder.finalize_unsigned(account), destinations)))
                    })
                    .await?;
                let Some((unsigned, destinations)) = prepared else {
                    return Ok(None);
                };
                crate::protocol::validate_unsigned(&unsigned)?;
                let receipt = if destinations.is_empty() {
                    session
                        .enqueue_with_discovery(&network, &operation, &token, &request, &unsigned)
                        .await?
                } else {
                    session
                        .enqueue_to(&operation, &token, &request, &unsigned, destinations)
                        .await?
                };
                Ok(Some(receipt))
            },
        )
        .await
    }

    async fn publish_action(
        self: Arc<Self>,
        token: String,
        request: String,
        action: impl FnOnce(&Connection) -> Result<Action, SocialError> + Send + 'static,
        cancellation: Arc<SocialCancellation>,
    ) -> Result<Publication, SocialError> {
        self.run(
            cancellation,
            move |session, operation, network| async move {
                if let Some(existing) = session
                    .with_store(&operation, |store| {
                        publication::status_for_request(&store.private, &token, &request)
                    })
                    .await?
                {
                    return Ok(existing);
                }
                session.ensure_blocks(&operation).await?;
                let account = session.account_signer()?.account;
                let prepared = session
                    .with_store(&operation, |store| {
                        let action = action(&store.private)?;
                        if let Action::Compose(DraftContent::PrivateReply { text, target }) = action
                        {
                            let read = interaction_view(store, account, &operation)?;
                            return crate::private_replies::prepare(
                                &read, target, text, &operation,
                            )
                            .map(PreparedAction::Private);
                        }
                        let (unsigned, destinations) =
                            if let Action::Compose(DraftContent::Poll { poll }) = action {
                                interaction_view(store, account, &operation)?;
                                let relays = crate::routing::relays(&store.private)?
                                    .into_iter()
                                    .filter(|relay| relay.write)
                                    .map(|relay| relay.url)
                                    .take(crate::polls::MAX_RELAYS)
                                    .collect::<Vec<_>>();
                                if relays.is_empty() {
                                    return Err(SocialError::InvalidConfiguration);
                                }
                                let (question, tags) = poll.extras.compose(
                                    &poll.question,
                                    poll.title.as_deref(),
                                    poll.summary.as_deref(),
                                )?;
                                let (mut poll, destinations) =
                                    poll.build(relays, session.options.allow_loopback_relay)?;
                                if poll.ends_at.is_some_and(|ends| ends <= Timestamp::now()) {
                                    return Err(SocialError::InvalidEvent);
                                }
                                poll.title = question;
                                (
                                    poll.into_event_builder()
                                        .tags(tags)
                                        .finalize_unsigned(account),
                                    Some(destinations),
                                )
                            } else {
                                (
                                    build(&interaction_view(store, account, &operation)?, action)?
                                        .finalize_unsigned(account),
                                    None,
                                )
                            };
                        crate::protocol::validate_unsigned(&unsigned)?;
                        Ok(PreparedAction::Public(unsigned, destinations))
                    })
                    .await?;
                let (unsigned, destinations) = match prepared {
                    PreparedAction::Private(reply) => {
                        return reply.publish(&session, &operation, &token, &request).await;
                    }
                    PreparedAction::Public(event, relays) => (event, relays),
                };
                if let Some(destinations) = destinations {
                    session
                        .enqueue_to(&operation, &token, &request, &unsigned, destinations)
                        .await
                } else {
                    session
                        .enqueue_with_discovery(&network, &operation, &token, &request, &unsigned)
                        .await
                }
            },
        )
        .await
    }
}

#[uniffi::export]
impl SocialSession {
    pub async fn profile(
        self: Arc<Self>,
        public_key: String,
        lookup: ProfileLookup,
        cancellation: Arc<SocialCancellation>,
    ) -> Result<ProfileView, SocialError> {
        let author = crate::host::parse_account(&public_key)?;
        self.run(
            cancellation,
            move |session, operation, network| async move {
                session.ensure_blocks(&operation).await?;
                let account = session.account_signer()?.account;
                let check_visibility = |store: &AccountStore| {
                    if !store.moderation.ready() {
                        return Err(SocialError::ModerationUnavailable);
                    }
                    if store
                        .moderation
                        .blocks
                        .as_ref()
                        .is_some_and(|keys| keys.contains(&author))
                        || store.moderation.author_muted(author)
                    {
                        return Err(SocialError::ContentUnavailable);
                    }
                    Ok(())
                };
                session
                    .with_store(&operation, |store| check_visibility(store))
                    .await?;
                let mut relay_coverage = Vec::new();
                if !matches!(lookup, ProfileLookup::CacheOnly) {
                    let routes = session
                        .with_store(&operation, |store| {
                            crate::routing::Routing::load(store, &[author])
                        })
                        .await?;
                    let targets = operation
                        .wait(routes.read_routes(
                            &[author],
                            &[],
                            session.options.allow_loopback_relay,
                        ))
                        .await?;
                    let filter = Filter::new()
                        .author(author)
                        .kinds([Kind::Metadata, Kind::ContactList]);
                    let profile = crate::sync::read_interactive(
                        &session,
                        &network,
                        targets.into_keys(),
                        std::slice::from_ref(&filter),
                        &operation,
                    );
                    if matches!(lookup, ProfileLookup::RefreshWithFollowers) {
                        let followers = Filter::new()
                            .kind(Kind::ContactList)
                            .pubkey(author)
                            .limit(128);
                        let (profile_coverage, follower_coverage) = tokio::join!(
                            profile,
                            crate::sync::read_interactive(
                                &session,
                                &network,
                                routes.public_sample_relays(2).map(str::to_owned),
                                std::slice::from_ref(&followers),
                                &operation
                            )
                        );
                        relay_coverage = profile_coverage;
                        relay_coverage.extend(follower_coverage);
                    } else {
                        relay_coverage = profile.await;
                    }
                }
                session
                    .with_store(&operation, |store| {
                        check_visibility(store)?;
                        let hidden_authors = store
                            .moderation
                            .hidden_authors()
                            .ok_or(SocialError::ModerationUnavailable)?;
                        let (read, graph) = graph::read_graph(
                            store,
                            account,
                            session.options.allow_loopback_relay,
                            &operation,
                        )?;
                        let metadata = read
                            .latest(&Coordinate::new(Kind::Metadata, author))?
                            .filter(|event| !event.is_expired());
                        let metadata = match metadata {
                            Some(event) if read.withdrawals(&[&event])?.is_empty() => Some(event),
                            _ => None,
                        };
                        Ok(ProfileView {
                            profile: crate::presentation::profile(author, metadata.as_ref()),
                            relationship: graph.relationship(
                                &read,
                                author,
                                account,
                                Some(&hidden_authors),
                                &operation,
                            )?,
                            relay_coverage,
                        })
                    })
                    .await
            },
        )
        .await
    }

    pub async fn publish_post(
        self: Arc<Self>,
        token: String,
        post: DraftContent,
        cancellation: Arc<SocialCancellation>,
    ) -> Result<Publication, SocialError> {
        let request = post.encode()?;
        self.publish_action(
            token,
            request,
            move |_| Ok(Action::Compose(post)),
            cancellation,
        )
        .await
    }

    pub async fn publish_repost(
        self: Arc<Self>,
        token: String,
        target: ContentTarget,
        cancellation: Arc<SocialCancellation>,
    ) -> Result<Publication, SocialError> {
        let request =
            serde_json::to_string(&("repost", &target)).map_err(|_| SocialError::InvalidEvent)?;
        self.publish_action(
            token,
            request,
            move |_| Ok(Action::Repost(target)),
            cancellation,
        )
        .await
    }

    pub async fn publish_reaction(
        self: Arc<Self>,
        token: String,
        target: ContentTarget,
        reaction: SocialReaction,
        cancellation: Arc<SocialCancellation>,
    ) -> Result<Publication, SocialError> {
        let request = serde_json::to_string(&("reaction", &target, &reaction))
            .map_err(|_| SocialError::InvalidEvent)?;
        self.publish_action(
            token,
            request,
            move |_| Ok(Action::React(target, reaction)),
            cancellation,
        )
        .await
    }

    pub async fn create_draft(
        self: Arc<Self>,
        content: DraftContent,
    ) -> Result<LocalDraft, SocialError> {
        let encoded = content.encode()?;
        self.run(
            SocialCancellation::new(),
            move |session, operation, _| async move {
                session
                    .with_store(&operation, |store| {
                        let updated_at = crate::time::now().as_second();
                        let id = store
                            .private
                            .query_row(
                                "INSERT INTO social_drafts(updated_at,content) SELECT ?1,?2
                     WHERE (SELECT count(*) FROM social_drafts) < ?3 RETURNING id",
                                (updated_at, encoded, MAX_DRAFTS),
                                |row| row.get(0),
                            )
                            .optional()
                            .map_err(private_error)?
                            .ok_or(SocialError::PrivateStorageFull)?;
                        Ok(LocalDraft {
                            id,
                            revision: 1,
                            updated_at,
                            content,
                        })
                    })
                    .await
            },
        )
        .await
    }

    pub async fn read_draft(
        self: Arc<Self>,
        id: String,
    ) -> Result<Option<LocalDraft>, SocialError> {
        self.run(
            SocialCancellation::new(),
            move |session, operation, _| async move {
                session
                    .with_store(&operation, |store| read_draft(&store.private, &id))
                    .await
            },
        )
        .await
    }

    pub async fn list_drafts(self: Arc<Self>) -> Result<Vec<DraftSummary>, SocialError> {
        self.run(SocialCancellation::new(), move |session, operation, _| async move {
            session.with_store(&operation, |store| {
                let mut query = store.private.prepare_cached(
                    "SELECT id, revision, updated_at FROM social_drafts ORDER BY updated_at DESC, id",
                ).map_err(private_error)?;
                query.query_map([], |row| {
                    let revision: i64 = row.get(1)?;
                    Ok(DraftSummary {
                        id: row.get(0)?,
                        revision: revision.try_into().map_err(|_| rusqlite::Error::InvalidQuery)?,
                        updated_at: row.get(2)?,
                    })
                }).map_err(private_error)?.collect::<Result<Vec<_>, _>>().map_err(private_error)
            }).await
        }).await
    }

    pub async fn update_draft(
        self: Arc<Self>,
        id: String,
        expected_revision: u64,
        content: DraftContent,
    ) -> Result<LocalDraft, SocialError> {
        let encoded = content.encode()?;
        self.run(
            SocialCancellation::new(),
            move |session, operation, _| async move {
                session
                    .with_store(&operation, |store| {
                        let previous =
                            read_draft(&store.private, &id)?.ok_or(SocialError::DraftNotFound)?;
                        if previous.revision != expected_revision {
                            return Err(SocialError::DraftConflict);
                        }
                        if let DraftContent::PrivateReply { target, .. } = &previous.content {
                            let same_target = match &content {
                                DraftContent::PrivateReply { target: next, .. } => target == next,
                                DraftContent::Reply {
                                    parent: ContentTarget::Event { id },
                                    ..
                                } => target.parent_id.is_none() && *id == target.post_id,
                                _ => false,
                            };
                            if !same_target {
                                return Err(SocialError::DraftConflict);
                            }
                        }
                        if previous.content == content {
                            return Ok(previous);
                        }
                        let revision = previous
                            .revision
                            .checked_add(1)
                            .ok_or(SocialError::DraftConflict)?;
                        let sql_revision =
                            i64::try_from(revision).map_err(|_| SocialError::DraftConflict)?;
                        let updated_at = crate::time::now().as_second();
                        store.private.execute(
                    "UPDATE social_drafts SET updated_at=?2,content=?3,revision=?4 WHERE id=?1",
                    (&id, updated_at, encoded, sql_revision),
                ).map_err(private_error)?;
                        Ok(LocalDraft {
                            id,
                            revision,
                            updated_at,
                            content,
                        })
                    })
                    .await
            },
        )
        .await
    }

    pub async fn discard_draft(
        self: Arc<Self>,
        id: String,
        expected_revision: u64,
    ) -> Result<(), SocialError> {
        self.run(
            SocialCancellation::new(),
            move |session, operation, _| async move {
                session
                    .with_store(&operation, |store| {
                        if let Some(previous) = read_draft(&store.private, &id)? {
                            if previous.revision != expected_revision {
                                return Err(SocialError::DraftConflict);
                            }
                            store
                                .private
                                .execute("DELETE FROM social_drafts WHERE id=?1", [&id])
                                .map_err(private_error)?;
                        }
                        Ok(())
                    })
                    .await
            },
        )
        .await
    }

    pub async fn publish_draft(
        self: Arc<Self>,
        token: String,
        id: String,
        revision: u64,
        cancellation: Arc<SocialCancellation>,
    ) -> Result<Publication, SocialError> {
        let request = serde_json::to_string(&("draft", &id, revision))
            .map_err(|_| SocialError::InvalidEvent)?;
        self.publish_action(
            token,
            request,
            move |db| {
                let draft = read_draft(db, &id)?.ok_or(SocialError::DraftNotFound)?;
                if draft.revision != revision {
                    return Err(SocialError::DraftConflict);
                }
                Ok(Action::Compose(draft.content))
            },
            cancellation,
        )
        .await
    }
}
