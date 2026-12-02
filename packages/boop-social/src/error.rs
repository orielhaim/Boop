#[derive(Debug, thiserror::Error, uniffi::Error)]
pub enum HostError {
    #[error("Host authorization denied")]
    Unauthorized,
    #[error("Host identity does not match")]
    IdentityMismatch,
    #[error("Host signing operation was cancelled")]
    Cancelled,
    #[error("Host signing failed")]
    SigningFailed,
    #[error("Host identity state has changed")]
    IdentityConflict,
    #[error("Host authoritative identity state is unavailable")]
    IdentityUnavailable,
    #[error("Platform notification permission is unavailable")]
    NotificationPermissionUnavailable,
    #[error("Platform notification delivery temporarily failed")]
    NotificationDeliveryFailed,
}

impl From<uniffi::UnexpectedUniFFICallbackError> for HostError {
    fn from(_: uniffi::UnexpectedUniFFICallbackError) -> Self {
        Self::SigningFailed
    }
}

#[derive(Clone, Debug, thiserror::Error, uniffi::Error)]
pub enum SocialError {
    #[error("Invalid configuration")]
    InvalidConfiguration,
    #[error("Invalid account public key")]
    InvalidAccount,
    #[error("Engine is closed")]
    Closed,
    #[error("Session is retired")]
    Retired,
    #[error("Session is disabled, locked, or backgrounded")]
    Unauthorized,
    #[error("Resource already in use")]
    Busy,
    #[error("Operation was cancelled")]
    Cancelled,
    #[error("Operation timed out")]
    Deadline,
    #[error("Host identity does not match")]
    IdentityMismatch,
    #[error("Host signing failed")]
    HostSigning,
    #[error("Invalid or unsupported public event")]
    InvalidEvent,
    #[error("Invalid event signature")]
    InvalidSignature,
    #[error("An operation token already identifies a different publication")]
    PublicationConflict,
    #[error("Publication does not exist")]
    PublicationNotFound,
    #[error("Identity state has changed")]
    IdentityConflict,
    #[error("Authoritative identity state is unavailable")]
    IdentityUnavailable,
    #[error("The host identity mutation outcome is uncertain")]
    IdentityMutationUncertain,
    #[error("Relay address is not admitted")]
    UnsafeRelay,
    #[error("Relay operation failed")]
    Relay,
    #[error("Invalid public media description")]
    InvalidMedia,
    #[error("Media URL is not admitted")]
    UnsafeMedia,
    #[error("Public media transfer failed")]
    MediaTransfer,
    #[error("Public media exceeded its size limit")]
    MediaTooLarge,
    #[error("Public media did not match its content hash or size")]
    MediaIntegrity,
    #[error("The server rejected the public upload")]
    MediaUploadRejected,
    #[error("The server may have received the public upload")]
    MediaUploadUncertain,
    #[error("Storage path or I/O failure")]
    Filesystem,
    #[error("Public event cache failed")]
    PublicStorage,
    #[error("Event was not observed in committed storage")]
    CommitUnconfirmed,
    #[error("Encrypted private state could not be opened or updated")]
    PrivateStorage,
    #[error("Encrypted storage is full")]
    PrivateStorageFull,
    #[error("Local draft does not exist")]
    DraftNotFound,
    #[error("Local draft was changed by another operation")]
    DraftConflict,
    #[error("The referenced public content is unavailable")]
    ContentUnavailable,
    #[error("Current moderation state is unavailable")]
    ModerationUnavailable,
    #[error("Platform notification permission is unavailable")]
    NotificationPermissionUnavailable,
    #[error("Platform notification delivery temporarily failed")]
    NotificationDeliveryFailed,
    #[error("Storage key must contain 32 bytes")]
    InvalidStorageKey,
    #[error("Unsupported private state schema")]
    UnsupportedSchema,
    #[error("SDK runtime failure")]
    Runtime,
    #[error("No eligible relay destinations for publishing")]
    NoWriteRelays,
}

impl From<HostError> for SocialError {
    fn from(error: HostError) -> Self {
        match error {
            HostError::Unauthorized => Self::Unauthorized,
            HostError::IdentityMismatch => Self::IdentityMismatch,
            HostError::Cancelled => Self::Cancelled,
            HostError::SigningFailed => Self::HostSigning,
            HostError::IdentityConflict => Self::IdentityConflict,
            HostError::IdentityUnavailable => Self::IdentityUnavailable,
            HostError::NotificationPermissionUnavailable => Self::NotificationPermissionUnavailable,
            HostError::NotificationDeliveryFailed => Self::NotificationDeliveryFailed,
        }
    }
}
