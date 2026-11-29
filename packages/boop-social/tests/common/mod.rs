use std::sync::Arc;
use std::time::Duration;

use boop_social::{
    DraftContent, HostSigner, PostComposition, Publication, RelayConfig, SessionPolicy,
    SocialEngine, SocialOptions, SocialSession,
};
use rstest::fixture;
use tempfile::TempDir;

pub const ENABLED: SessionPolicy = SessionPolicy {
    enabled: true,
    foreground: true,
    unlocked: true,
};

pub const STORAGE_KEY: [u8; 32] = [0x5a; 32];

pub fn text_post(text: &str) -> DraftContent {
    DraftContent::Post {
        post: PostComposition {
            text: text.into(),
            hashtags: Vec::new(),
            mentioned_authors: Vec::new(),
            sensitive: false,
            attachments: Vec::new(),
        },
    }
}

#[fixture]
pub fn root() -> TempDir {
    tempfile::tempdir().unwrap()
}

pub fn options(root: &TempDir, timeout_ms: u32, allow_loopback_relay: bool) -> SocialOptions {
    SocialOptions {
        storage_root: root.path().to_str().unwrap().to_owned(),
        cache_mib: 16,
        operation_timeout_ms: timeout_ms,
        allow_loopback_relay,
    }
}

pub async fn enable(
    engine: &Arc<SocialEngine>,
    signer: &Arc<impl HostSigner + 'static>,
) -> Arc<SocialSession> {
    let account = signer.public_key().await.unwrap();
    let session = engine
        .clone()
        .activate(account, signer.clone(), STORAGE_KEY.to_vec())
        .await
        .unwrap();
    session.clone().set_policy(ENABLED).unwrap();
    session
}

pub fn write_relay(url: impl Into<String>) -> RelayConfig {
    RelayConfig {
        url: url.into(),
        read: true,
        write: true,
        discovery: false,
    }
}

pub async fn await_publication(
    session: &Arc<SocialSession>,
    token: &str,
    budget: Duration,
    reached: impl Fn(&Publication) -> bool,
) -> Publication {
    tokio::time::timeout(budget, async {
        let mut interval = tokio::time::interval(Duration::from_millis(20));
        interval.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
        loop {
            interval.tick().await;
            let status = session
                .clone()
                .publication_status(token.into())
                .await
                .unwrap()
                .unwrap();
            if reached(&status) {
                return status;
            }
        }
    })
    .await
    .expect("publication did not reach the expected relay state")
}
