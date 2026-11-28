mod config;
mod content;
mod engine;
mod error;
mod feed;
mod host;
mod identity;
mod media;
mod presentation;
mod protocol;
mod publication;
mod relay;
mod routing;
mod runtime;
mod session;
mod storage;
mod sync;
mod thread;
mod time;
mod window;
mod window_sync;

pub use config::{SessionPolicy, SocialOptions};
pub use content::{ContentDocument, ContentFormat, ContentMark, ContentNode};
pub use engine::SocialEngine;
pub use error::{HostError, SocialError};
pub use feed::FeedSource;
pub use host::{HostSigner, SignEventRequest, SigningPurpose};
pub use identity::{HostIdentityRequest, IdentityBase, IdentityChange, IdentityKind, ProfileField};
pub use media::{MediaAttachment, PublicMediaDownload, PublicMediaUpload};
pub use presentation::{
    AuthorRelationship, ContentReference, ContentTarget, EngagementSummary, PostKind, PostPreview,
    PostView, PostVisibility, ProfileSummary, ReactionLabel, ReactionSummary,
};
pub use protocol::{EventReference, PublicEventClass, PublicEventInfo};
pub use publication::{Publication, PublicationState, RelayPublication, RelayPublicationState};
pub use relay::RequestPriority;
pub use routing::RelayConfig;
pub use runtime::SocialCancellation;
pub use session::SocialSession;
pub use sync::{Coverage, CoverageState, SyncQuery};
pub use thread::{ThreadContext, ThreadReply, ThreadView};
pub use window::{
    SocialWindow, WindowDelta, WindowInfo, WindowRevision, WindowSnapshot, WindowSync, WindowUpdate,
};

uniffi::setup_scaffolding!();
