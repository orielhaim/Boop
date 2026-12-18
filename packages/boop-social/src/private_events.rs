//! NIP-59 transport. Only a verified, unsigned rumor leaves this module.
//! Account operations stay on the protected native signer; the Nostr library
//! generates independent one-use keys for the outer envelopes.
use crate::relay::{Network, Peer};
use nostr::prelude::Filter;
use std::collections::BTreeMap;
use std::future::Future;
use std::pin::Pin;
use std::sync::Arc;
use std::time::Duration;
use tokio_util::sync::CancellationToken;

use base64::{Engine, engine::general_purpose::STANDARD};
use nostr::event::AsyncSignEvent;
use nostr::nips::nip44::AsyncNip44;
use nostr::nips::nip59::GiftWrapBuilder;
use nostr::prelude::{
    AsyncGetPublicKey, Event, EventId, FinalizeEventAsync, Kind, PublicKey, Tags, Timestamp,
    UnsignedEvent,
};
use rusqlite::{Connection, OptionalExtension};
use zeroize::Zeroizing;

use crate::host::AccountSigner;
use crate::runtime::Operation;
use crate::storage::private_error;
use crate::{SocialError, SocialSession};

const MAX_CIPHERTEXT: usize = 32 * 1024;

pub(crate) fn ciphertext(payload: &str) -> bool {
    (132..=MAX_CIPHERTEXT).contains(&payload.len())
        && STANDARD
            .decode(&payload.as_bytes()[..4])
            .is_ok_and(|bytes| bytes.first() == Some(&2))
}

#[derive(Debug)]
struct SealSigner(Arc<AccountSigner>);

type SignerFuture<'a, T> = Pin<Box<dyn Future<Output = Result<T, SocialError>> + Send + 'a>>;

impl AsyncGetPublicKey for SealSigner {
    type Error = SocialError;
    fn get_public_key_async(&self) -> SignerFuture<'_, PublicKey> {
        Box::pin(async { Ok(self.0.account) })
    }
}

impl AsyncSignEvent for SealSigner {
    type Error = SocialError;
    fn sign_event_async(&self, event: UnsignedEvent) -> SignerFuture<'_, Event> {
        Box::pin(self.0.sign_seal(event))
    }
}

impl AsyncNip44 for SealSigner {
    type Error = SocialError;
    fn nip44_encrypt_async<'a>(
        &'a self,
        peer: &'a PublicKey,
        payload: &'a str,
    ) -> SignerFuture<'a, String> {
        Box::pin(self.0.cipher(*peer, true, true, payload.to_owned()))
    }
    fn nip44_decrypt_async<'a>(
        &'a self,
        peer: &'a PublicKey,
        payload: &'a str,
    ) -> SignerFuture<'a, String> {
        Box::pin(self.0.cipher(*peer, true, false, payload.to_owned()))
    }
}

pub(crate) struct Copies {
    pub(crate) recipient: Event,
    pub(crate) sender: Event,
}

pub(crate) async fn wrap(
    session: &SocialSession,
    op: &Operation,
    rumor: &UnsignedEvent,
    recipient: PublicKey,
) -> Result<Copies, SocialError> {
    let signer = SealSigner(session.account_signer()?);
    if rumor.pubkey != signer.0.account || recipient == rumor.pubkey || rumor.id.is_none() {
        return Err(SocialError::InvalidEvent);
    }
    rumor.verify_id().map_err(|_| SocialError::InvalidEvent)?;
    let _lease = op.wait(async { Ok(session.signing.lock().await) }).await?;
    let seal = |receiver| {
        let builder = GiftWrapBuilder::new(receiver, rumor.clone());
        let signer = &signer;
        async move {
            let event = op
                .wait(async {
                    builder
                        .finalize_async(signer)
                        .await
                        .map_err(|_| SocialError::HostSigning)
                })
                .await?;
            verify_wrap(&event, receiver)?;
            Ok::<_, SocialError>(event)
        }
    };
    Ok(Copies {
        recipient: seal(recipient).await?,
        sender: seal(rumor.pubkey).await?,
    })
}

pub(crate) fn verify_wrap(event: &Event, owner: PublicKey) -> Result<(), SocialError> {
    if event.kind != Kind::GiftWrap
        || event.pubkey == owner
        || event.is_expired()
        || event.created_at.as_secs() > Timestamp::now().as_secs() + 600
        || !ciphertext(&event.content)
        || event.as_json().len() > crate::config::MAX_EVENT_BYTES
        || !matches!(event.tags.as_slice(), [tag] if matches!(tag.as_slice(), [p, key, ..] if p=="p" && *key==owner.to_hex()))
    {
        return Err(SocialError::InvalidEvent);
    }
    event.verify().map_err(|_| SocialError::InvalidSignature)
}

// UnsignedEvent accepts unknown JSON fields. Explicitly reject signed inner
// events, missing IDs and duplicate fields instead of silently discarding them.
#[derive(serde::Deserialize)]
#[serde(deny_unknown_fields)]
struct Rumor {
    id: EventId,
    pubkey: PublicKey,
    created_at: Timestamp,
    kind: Kind,
    tags: Tags,
    content: String,
}

fn read_rumor(raw: &str, author: PublicKey) -> Result<UnsignedEvent, SocialError> {
    let value: Rumor = serde_json::from_str(raw).map_err(|_| SocialError::InvalidEvent)?;
    let rumor = UnsignedEvent {
        id: Some(value.id),
        pubkey: value.pubkey,
        created_at: value.created_at,
        kind: value.kind,
        tags: value.tags,
        content: value.content,
    };
    if rumor.pubkey != author || rumor.created_at.as_secs() > Timestamp::now().as_secs() + 600 {
        return Err(SocialError::InvalidEvent);
    }
    rumor.verify_id().map_err(|_| SocialError::InvalidEvent)?;
    Ok(rumor)
}

async fn decrypt(
    signer: &AccountSigner,
    op: &Operation,
    from: PublicKey,
    payload: &str,
) -> Result<Zeroizing<String>, SocialError> {
    if !ciphertext(payload) {
        return Err(SocialError::InvalidEvent);
    }
    op.wait(signer.cipher(from, true, false, payload.to_owned()))
        .await
        .map(Zeroizing::new)
        .map_err(|error| match error {
            SocialError::HostSigning => SocialError::InvalidEvent,
            other => other,
        })
}

async fn unwrap(
    session: &SocialSession,
    op: &Operation,
    signer: &AccountSigner,
    event: &Event,
) -> Result<UnsignedEvent, SocialError> {
    let raw = decrypt(signer, op, event.pubkey, &event.content).await?;
    let seal = Event::from_json(raw.as_str()).map_err(|_| SocialError::InvalidEvent)?;
    if seal.kind != Kind::Seal
        || !seal.tags.is_empty()
        || seal.created_at.as_secs() > Timestamp::now().as_secs() + 600
    {
        return Err(SocialError::InvalidEvent);
    }
    seal.verify().map_err(|_| SocialError::InvalidSignature)?;
    // The outer key is random, so only the authenticated seal can be moderated.
    session.ensure_blocks(op).await?;
    session
        .with_store(op, |store| {
            crate::private_replies::allow(&store.moderation, seal.pubkey)
        })
        .await?;
    let raw = decrypt(signer, op, seal.pubkey, &seal.content).await?;
    read_rumor(&raw, seal.pubkey)
}

pub(crate) fn migrate(db: &Connection) -> Result<(), SocialError> {
    db.execute_batch(
        "CREATE TABLE private_envelopes (
            sequence INTEGER PRIMARY KEY, id TEXT NOT NULL UNIQUE
         );
         CREATE TABLE private_inbox (
            relay TEXT PRIMARY KEY, through INTEGER NOT NULL
         ) WITHOUT ROWID;",
    )
    .map_err(private_error)
}

pub(crate) async fn receive(
    session: &SocialSession,
    op: &Operation,
    event: &Event,
) -> Result<(), SocialError> {
    let signer = session.account_signer()?;
    let id = event.id.to_hex();
    let gate = session.history_gate(format!("gift:{id}"));
    let _guard = op.wait(async { Ok(gate.lock().await) }).await?;
    if session
        .with_store(op, |store| {
            store
                .private
                .query_row(
                    "SELECT EXISTS(SELECT 1 FROM private_envelopes WHERE id=?1)",
                    [&id],
                    |row| row.get::<_, bool>(0),
                )
                .map_err(private_error)
        })
        .await?
    {
        return Ok(());
    }
    // Only previously authenticated envelopes enter the replay cache. A hit
    // never causes a decrypt, projection or an admission of the supplied bytes.
    verify_wrap(event, signer.account)?;
    let rumor = match unwrap(session, op, &signer, event).await {
        Ok(value) => Some(value),
        Err(
            SocialError::InvalidEvent
            | SocialError::InvalidSignature
            | SocialError::ContentUnavailable,
        ) => None,
        Err(error) => return Err(error),
    };
    op.wait(signer.authorize()).await?;
    session
        .with_store(op, |store| {
            let tx = store.private.transaction().map_err(private_error)?;
            let changed = if let Some(rumor) = rumor {
                match crate::private_replies::receive(&tx, &store.moderation, signer.account, rumor)
                {
                    Ok(value) => value,
                    Err(
                        SocialError::InvalidEvent
                        | SocialError::InvalidAccount
                        | SocialError::ContentUnavailable,
                    ) => false,
                    Err(error) => return Err(error),
                }
            } else {
                false
            };
            tx.execute(
                "INSERT OR IGNORE INTO private_envelopes(id) VALUES(?1)",
                [id],
            )
            .map_err(private_error)?;
            let sequence = tx.last_insert_rowid();
            if sequence % 256 == 0 {
                tx.execute(
                    "DELETE FROM private_envelopes WHERE sequence<=?1",
                    [sequence - 16384],
                )
                .map_err(private_error)?;
            }
            tx.commit().map_err(private_error)?;
            if changed {
                store.notify_thread_replies();
            }
            Ok(())
        })
        .await
}

// Live traffic and replay share the account's checked relay connections.
// Rotate unusually large relay sets without occupying the whole pool.
const MAX_LIVE: usize = 4;
const PAGE: usize = 96;
const TIMESTAMP_BLINDING: jiff::SignedDuration = jiff::SignedDuration::from_hours(48);

// Only a visible thread can request identity-addressed traffic. All threads
// share one inbox; suspending the last one closes the subscriptions.
pub(crate) fn subscribe(
    session: &Arc<SocialSession>,
    network: &Arc<Network>,
) -> Arc<tokio_util::sync::DropGuard> {
    let mut current = network.private_inbox.lock().unwrap();
    if let Some(lease) = current.upgrade() {
        return lease;
    }
    let stop = network.policy.child_token();
    session
        .tasks
        .spawn_on(observe(session.clone(), stop.clone()), &session.runtime);
    let lease = Arc::new(stop.drop_guard());
    *current = Arc::downgrade(&lease);
    lease
}

async fn observe(session: Arc<SocialSession>, stop: CancellationToken) {
    let network = Arc::new(Network::for_inbox(&session, stop.clone()));
    let Ok(signer) = session.account_signer() else {
        return;
    };
    let mut changes = session.network_changes();
    let mut listeners = BTreeMap::new();
    let mut offset = 0;
    let op = Operation::background(&stop, None);
    let filter = Filter::new()
        .kind(Kind::GiftWrap)
        .pubkey(signer.account)
        .limit(PAGE);
    while !stop.is_cancelled() {
        changes.borrow_and_update();
        let relays = session
            .with_store(&op, |store| crate::routing::relays(&store.private))
            .await;
        let retry = relays.is_err();
        let mut routes = relays
            .unwrap_or_default()
            .into_iter()
            .filter(|r| r.read)
            .map(|r| r.url)
            .collect::<Vec<_>>();
        let count = routes.len();
        if count > MAX_LIVE {
            routes.rotate_left(offset % count);
            routes.truncate(MAX_LIVE);
        }
        listeners.retain(|url, _| routes.contains(url));
        for url in routes {
            listeners.entry(url.clone()).or_insert_with(|| {
                let token = stop.child_token();
                session.tasks.spawn_on(
                    crate::window_sync::follow(
                        session.clone(),
                        network.clone(),
                        token.clone(),
                        url,
                        vec![filter.clone()],
                        crate::window_sync::LivePurpose::Private,
                    ),
                    &session.runtime,
                );
                token.drop_guard()
            });
        }
        tokio::select! {
            ()=stop.cancelled()=>break,
            result=changes.changed()=>if result.is_err(){break},
            ()=tokio::time::sleep(Duration::from_secs(if retry{3}else{90})),if retry || count>MAX_LIVE=>{offset=offset.wrapping_add(MAX_LIVE)}
        }
    }
    drop(listeners);
    network.shutdown().await;
}

pub(crate) struct Inbox {
    session: Arc<SocialSession>,
    peer: Arc<Peer>,
    url: String,
    started: jiff::Timestamp,
    oldest: u64,
    stop: CancellationToken,
}
impl Drop for Inbox {
    fn drop(&mut self) {
        self.stop.cancel()
    }
}

impl Inbox {
    pub(crate) fn new(
        session: Arc<SocialSession>,
        peer: Arc<Peer>,
        url: String,
        stop: &CancellationToken,
    ) -> Self {
        let started = crate::time::now();
        Self {
            session,
            peer,
            url,
            started,
            oldest: crate::time::to_nostr(started).as_secs() + 600,
            stop: stop.child_token(),
        }
    }
    pub(crate) async fn accept(
        &mut self,
        event: &Event,
        op: &Operation,
    ) -> Result<(), SocialError> {
        consume(&self.session, op, event).await?;
        self.oldest = self.oldest.min(event.created_at.as_secs());
        Ok(())
    }
    pub(crate) async fn finish(
        &mut self,
        complete: bool,
        op: &Operation,
    ) -> Result<(), SocialError> {
        if complete {
            return checkpoint(&self.session, op, &self.url, self.started).await;
        }
        let session = self.session.clone();
        let peer = self.peer.clone();
        let url = self.url.clone();
        let stop = self.stop.clone();
        let (through, until) = (self.started, self.oldest);
        self.session.tasks.spawn_on(async move{
            let op=Operation::background(&stop,None);
            let mut delay=2;
            while !stop.is_cancelled(){
                match catch_up(&session,&peer,&url,through,until,&op).await {
                    Ok(()) | Err(SocialError::Retired|SocialError::Cancelled)=>break,
                    Err(_)=>{}
                }
                tokio::select!{()=stop.cancelled()=>break,()=tokio::time::sleep(Duration::from_secs(delay))=>{}}
                delay=(delay*2).min(90);
            }
        },&self.session.runtime);
        Ok(())
    }
}

async fn consume(
    session: &SocialSession,
    op: &Operation,
    event: &Event,
) -> Result<(), SocialError> {
    match receive(session, &op.limited_to(session.options.deadline()), event).await {
        Err(
            SocialError::InvalidEvent | SocialError::InvalidSignature | SocialError::InvalidAccount,
        ) => Ok(()),
        result => result,
    }
}

async fn checkpoint(
    session: &SocialSession,
    op: &Operation,
    url: &str,
    through: jiff::Timestamp,
) -> Result<(), SocialError> {
    session.with_store(op,|store|{
        store.private.execute(
            "INSERT INTO private_inbox(relay,through) VALUES(?1,?2) ON CONFLICT(relay) DO UPDATE SET through=max(through,excluded.through)",
            (url,through.as_second())
        ).map_err(private_error)?;
        Ok(())
    }).await
}

async fn catch_up(
    session: &SocialSession,
    peer: &Peer,
    url: &str,
    through: jiff::Timestamp,
    mut until: u64,
    op: &Operation,
) -> Result<(), SocialError> {
    let account = session.account_signer()?.account;
    let previous = session
        .with_store(op, |store| {
            store
                .private
                .query_row(
                    "SELECT through FROM private_inbox WHERE relay=?1",
                    [url],
                    |r| r.get::<_, jiff::Timestamp>(0),
                )
                .optional()
                .map_err(private_error)
        })
        .await?
        .unwrap_or(jiff::Timestamp::UNIX_EPOCH);
    let since = crate::time::to_nostr(crate::time::shift(
        previous.min(through),
        -TIMESTAMP_BLINDING - jiff::SignedDuration::from_mins(10),
    ))
    .as_secs();
    let mut limit = PAGE;
    while until >= since {
        let filter = Filter::new()
            .kind(Kind::GiftWrap)
            .pubkey(account)
            .since(Timestamp::from_secs(since))
            .until(Timestamp::from_secs(until))
            .limit(limit);
        let response = crate::sync::request_page(
            peer,
            &[filter],
            limit,
            &op.limited_to(session.options.deadline()),
            Default::default(),
            |event| event.kind == Kind::GiftWrap,
        )
        .await;
        let mut oldest = until;
        for event in &response.events {
            consume(session, op, event).await?;
            oldest = oldest.min(event.created_at.as_secs());
        }
        match response.state {
            crate::CoverageState::Complete => break,
            crate::CoverageState::LimitTruncated if oldest < until => {
                until = oldest;
                limit = PAGE;
            }
            // Inclusive boundaries keep different events at the same second.
            crate::CoverageState::LimitTruncated if limit < 1024 => {
                limit = (limit * 2).min(1024);
            }
            _ => return Err(SocialError::Relay),
        }
    }
    checkpoint(session, op, url, through).await
}
