mod actions;
mod browsing;
mod compose;
mod config;
mod content;
mod engagement;
mod engine;
mod error;
mod feed;
mod graph;
mod host;
mod identity;
mod ingestion;
mod lists;
mod media;
mod media_cache;
mod moderation;
mod notifications;
mod personalization;
mod polls;
mod presentation;
mod private_events;
mod private_replies;
mod protocol;
mod publication;
mod recommend;
mod relay;
mod routing;
mod runtime;
mod search;
mod session;
mod settings;
mod storage;
mod sync;
mod thread;
mod time;
mod window;
mod window_sync;

pub use compose::{
    ArticleComposition, DraftContent, DraftSummary, LocalDraft, PostComposition, PostExtras,
    ProfileLookup, ProfileView, SocialReaction,
};
pub use config::{SessionPolicy, SocialOptions};
pub use content::{ContentDocument, ContentFormat, ContentMark, ContentNode};
pub use engagement::{EngagementDetail, EngagementDetailKind, EngagementDetails};
pub use engine::SocialEngine;
pub use error::{HostError, SocialError};
pub use feed::FeedSource;
pub use graph::{
    DiscoveryCandidate, DiscoveryCandidates, GraphConnections, GraphDirection, GraphRelationship,
};
pub use host::{
    CipherRequest, HostIdentityState, HostModerationSnapshot, HostMuteList, HostSigner,
    SignEventRequest, SigningPurpose,
};
pub use identity::{
    HostIdentityRequest, IdentityBase, IdentityChange, IdentityHead, IdentityKind,
    IdentityMutationOutcome, ProfileField,
};
pub use lists::{
    ListAddress, ListChange, ListEntry, ListKind, ListPrivacy, SocialList, SocialListInventory,
    SocialListSummary,
};
pub use media::{
    MediaAttachment, PostAttachment, PublicMediaDownload, PublicMediaLimits, PublicMediaSource,
};
pub use moderation::{ModerationSettings, ReportReason, ReportRequest, SensitiveMediaPolicy};
pub use notifications::{
    HostNotification, NotificationCoverage, NotificationDelivery, NotificationKind,
    NotificationPage, SocialNotification,
};
pub use polls::{PollChoice, PollComposition, PollDraft, PollResult, PollView};
pub use presentation::{
    AuthorRelationship, ContentReference, ContentTarget, EngagementSummary, PostKind, PostPreview,
    PostView, PostVisibility, ProfileSummary, ReactionLabel, ReactionSummary,
};
pub use private_replies::{PrivateReply, PrivateReplyTarget};
pub use protocol::{EventReference, PublicEventClass, PublicEventInfo};
pub use publication::{
    OutgoingReply, Publication, PublicationState, RelayPublication, RelayPublicationState,
};
pub use relay::RequestPriority;
pub use relay::{RelayConnectionStatus, RelayHealth, relay_check_health};
pub use routing::RelayConfig;
pub use runtime::SocialCancellation;
pub use search::{
    LocalSearchCoverage, SearchHit, SearchObservation, SearchQuery, SearchRelayCoverage,
    SearchRequest, SearchResult, SearchScope,
};
pub use session::SocialSession;
pub use settings::{DiscoverEngagement, DiscoverEngagementStatus};
pub use sync::{Coverage, CoverageState, RelayReadCoverage, SyncQuery};
pub use thread::{ReplyOrder, ThreadContext, ThreadReply, ThreadView};
pub use window::{
    PendingContent, SocialWindow, WindowActivity, WindowContinuation, WindowDelta, WindowInfo,
    WindowNavigation, WindowRevision, WindowSnapshot, WindowSync, WindowUpdate,
};

uniffi::setup_scaffolding!();
