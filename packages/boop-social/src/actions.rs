use std::sync::Arc;

use serde::Deserialize;

use crate::moderation::ModerationChange;
use crate::{
    ContentTarget, DiscoverEngagement, DraftContent, EngagementDetailKind, IdentityBase,
    IdentityMutationOutcome, ListAddress, ListChange, ModerationSettings, PublicMediaLimits,
    PublicMediaSource, Publication, ReportReason, ReportRequest, SocialCancellation, SocialError,
    SocialReaction, SocialSession,
};

#[derive(Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
enum Request {
    SettingsSnapshot,
    DiscoverEngagementStatus,
    SetDiscoverEngagement {
        level: DiscoverEngagement,
    },
    NotificationDeviceAlerts,
    SetNotificationDeviceAlerts {
        enabled: bool,
    },
    RetryNotificationDelivery,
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
    SetLike {
        target: ContentTarget,
        liked: bool,
        token: String,
        previous: Option<String>,
    },
    Repost {
        target: ContentTarget,
        token: String,
    },
    PersonalizationStatus,
    PersonalizationEnable {
        enabled: bool,
    },
    PersonalizationReset,
    PersonalizationHide {
        event_id: String,
    },
    PersonalizationDwell {
        event_id: String,
        foreground_seconds: u32,
    },
    PersonalizationProfileDwell {
        public_key: String,
        foreground_seconds: u32,
    },
    PersonalizationTopicDwell {
        topic: String,
        foreground_seconds: u32,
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
    ModerationSettings,
    SetModerationSettings {
        settings: ModerationSettings,
    },
    ModerationUpdate {
        change: ModerationChange,
    },
    Report {
        token: String,
        author: String,
        event_id: Option<String>,
        reason: ReportReason,
        details: String,
        confirmed: bool,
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
            Request::SettingsSnapshot => write(self.settings_snapshot(cancellation).await?),
            Request::DiscoverEngagementStatus => {
                write(self.discover_engagement_status(cancellation).await?)
            }
            Request::SetDiscoverEngagement { level } => {
                write(self.set_discover_engagement(level, cancellation).await?)
            }
            Request::NotificationDeviceAlerts => {
                write(self.notification_device_alerts(None, cancellation).await?)
            }
            Request::SetNotificationDeviceAlerts { enabled } => write(
                self.notification_device_alerts(Some(enabled), cancellation)
                    .await?,
            ),
            Request::RetryNotificationDelivery => {
                self.retry_notification_delivery().await?;
                write(())
            }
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
                let interest = self
                    .clone()
                    .read_draft(id.clone())
                    .await?
                    .and_then(|draft| match draft.content {
                        DraftContent::Reply { parent, .. } => Some((parent, 1.0)),
                        DraftContent::Quote { target, .. } => Some((target, 1.5)),
                        _ => None,
                    });
                let publication = self
                    .clone()
                    .publish_draft(token.clone(), id, version, cancellation.clone())
                    .await?;
                if let Some((target, delta)) = interest {
                    self.clone()
                        .record_personalization_target_for_mutation(
                            token,
                            target,
                            delta,
                            cancellation,
                        )
                        .await;
                }
                write(publication)
            }
            Request::Publications => write(self.outbox().await?),
            Request::Publication { token } => write(self.publication_status(token).await?),
            Request::RetryPublication { token } => write(self.retry_publication(token).await?),
            Request::CancelPublication { token } => write(self.cancel_publication(token).await?),
            Request::Follow {
                pubkey,
                following,
                token,
            } => {
                let outcome = self
                    .clone()
                    .set_follow(
                        token.clone(),
                        pubkey.clone(),
                        following,
                        cancellation.clone(),
                    )
                    .await?;
                if matches!(
                    &outcome,
                    IdentityMutationOutcome::Applied | IdentityMutationOutcome::Queued(_)
                ) {
                    let _ = self
                        .clone()
                        .record_personalization_author_action(
                            token,
                            pubkey,
                            if following { 2.0 } else { -1.0 },
                            cancellation,
                        )
                        .await;
                }
                write(receipt(outcome))
            }
            Request::React {
                target,
                reaction,
                token,
            } => {
                let delta = match &reaction {
                    SocialReaction::Like => 2.0,
                    SocialReaction::Dislike => -3.0,
                    SocialReaction::Emoji { .. } | SocialReaction::CustomEmoji { .. } => 1.0,
                };
                let publication = self
                    .clone()
                    .publish_reaction(
                        token.clone(),
                        target.clone(),
                        reaction,
                        cancellation.clone(),
                    )
                    .await?;
                self.clone()
                    .record_personalization_target_for_mutation(token, target, delta, cancellation)
                    .await;
                write(publication)
            }
            Request::SetLike {
                target,
                liked,
                token,
                previous,
            } => {
                let receipt = self
                    .clone()
                    .set_like(
                        token.clone(),
                        target.clone(),
                        liked,
                        previous,
                        cancellation.clone(),
                    )
                    .await?;
                if liked && receipt.is_some() {
                    self.clone()
                        .record_personalization_target_for_mutation(
                            token,
                            target,
                            2.0,
                            cancellation,
                        )
                        .await;
                }
                write(receipt)
            }
            Request::Repost { target, token } => {
                let publication = self
                    .clone()
                    .publish_repost(token.clone(), target.clone(), cancellation.clone())
                    .await?;
                self.clone()
                    .record_personalization_target_for_mutation(token, target, 2.0, cancellation)
                    .await;
                write(publication)
            }
            Request::PersonalizationStatus => {
                write(self.clone().personalization_status(cancellation).await?)
            }
            Request::PersonalizationEnable { enabled } => {
                self.clone()
                    .set_personalization_enabled(enabled, cancellation)
                    .await?;
                write(serde_json::json!({}))
            }
            Request::PersonalizationReset => {
                self.clone().reset_personalization(cancellation).await?;
                write(serde_json::json!({}))
            }
            Request::PersonalizationHide { event_id } => {
                self.clone()
                    .hide_personalization_event(event_id, cancellation)
                    .await?;
                write(serde_json::json!({}))
            }
            Request::PersonalizationDwell {
                event_id,
                foreground_seconds,
            } => {
                self.clone()
                    .record_personalization_dwell(event_id, foreground_seconds, cancellation)
                    .await?;
                write(serde_json::json!({}))
            }
            Request::PersonalizationProfileDwell {
                public_key,
                foreground_seconds,
            } => {
                self.clone()
                    .record_personalization_profile_dwell(
                        public_key,
                        foreground_seconds,
                        cancellation,
                    )
                    .await?;
                write(serde_json::json!({}))
            }
            Request::PersonalizationTopicDwell {
                topic,
                foreground_seconds,
            } => {
                self.clone()
                    .record_personalization_topic_dwell(topic, foreground_seconds, cancellation)
                    .await?;
                write(serde_json::json!({}))
            }
            Request::Vote {
                target: ContentTarget::Event { id },
                choices,
                token,
            } => {
                let publication = self
                    .clone()
                    .vote_in_poll(token.clone(), id.clone(), choices, cancellation.clone())
                    .await?;
                let _ = self
                    .clone()
                    .record_personalization_target_action(token, id, 1.5, cancellation)
                    .await;
                write(publication)
            }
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
            } => {
                let bookmark = matches!(
                    address.kind,
                    crate::ListKind::Bookmarks | crate::ListKind::BookmarkSet
                )
                .then(|| match &change {
                    ListChange::SetEntry {
                        entry: crate::ListEntry::Event { event_id },
                        present,
                        ..
                    } => Some((event_id.clone(), if *present { 2.0 } else { -1.0 })),
                    _ => None,
                })
                .flatten();
                let outcome = self
                    .clone()
                    .edit_list(
                        token.clone(),
                        address,
                        base(event_id),
                        change,
                        cancellation.clone(),
                    )
                    .await?;
                if matches!(
                    &outcome,
                    IdentityMutationOutcome::Applied | IdentityMutationOutcome::Queued(_)
                ) && let Some((event_id, delta)) = bookmark
                {
                    let _ = self
                        .clone()
                        .record_personalization_target_action(token, event_id, delta, cancellation)
                        .await;
                }
                write(receipt(outcome))
            }
            Request::ModerationSettings => write(self.clone().moderation_settings().await?),
            Request::SetModerationSettings { settings } => {
                self.clone().set_moderation_settings(settings).await?;
                write(serde_json::json!({}))
            }
            Request::ModerationUpdate { change } => {
                self.clone().update_moderation(change, cancellation).await?;
                write(serde_json::json!({}))
            }
            Request::Report {
                token,
                author,
                event_id,
                reason,
                details,
                confirmed,
            } => write(
                self.submit_report(
                    token,
                    ReportRequest {
                        author,
                        event_id,
                        reason,
                        details,
                        confirmed,
                    },
                    cancellation,
                )
                .await?,
            ),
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
                    max_bytes: crate::media::DEFAULT_MEDIA_BYTES,
                    timeout_secs: 300,
                    idle_timeout_secs: 45,
                }),
                cancellation,
            )
            .await?;
        crate::browsing::write(attachment)
    }
}
