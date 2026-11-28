mod config;
mod engine;
mod error;
mod host;
mod identity;
mod protocol;
mod publication;
mod relay;
mod routing;
mod runtime;
mod session;
mod storage;
mod sync;

pub use config::{SessionPolicy, SocialOptions};
pub use engine::SocialEngine;
pub use error::{HostError, SocialError};
pub use host::{HostSigner, SignEventRequest, SigningPurpose};
pub use identity::{HostIdentityRequest, IdentityBase, IdentityChange, IdentityKind, ProfileField};
pub use protocol::{EventReference, PublicEventClass, PublicEventInfo};
pub use publication::{Publication, PublicationState, RelayPublication, RelayPublicationState};
pub use relay::RequestPriority;
pub use routing::RelayConfig;
pub use runtime::SocialCancellation;
pub use session::SocialSession;
pub use sync::{Coverage, CoverageState, SyncQuery};

uniffi::setup_scaffolding!();
