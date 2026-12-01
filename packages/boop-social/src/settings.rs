use std::sync::Arc;

use rusqlite::Connection;
use serde::{Deserialize, Serialize};

use crate::storage::private_error;
use crate::{ModerationSettings, SocialCancellation, SocialError, SocialSession};

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum DiscoverEngagement {
    #[default]
    Low,
    Medium,
    High,
}

impl DiscoverEngagement {
    pub(crate) fn qualifies(self, likes: u32, replies: u32) -> bool {
        let (minimum_likes, minimum_replies) = match self {
            Self::Low => (4, 2),
            Self::Medium => (8, 4),
            Self::High => (16, 8),
        };
        likes >= minimum_likes || replies >= minimum_replies
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
pub struct DiscoverEngagementStatus {
    pub level: DiscoverEngagement,
    #[serde(serialize_with = "crate::browsing::decimal")]
    pub revision: u64,
}

#[derive(Serialize)]
pub(crate) struct SettingsSnapshot {
    personalization_enabled: bool,
    discover_engagement: DiscoverEngagement,
    moderation: ModerationSettings,
    notification_device_alerts: bool,
}

pub(crate) fn migrate(db: &Connection) -> Result<(), SocialError> {
    db.execute_batch(
        "CREATE TABLE discover_engagement (
            id INTEGER PRIMARY KEY CHECK(id=1),
            level TEXT NOT NULL CHECK(level IN ('low','medium','high'))
         );
         INSERT INTO discover_engagement VALUES(1,'low');",
    )
    .map_err(private_error)
}

pub(crate) fn load(db: &Connection) -> Result<DiscoverEngagement, SocialError> {
    let level: String = db
        .query_row(
            "SELECT level FROM discover_engagement WHERE id=1",
            [],
            |row| row.get(0),
        )
        .map_err(private_error)?;
    match level.as_str() {
        "low" => Ok(DiscoverEngagement::Low),
        "medium" => Ok(DiscoverEngagement::Medium),
        "high" => Ok(DiscoverEngagement::High),
        _ => Err(SocialError::PrivateStorage),
    }
}

fn save(db: &Connection, level: DiscoverEngagement) -> Result<(), SocialError> {
    let level = match level {
        DiscoverEngagement::Low => "low",
        DiscoverEngagement::Medium => "medium",
        DiscoverEngagement::High => "high",
    };
    db.execute(
        "UPDATE discover_engagement SET level=?1 WHERE id=1",
        [level],
    )
    .map_err(private_error)?;
    Ok(())
}

impl SocialSession {
    pub(crate) async fn settings_snapshot(
        self: Arc<Self>,
        cancellation: Arc<SocialCancellation>,
    ) -> Result<SettingsSnapshot, SocialError> {
        self.run(cancellation, |session, operation, _| async move {
            session
                .with_store(&operation, |store| {
                    Ok(SettingsSnapshot {
                        personalization_enabled: crate::personalization::enabled(&store.private)?,
                        discover_engagement: store.discover_engagement.borrow().level,
                        moderation: store.moderation.settings().clone(),
                        notification_device_alerts: *store.notification_delivery.borrow(),
                    })
                })
                .await
        })
        .await
    }

    pub async fn discover_engagement_status(
        self: Arc<Self>,
        cancellation: Arc<SocialCancellation>,
    ) -> Result<DiscoverEngagementStatus, SocialError> {
        self.run(cancellation, |session, operation, _| async move {
            session
                .with_store(&operation, |store| Ok(*store.discover_engagement.borrow()))
                .await
        })
        .await
    }

    pub async fn set_discover_engagement(
        self: Arc<Self>,
        level: DiscoverEngagement,
        cancellation: Arc<SocialCancellation>,
    ) -> Result<DiscoverEngagementStatus, SocialError> {
        self.run(cancellation, move |session, operation, _| async move {
            session
                .with_store(&operation, |store| {
                    let mut status = *store.discover_engagement.borrow();
                    if status.level != level {
                        save(&store.private, level)?;
                        status.level = level;
                        status.revision += 1;
                        store.discover_engagement.send_replace(status);
                    }
                    Ok(status)
                })
                .await
        })
        .await
    }
}
