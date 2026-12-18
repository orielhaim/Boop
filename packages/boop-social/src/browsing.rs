use std::sync::Arc;

use serde::{Deserialize, Serialize, Serializer};

use crate::presentation::{ReadView, Target};
use crate::{
    ContentTarget, FeedSource, GraphDirection, MediaAttachment, ProfileLookup, PublicMediaDownload,
    SearchQuery, SearchRequest, SearchScope, SocialCancellation, SocialError, SocialSession,
    SocialWindow, WindowActivity, WindowRevision,
};

// Keep the typed projections identical across the two Expo adapters. Decimal revisions
// cross the JavaScript boundary without truncating the native u64 counters.
pub(crate) fn decimal<S: Serializer>(value: &u64, serializer: S) -> Result<S::Ok, S::Error> {
    serializer.serialize_str(&value.to_string())
}

pub(crate) fn read_limited<T: for<'de> Deserialize<'de>>(
    value: &str,
    bytes: usize,
) -> Result<T, SocialError> {
    if value.len() > bytes {
        return Err(SocialError::InvalidConfiguration);
    }
    serde_json::from_str(value).map_err(|_| SocialError::InvalidConfiguration)
}

fn read<T: for<'de> Deserialize<'de>>(value: &str) -> Result<T, SocialError> {
    read_limited(value, 24 * 1024)
}

pub(crate) fn write(value: impl Serialize) -> Result<String, SocialError> {
    serde_json::to_string(&value).map_err(|_| SocialError::Runtime)
}

#[derive(Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
enum BrowseRequest {
    Search {
        text: String,
        scope: SearchScope,
        remote_relays: Vec<String>,
    },
    Profile {
        public_key: String,
        refresh: bool,
    },
    Reference {
        target: ContentTarget,
    },
    PrivateReplyContext {
        target: crate::PrivateReplyTarget,
    },
    HiddenPost {
        event_id: String,
    },
    MutedAccounts {
        public_keys: Vec<String>,
    },
    Connections {
        public_key: String,
        direction: String,
        after: Option<String>,
    },
    Discover,
    Lists {
        refresh: bool,
    },
    Notifications {
        cursor: Option<String>,
        limit: Option<u32>,
    },
    ObserveNotifications {
        revision: String,
    },
    MarkRead {
        ids: Vec<String>,
    },
}

#[uniffi::export]
impl SocialSession {
    pub async fn open_browsing_feed(
        self: Arc<Self>,
        source_json: String,
        size: u32,
        cancellation: Arc<SocialCancellation>,
    ) -> Result<Arc<SocialWindow>, SocialError> {
        self.open_feed_with_activity(
            read::<FeedSource>(&source_json)?,
            size,
            cancellation,
            WindowActivity::Suspended,
        )
        .await
    }

    pub async fn open_browsing_thread(
        self: Arc<Self>,
        target_json: String,
        size: u32,
        cancellation: Arc<SocialCancellation>,
    ) -> Result<Arc<SocialWindow>, SocialError> {
        self.open_thread_with_activity(
            read::<ContentTarget>(&target_json)?,
            size,
            cancellation,
            WindowActivity::Suspended,
        )
        .await
    }

    pub async fn browse_json(
        self: Arc<Self>,
        request_json: String,
        cancellation: Arc<SocialCancellation>,
    ) -> Result<String, SocialError> {
        match read(&request_json)? {
            BrowseRequest::Search {
                text,
                scope,
                remote_relays,
            } => write(
                self.search(
                    SearchRequest {
                        query: SearchQuery::Text { text, scope },
                        limit: 40,
                        remote_relays,
                    },
                    cancellation,
                )
                .await?,
            ),
            BrowseRequest::Profile {
                public_key,
                refresh,
            } => write(
                self.profile(
                    public_key,
                    if refresh {
                        ProfileLookup::RefreshWithFollowers
                    } else {
                        ProfileLookup::CacheOnly
                    },
                    cancellation,
                )
                .await?,
            ),
            BrowseRequest::PrivateReplyContext { target } => write(
                self.cached_moderated_read(cancellation, move |read| {
                    crate::private_replies::reply_context(&read, &target)
                })
                .await?,
            ),
            BrowseRequest::Reference { target } => {
                let parsed = Target::parse(&target)?;
                write(
                    self.cached_moderated_read(cancellation, move |read| {
                        read.cached_reference(&parsed.view())
                    })
                    .await?,
                )
            }
            BrowseRequest::HiddenPost { event_id } => {
                let id = nostr::prelude::EventId::from_hex(&event_id)
                    .map_err(|_| SocialError::InvalidEvent)?;
                write(
                    self.cached_moderated_read(cancellation, move |read| {
                        read.cached_hidden_post(id)
                    })
                    .await?,
                )
            }
            BrowseRequest::MutedAccounts { public_keys } => {
                if public_keys.len() > 32 {
                    return Err(SocialError::InvalidConfiguration);
                }
                let authors = public_keys
                    .into_iter()
                    .map(|key| crate::host::parse_account(&key))
                    .collect::<Result<_, _>>()?;
                write(
                    self.cached_moderated_read(cancellation, move |read| {
                        read.cached_muted_profiles(&authors)
                    })
                    .await?,
                )
            }
            BrowseRequest::Connections {
                public_key,
                direction,
                after,
            } => {
                let direction = match direction.as_str() {
                    "following" => GraphDirection::Following,
                    "followers" => GraphDirection::Followers,
                    "shared" => GraphDirection::Shared,
                    _ => return Err(SocialError::InvalidConfiguration),
                };
                write(
                    self.browse_connections(public_key, direction, after, cancellation)
                        .await?,
                )
            }
            BrowseRequest::Discover => write(self.browsing_candidates(cancellation).await?),
            BrowseRequest::Lists { refresh } => {
                write(self.browsing_lists(refresh, cancellation).await?)
            }
            BrowseRequest::Notifications { cursor, limit } => write(
                self.notification_page(limit.unwrap_or(32), cursor, cancellation)
                    .await?,
            ),
            BrowseRequest::ObserveNotifications { revision } => {
                let revision = revision
                    .parse()
                    .map_err(|_| SocialError::InvalidConfiguration)?;
                write(
                    self.observe_notifications(revision, cancellation)
                        .await?
                        .to_string(),
                )
            }
            BrowseRequest::MarkRead { ids } => {
                self.mark_notifications_read(ids).await?;
                write(())
            }
        }
    }

    pub async fn download_browsing_media(
        self: Arc<Self>,
        attachment_json: String,
        cancellation: Arc<SocialCancellation>,
    ) -> Result<Arc<PublicMediaDownload>, SocialError> {
        #[derive(Deserialize)]
        #[serde(untagged)]
        enum Request {
            Post {
                post_id: String,
                attachment: MediaAttachment,
            },
            Standalone(MediaAttachment),
        }
        let (attachment, post) = match read::<Request>(&attachment_json)? {
            Request::Post {
                post_id,
                attachment,
            } => (
                attachment,
                Some(
                    nostr::prelude::EventId::from_hex(&post_id)
                        .map_err(|_| SocialError::InvalidConfiguration)?,
                ),
            ),
            Request::Standalone(attachment) => (attachment, None),
        };
        self.open_public_media(attachment, None, post, cancellation)
            .await
    }
}

impl SocialSession {
    async fn cached_moderated_read<T: Send + 'static>(
        self: Arc<Self>,
        cancellation: Arc<SocialCancellation>,
        project: impl FnOnce(ReadView<'_>) -> Result<T, SocialError> + Send + 'static,
    ) -> Result<T, SocialError> {
        self.run(cancellation, move |session, operation, _| async move {
            session.ensure_blocks(&operation).await?;
            let viewer = session.account_signer()?.account;
            session
                .with_store(&operation, |store| {
                    if !store.moderation.ready() {
                        return Err(SocialError::ModerationUnavailable);
                    }
                    crate::moderation::refresh_distance(store, viewer, &operation)?;
                    let read = store
                        .read_view()?
                        .with_state(&store.moderation, &store.lists)
                        .with_neighborhood(store.graph.neighborhood());
                    project(read)
                })
                .await
        })
        .await
    }
}

#[uniffi::export]
impl SocialWindow {
    pub fn snapshot_json(&self) -> Result<String, SocialError> {
        write(self.snapshot()?)
    }

    pub async fn observe_json(
        &self,
        after: WindowRevision,
        cancellation: Arc<SocialCancellation>,
    ) -> Result<String, SocialError> {
        write(self.observe(after, cancellation).await?)
    }
}
