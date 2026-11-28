use std::future::Future;
use std::pin::Pin;
use std::sync::Arc;

use nostr::event::{AsyncSignEvent, Signature};
use nostr::prelude::{Event, Kind, PublicKey, UnsignedEvent};

use crate::identity::{HostIdentityRequest, IdentityBase, IdentityChange, IdentityKind};
use crate::{HostError, SocialError, protocol};

#[derive(Clone, Copy, Debug, PartialEq, Eq, uniffi::Enum)]
pub enum SigningPurpose {
    PublicTextNote,
    PublicEvent,
    PublicIdentityState,
    PublicMediaUpload,
    PublicList,
    PublicReport,
}

#[derive(uniffi::Record)]
pub struct PrivateListCipher {
    pub account: String,
    pub generation: u64,
    pub encrypt: bool,
    pub payload: String,
}

#[derive(Clone, PartialEq, Eq, uniffi::Record)]
pub struct HostModerationSnapshot {
    pub revision: u64,
    pub blocked: Vec<String>,
    pub mute_list: Option<HostMuteList>,
}

#[derive(Clone, PartialEq, Eq, uniffi::Record)]
pub struct HostMuteList {
    pub event_id: Option<String>,
    pub public_tags: Vec<Vec<String>>,
    pub private_tags: Vec<Vec<String>>,
}

#[derive(Clone, uniffi::Record)]
pub struct SignEventRequest {
    pub version: u16,
    pub account: String,
    pub generation: u64,
    pub purpose: SigningPurpose,
    pub unsigned_json: String,
}

#[uniffi::export(with_foreign)]
#[async_trait::async_trait]
pub trait HostSigner: Send + Sync {
    async fn authorize(&self, account: String, generation: u64) -> Result<(), HostError>;
    async fn public_key(&self) -> Result<String, HostError>;
    async fn sign_event(&self, request: SignEventRequest) -> Result<String, HostError>;
    async fn identity_owned(
        &self,
        account: String,
        generation: u64,
        kind: IdentityKind,
    ) -> Result<bool, HostError>;
    async fn mutate_identity(&self, request: HostIdentityRequest) -> Result<(), HostError>;
    async fn transform_private_list(&self, request: PrivateListCipher)
    -> Result<String, HostError>;
    async fn block_list(
        &self,
        account: String,
        generation: u64,
    ) -> Result<HostModerationSnapshot, HostError>;
    async fn observe_block_list(
        &self,
        account: String,
        generation: u64,
        revision: u64,
    ) -> Result<HostModerationSnapshot, HostError>;
    async fn deliver_notification(&self, request: crate::HostNotification)
    -> Result<(), HostError>;
}

pub(crate) struct AccountSigner {
    pub(crate) account: PublicKey,
    pub(crate) generation: u64,
    pub(crate) host: Arc<dyn HostSigner>,
}

impl std::fmt::Debug for AccountSigner {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter
            .debug_struct("AccountSigner")
            .finish_non_exhaustive()
    }
}

pub(crate) fn parse_account(account: &str) -> Result<PublicKey, SocialError> {
    let key = PublicKey::from_hex(account).map_err(|_| SocialError::InvalidAccount)?;
    if key.to_hex() != account || key.xonly().is_err() {
        return Err(SocialError::InvalidAccount);
    }
    Ok(key)
}

impl AccountSigner {
    pub(crate) async fn transform_list(
        &self,
        encrypt: bool,
        payload: String,
    ) -> Result<String, SocialError> {
        self.authorize().await?;
        let output = self
            .host
            .transform_private_list(PrivateListCipher {
                account: self.account.to_hex(),
                generation: self.generation,
                encrypt,
                payload,
            })
            .await?;
        self.authorize().await?;
        Ok(output)
    }

    pub(crate) async fn sign_media_upload(
        &self,
        mut event: UnsignedEvent,
    ) -> Result<Event, SocialError> {
        if event.kind != Kind::BlossomAuth
            || event.pubkey != self.account
            || event.content.trim().is_empty()
            || event.content.len() > 256
            || event.tags.len() != 4
        {
            return Err(SocialError::Unauthorized);
        }
        event.ensure_id();
        self.sign_for(event, SigningPurpose::PublicMediaUpload)
            .await
    }

    async fn sign_for(
        &self,
        unsigned: UnsignedEvent,
        purpose: SigningPurpose,
    ) -> Result<Event, SocialError> {
        self.authorize().await?;
        let signature = self
            .host
            .sign_event(SignEventRequest {
                version: 1,
                account: self.account.to_hex(),
                generation: self.generation,
                purpose,
                unsigned_json: unsigned.as_json(),
            })
            .await?;
        let signature =
            Signature::from_hex(&signature).map_err(|_| SocialError::InvalidSignature)?;
        let event = unsigned
            .add_signature(signature)
            .map_err(|_| SocialError::InvalidSignature)?;
        self.authorize().await?;
        Ok(event)
    }

    pub(crate) async fn authorize(&self) -> Result<(), SocialError> {
        let actual = self.host.public_key().await?;
        if parse_account(&actual).ok() != Some(self.account) {
            return Err(SocialError::IdentityMismatch);
        }
        self.host
            .authorize(self.account.to_hex(), self.generation)
            .await?;
        Ok(())
    }

    pub(crate) async fn identity_owned(&self, kind: IdentityKind) -> Result<bool, SocialError> {
        self.authorize().await?;
        let owned = self
            .host
            .identity_owned(self.account.to_hex(), self.generation, kind)
            .await?;
        self.authorize().await?;
        Ok(owned)
    }

    pub(crate) async fn mutate_identity(
        &self,
        change: IdentityChange,
        base: IdentityBase,
        proposed: Option<UnsignedEvent>,
    ) -> Result<(), SocialError> {
        if !self.identity_owned(change.kind()).await? {
            return Err(SocialError::Unauthorized);
        }
        self.host
            .mutate_identity(HostIdentityRequest {
                version: 1,
                account: self.account.to_hex(),
                generation: self.generation,
                base,
                change,
                unsigned_json: proposed.map(|mut event| {
                    event.ensure_id();
                    event.as_json()
                }),
            })
            .await
            .map_err(|error| match error {
                HostError::Unauthorized => SocialError::Unauthorized,
                HostError::IdentityMismatch => SocialError::IdentityMismatch,
                HostError::IdentityConflict => SocialError::IdentityConflict,
                HostError::IdentityUnavailable => SocialError::IdentityUnavailable,
                _ => SocialError::HostIdentityMutation,
            })?;
        self.authorize()
            .await
            .map_err(|_| SocialError::HostIdentityMutation)?;
        Ok(())
    }
}

impl AsyncSignEvent for AccountSigner {
    type Error = SocialError;

    fn sign_event_async(
        &self,
        mut unsigned: UnsignedEvent,
    ) -> Pin<Box<dyn Future<Output = Result<Event, SocialError>> + Send + '_>> {
        Box::pin(async move {
            if unsigned.pubkey != self.account {
                return Err(SocialError::IdentityMismatch);
            }
            if (crate::protocol::publishable_post(unsigned.kind) || unsigned.kind.as_u16() == 1984)
                && unsigned.tags.iter().any(|tag| tag.kind() == "expiration")
            {
                return Err(SocialError::Unauthorized);
            }
            let purpose = match unsigned.kind {
                Kind::TextNote if unsigned.tags.is_empty() => SigningPurpose::PublicTextNote,
                kind if crate::protocol::publishable_post(kind) => SigningPurpose::PublicEvent,
                kind if kind.as_u16() == 1984 => SigningPurpose::PublicReport,
                kind if crate::lists::is_list(kind) => {
                    if kind == Kind::MuteList && self.identity_owned(IdentityKind::Mutes).await? {
                        return Err(SocialError::Unauthorized);
                    }
                    SigningPurpose::PublicList
                }
                kind => {
                    let Some(kind) = IdentityKind::from_kind(kind) else {
                        return Err(SocialError::Unauthorized);
                    };
                    if self.identity_owned(kind).await? {
                        return Err(SocialError::Unauthorized);
                    }
                    SigningPurpose::PublicIdentityState
                }
            };
            unsigned.ensure_id();
            protocol::validate_unsigned(&unsigned)?;
            self.sign_for(unsigned, purpose).await
        })
    }
}
