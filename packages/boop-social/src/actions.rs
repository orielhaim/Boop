use std::sync::Arc;

use serde::Deserialize;

use crate::{
    ContentTarget, DraftContent, EngagementDetailKind, IdentityBase, IdentityMutationOutcome,
    ListAddress, ListChange, PublicMediaLimits, PublicMediaSource, Publication, SocialCancellation,
    SocialError, SocialReaction, SocialSession,
};

#[derive(Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
enum Request {
    Drafts,
    ReadDraft {
        id: String,
    },
    CreateDraft {
        content: DraftContent,
    },
    UpdateDraft {
        id: String,
        revision: String,
        content: DraftContent,
    },
    DiscardDraft {
        id: String,
        revision: String,
    },
    PublishDraft {
        id: String,
        revision: String,
    },
    Publications,
    Publication {
        token: String,
    },
    RetryPublication {
        token: String,
    },
    CancelPublication {
        token: String,
    },
    Follow {
        pubkey: String,
        following: bool,
        token: String,
    },
    React {
        target: ContentTarget,
        reaction: SocialReaction,
        token: String,
    },
    Repost {
        target: ContentTarget,
        token: String,
    },
    Vote {
        target: ContentTarget,
        choices: Vec<String>,
        token: String,
    },
    Engagement {
        target: ContentTarget,
        detail: EngagementDetailKind,
    },
    ReadList {
        address: ListAddress,
    },
    EditList {
        address: ListAddress,
        base: Option<String>,
        change: ListChange,
        token: String,
    },
}

fn revision(value: &str) -> Result<u64, SocialError> {
    value.parse().map_err(|_| SocialError::InvalidConfiguration)
}

fn base(event_id: Option<String>) -> IdentityBase {
    event_id.map_or(IdentityBase::Initialize, |event_id| IdentityBase::Current {
        event_id,
    })
}

fn receipt(outcome: IdentityMutationOutcome) -> Option<Publication> {
    match outcome {
        IdentityMutationOutcome::Queued(receipt) => Some(receipt),
        IdentityMutationOutcome::Unchanged | IdentityMutationOutcome::Applied => None,
    }
}

#[uniffi::export]
impl SocialSession {
    pub async fn action_json(
        self: Arc<Self>,
        request_json: String,
        cancellation: Arc<SocialCancellation>,
    ) -> Result<String, SocialError> {
        use crate::browsing::{read_limited, write};
        match read_limited(&request_json, 48 * 1024)? {
            Request::Drafts => write(self.editor_drafts().await?),
            Request::ReadDraft { id } => write(self.read_draft(id).await?),
            Request::CreateDraft { content } => write(self.create_draft(content).await?),
            Request::UpdateDraft {
                id,
                revision: version,
                content,
            } => write(self.update_draft(id, revision(&version)?, content).await?),
            Request::DiscardDraft {
                id,
                revision: version,
            } => {
                self.discard_draft(id, revision(&version)?).await?;
                write(())
            }
            Request::PublishDraft {
                id,
                revision: version,
            } => {
                let version = revision(&version)?;
                let token = format!("draft:{id}:{version}");
                write(self.publish_draft(token, id, version, cancellation).await?)
            }
            Request::Publications => write(self.outbox().await?),
            Request::Publication { token } => write(self.publication_status(token).await?),
            Request::RetryPublication { token } => write(self.retry_publication(token).await?),
            Request::CancelPublication { token } => write(self.cancel_publication(token).await?),
            Request::Follow {
                pubkey,
                following,
                token,
            } => write(receipt(
                self.set_follow(token, pubkey, following, cancellation)
                    .await?,
            )),
            Request::React {
                target,
                reaction,
                token,
            } => write(
                self.publish_reaction(token, target, reaction, cancellation)
                    .await?,
            ),
            Request::Repost { target, token } => {
                write(self.publish_repost(token, target, cancellation).await?)
            }
            Request::Vote {
                target: ContentTarget::Event { id },
                choices,
                token,
            } => write(self.vote_in_poll(token, id, choices, cancellation).await?),
            Request::Vote { .. } => Err(SocialError::InvalidEvent),
            Request::Engagement { target, detail } => write(
                self.engagement_details(target, detail, 64, true, cancellation)
                    .await?,
            ),
            Request::ReadList { address } => {
                let account = self.account();
                write(self.read_list(account, address, true, cancellation).await?)
            }
            Request::EditList {
                address,
                base: event_id,
                change,
                token,
            } => write(receipt(
                self.edit_list(token, address, base(event_id), change, cancellation)
                    .await?,
            )),
        }
    }

    pub async fn upload_attachment_json(
        self: Arc<Self>,
        source: Arc<PublicMediaSource>,
        server: String,
        mime: String,
        cancellation: Arc<SocialCancellation>,
    ) -> Result<String, SocialError> {
        let attachment = self
            .upload_public_media(
                source,
                server,
                mime,
                Some(PublicMediaLimits {
                    max_bytes: 32 * 1024 * 1024,
                    timeout_secs: 300,
                    idle_timeout_secs: 45,
                }),
                cancellation,
            )
            .await?;
        crate::browsing::write(attachment)
    }
}
