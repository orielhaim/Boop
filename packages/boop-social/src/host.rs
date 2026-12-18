use std::future::Future;
use std::pin::Pin;
use std::sync::Arc;

use nostr::event::{AsyncSignEvent, Signature};
use nostr::prelude::{Event, Kind, PublicKey, UnsignedEvent};

use crate::identity::{HostIdentityRequest, IdentityBase, IdentityChange, IdentityKind};
use crate::{HostError, SocialError, protocol};

#[derive(Clone, Copy, Debug, PartialEq, Eq, uniffi::Enum)]
pub enum SigningPurpose {
    PublicEvent,
    PublicIdentityState,
    PublicMediaUpload,
    PublicList,
    PublicReport,
    PublicLikeWithdrawal,
    PrivateSeal,
    PrivateInboxAuth,
}

#[derive(uniffi::Record)]
pub struct CipherRequest {
    pub account: String,
    pub generation: u64,
    pub peer: String,
    pub nip44: bool,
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
    pub created_at: Option<u64>,
    pub public_tags: Vec<Vec<String>>,
    pub private_tags: Vec<Vec<String>>,
}

#[derive(Clone, PartialEq, Eq, uniffi::Record)]
pub struct HostIdentityState {
    pub owned: bool,
    pub event_json: Option<String>,
    pub mute_list: Option<HostMuteList>,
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
/// Account-scoped host capabilities. All callbacks refer to the activation's identity and generation.
pub trait HostSigner: Send + Sync {
    async fn authorize(&self, account: String, generation: u64) -> Result<(), HostError>;
    async fn public_key(&self) -> Result<String, HostError>;
    async fn sign_event(&self, request: SignEventRequest) -> Result<String, HostError>;
    async fn identity_state(
        &self,
        account: String,
        generation: u64,
        kind: IdentityKind,
    ) -> Result<HostIdentityState, HostError>;
    async fn mutate_identity(&self, request: HostIdentityRequest) -> Result<(), HostError>;
    async fn transform_cipher(&self, request: CipherRequest) -> Result<String, HostError>;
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
        let nip44 = encrypt || !payload.contains("?iv=");
        self.cipher(self.account, nip44, encrypt, payload).await
    }

    pub(crate) async fn cipher(
        &self,
        peer: PublicKey,
        nip44: bool,
        encrypt: bool,
        payload: String,
    ) -> Result<String, SocialError> {
        self.authorize().await?;
        let output = self
            .host
            .transform_cipher(CipherRequest {
                account: self.account.to_hex(),
                generation: self.generation,
                peer: peer.to_hex(),
                nip44,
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

    pub(crate) async fn sign_inbox_auth(
        &self,
        url: nostr::prelude::RelayUrl,
        challenge: &str,
    ) -> Result<Event, SocialError> {
        use nostr::prelude::{ClientAuthentication, FinalizeUnsignedEvent, IntoEventBuilder};
        if challenge.is_empty() || challenge.len() > 1024 || challenge.chars().any(char::is_control)
        {
            return Err(SocialError::Unauthorized);
        }
        let mut event = ClientAuthentication::new(challenge, url)
            .into_event_builder()
            .finalize_unsigned(self.account);
        event.ensure_id();
        self.sign_for(event, SigningPurpose::PrivateInboxAuth).await
    }

    pub(crate) async fn sign_seal(&self, mut event: UnsignedEvent) -> Result<Event, SocialError> {
        if event.kind != Kind::Seal
            || event.pubkey != self.account
            || !event.tags.is_empty()
            || !crate::private_events::ciphertext(&event.content)
        {
            return Err(SocialError::Unauthorized);
        }
        event.ensure_id();
        self.sign_for(event, SigningPurpose::PrivateSeal).await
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

    pub(crate) async fn identity_state(
        &self,
        kind: IdentityKind,
    ) -> Result<HostIdentityState, SocialError> {
        self.authorize().await?;
        let state = self
            .host
            .identity_state(self.account.to_hex(), self.generation, kind)
            .await?;
        self.authorize().await?;
        Ok(state)
    }

    pub(crate) fn identity_request(
        &self,
        change: IdentityChange,
        base: IdentityBase,
        proposed: Option<UnsignedEvent>,
    ) -> HostIdentityRequest {
        HostIdentityRequest {
            version: 1,
            account: self.account.to_hex(),
            generation: self.generation,
            base,
            change,
            unsigned_json: proposed.map(|mut event| {
                event.ensure_id();
                event.as_json()
            }),
        }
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
                kind if crate::protocol::publishable_post(kind) => SigningPurpose::PublicEvent,
                kind if kind.as_u16() == 1984 => SigningPurpose::PublicReport,
                Kind::EventDeletion if permits_like_withdrawal(&unsigned) => {
                    SigningPurpose::PublicLikeWithdrawal
                }
                kind if crate::lists::is_list(kind) => {
                    if kind == Kind::MuteList
                        && self.identity_state(IdentityKind::Mutes).await?.owned
                    {
                        return Err(SocialError::Unauthorized);
                    }
                    SigningPurpose::PublicList
                }
                kind => {
                    let Some(kind) = IdentityKind::from_kind(kind) else {
                        return Err(SocialError::Unauthorized);
                    };
                    if self.identity_state(kind).await?.owned {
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

fn permits_like_withdrawal(event: &UnsignedEvent) -> bool {
    if !event.content.is_empty() || !(2..=66).contains(&event.tags.len()) {
        return false;
    }
    let tags = event.tags.as_slice();
    let Some((kind, targets)) = tags.split_last() else {
        return false;
    };
    kind.as_slice() == ["k", "7"]
        && targets.iter().all(|tag| {
            matches!(tag.as_slice(), [name, id] if name == "e" && id.len() == 64
                && id.bytes().all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte)))
        })
}
