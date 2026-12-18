use std::collections::BTreeMap;
use std::future::{Future, IntoFuture};
use std::net::{IpAddr, SocketAddr, ToSocketAddrs};
use std::num::NonZeroUsize;
use std::pin::Pin;
use std::sync::{Arc, LazyLock, Mutex};
use std::task::{Context, Poll};
use std::time::Duration;

use futures::{Sink, SinkExt, Stream, StreamExt};
use ipnet::IpNet;
use nostr::prelude::{ClientMessage, Event, EventId, Filter, RelayMessage};
use nostr::types::Url;
use nostr_sdk::client::Client;
use nostr_sdk::error::Error;

use async_wsocket::Message;
use nostr_sdk::transport::websocket::{WebSocketSink, WebSocketStream, WebSocketTransport};
use tokio::net::TcpStream;
use tokio::sync::{Mutex as AsyncMutex, OwnedSemaphorePermit, Semaphore, broadcast};
use tokio_tungstenite::tungstenite::Message as NativeMessage;
use tokio_tungstenite::tungstenite::protocol::WebSocketConfig;
use tokio_tungstenite::{
    MaybeTlsStream, WebSocketStream as TungsteniteStream, client_async_tls_with_config,
};
use tokio_util::sync::CancellationToken;

use crate::SocialError;
use crate::config::{MAX_CONTACT_LIST_BYTES, MAX_EVENT_BYTES, MAX_RELAY_MESSAGE_BYTES};
use crate::routing::RelayConfig;
use crate::runtime::Operation;

fn admitted_ip(ip: IpAddr) -> bool {
    static PUBLIC_V6: LazyLock<IpNet> = LazyLock::new(|| "2000::/3".parse().unwrap());
    static SPECIAL_USE: LazyLock<[IpNet; 18]> = LazyLock::new(|| {
        [
            "0.0.0.0/8",
            "10.0.0.0/8",
            "100.64.0.0/10",
            "127.0.0.0/8",
            "169.254.0.0/16",
            "172.16.0.0/12",
            "192.0.0.0/24",
            "192.0.2.0/24",
            "192.88.99.0/24",
            "192.168.0.0/16",
            "198.18.0.0/15",
            "198.51.100.0/24",
            "203.0.113.0/24",
            "224.0.0.0/3",
            "2001::/23",
            "2001:db8::/32",
            "2002::/16",
            "3fff::/20",
        ]
        .map(|prefix| prefix.parse().unwrap())
    });
    (ip.is_ipv4() || PUBLIC_V6.contains(&ip))
        && !SPECIAL_USE.iter().any(|prefix| prefix.contains(&ip))
}

fn is_loopback(url: &Url) -> bool {
    match url.host() {
        Some(url::Host::Ipv4(ip)) => ip.is_loopback(),
        Some(url::Host::Ipv6(ip)) => ip.is_loopback(),
        _ => false,
    }
}

fn validate_address(url: &Url, allow_loopback: bool) -> Result<(), SocialError> {
    if !url.username().is_empty()
        || url.password().is_some()
        || url.fragment().is_some()
        || url.host().is_none()
        || url.port() == Some(0)
    {
        return Err(SocialError::UnsafeRelay);
    }
    if url.scheme() == "ws" && allow_loopback && is_loopback(url) {
        return Ok(());
    }
    if url.scheme() != "wss" {
        return Err(SocialError::UnsafeRelay);
    }
    match url.host() {
        Some(url::Host::Ipv4(ip)) if !admitted_ip(ip.into()) => Err(SocialError::UnsafeRelay),
        Some(url::Host::Ipv6(ip)) if !admitted_ip(ip.into()) => Err(SocialError::UnsafeRelay),
        Some(url::Host::Domain(domain))
            if !domain.contains('.')
                || [
                    ".localhost",
                    ".local",
                    ".internal",
                    ".home.arpa",
                    ".onion",
                    ".test",
                    ".invalid",
                ]
                .iter()
                .any(|suffix| domain.trim_end_matches('.').ends_with(suffix)) =>
        {
            Err(SocialError::UnsafeRelay)
        }
        _ => Ok(()),
    }
}

#[derive(Debug)]
struct CheckedTransport {
    allow_loopback: bool,
    policy: CancellationToken,
    dns: Arc<Semaphore>,
    frame_bytes: Arc<Semaphore>,
    streams: Arc<Mutex<BTreeMap<String, Arc<RelayChannel>>>>,
}

impl WebSocketTransport for CheckedTransport {
    fn support_ping(&self) -> bool {
        true
    }

    fn connect<'a>(
        &'a self,
        url: &'a Url,
        _proxy: Option<SocketAddr>,
    ) -> Pin<Box<dyn Future<Output = Result<(WebSocketSink, WebSocketStream), Error>> + Send + 'a>>
    {
        Box::pin(async move {
            let endpoint = RelayEndpoint::parse(url.as_str(), self.allow_loopback)
                .map_err(Error::transport)?;
            let channel = self
                .streams
                .lock()
                .unwrap()
                .get(endpoint.0.as_str())
                .cloned()
                .ok_or_else(|| Error::transport(SocialError::UnsafeRelay))?;
            let operation = Operation::background(&self.policy, Some(CONNECT_TIMEOUT));
            let revoked = channel.revoked.clone();
            let socket = tokio::select! {
                biased;
                () = revoked.cancelled() => return Err(Error::transport(SocialError::Cancelled)),
                result = async {
                    let socket = connect_checked(&endpoint, self.dns.clone(), &operation)
                        .await
                        .map_err(Error::transport)?;
                    operation.check().map_err(Error::transport)?;
                    Ok::<_, Error>(socket)
                } => result?,
            };
            if let Some(challenge) = &channel.challenge {
                challenge.send_replace(None);
            }
            let incoming = Incoming(channel.clone(), self.frame_bytes.clone());
            let (sink, stream) = CheckedSocket {
                socket,
                policy: self.policy.clone(),
                channel,
                pending_event: None,
            }
            .split();
            Ok((
                Box::pin(sink) as WebSocketSink,
                Box::pin(
                    stream
                        .take_until(self.policy.clone().cancelled_owned())
                        .take_until(revoked.cancelled_owned())
                        .map(move |message| {
                            if let Ok(Message::Text(raw)) = &message {
                                incoming.observe(raw);
                            }
                            message
                        }),
                ) as WebSocketStream,
            ))
        })
    }
}

struct CheckedSocket {
    socket: TungsteniteStream<MaybeTlsStream<TcpStream>>,
    policy: CancellationToken,
    channel: Arc<RelayChannel>,
    pending_event: Option<Operation>,
}

impl CheckedSocket {
    fn check(&self) -> Result<(), Error> {
        if self.policy.is_cancelled() || self.channel.revoked.is_cancelled() {
            return Err(Error::transport(SocialError::Cancelled));
        }
        self.pending_event
            .as_ref()
            .map_or(Ok(()), Operation::check)
            .map_err(Error::transport)
    }
}

impl Stream for CheckedSocket {
    type Item = Result<Message, Error>;

    fn poll_next(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<Option<Self::Item>> {
        if let Err(error) = self.check() {
            return Poll::Ready(Some(Err(error)));
        }
        self.socket
            .poll_next_unpin(cx)
            .map(|frame| frame.map(native_message))
    }
}

impl Sink<Message> for CheckedSocket {
    type Error = Error;

    fn poll_ready(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<Result<(), Error>> {
        self.check()?;
        self.socket.poll_ready_unpin(cx).map_err(Error::transport)
    }

    fn start_send(mut self: Pin<&mut Self>, frame: Message) -> Result<(), Error> {
        self.check()?;
        if let Message::Text(text) = &frame {
            match ClientMessage::from_json(text) {
                Ok(ClientMessage::Auth(_)) if self.channel.challenge.is_none() => return Ok(()),
                Ok(ClientMessage::Event(event) | ClientMessage::Auth(event)) => {
                    if event.as_json().len() > crate::protocol::event_byte_limit(event.kind)
                        || text.len() > MAX_RELAY_MESSAGE_BYTES
                    {
                        return Err(Error::transport(SocialError::InvalidEvent));
                    }
                    let channel = self.channel.clone();
                    let mut sends = channel.sends.lock().unwrap();
                    let pending = sends
                        .get_mut(&event.id)
                        .ok_or_else(|| Error::transport(SocialError::PublicationConflict))?;
                    let operation = pending.operation.clone();
                    operation.check().map_err(Error::transport)?;
                    // Tungstenite can write to the socket inside start_send.
                    pending.dispatched = true;
                    self.socket
                        .start_send_unpin(frame.into())
                        .map_err(Error::transport)?;
                    self.pending_event = Some(operation);
                    return Ok(());
                }
                _ if text.len() > MAX_EVENT_BYTES * 2 => {
                    return Err(Error::transport(SocialError::InvalidEvent));
                }
                _ => {}
            }
        }
        self.socket
            .start_send_unpin(frame.into())
            .map_err(Error::transport)
    }

    fn poll_flush(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<Result<(), Error>> {
        self.check()?;
        match self.socket.poll_flush_unpin(cx) {
            Poll::Ready(Ok(())) => {
                self.pending_event = None;
                Poll::Ready(Ok(()))
            }
            Poll::Ready(Err(error)) => Poll::Ready(Err(Error::transport(error))),
            Poll::Pending => {
                self.check()?;
                Poll::Pending
            }
        }
    }

    fn poll_close(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<Result<(), Error>> {
        self.check()?;
        self.socket.poll_close_unpin(cx).map_err(Error::transport)
    }
}

fn native_message(
    frame: Result<NativeMessage, tokio_tungstenite::tungstenite::Error>,
) -> Result<Message, Error> {
    Ok(match frame.map_err(Error::transport)? {
        NativeMessage::Text(text) => {
            let raw = text.as_str();
            if raw.len() > MAX_EVENT_BYTES * 2
                && (raw.len() > MAX_RELAY_MESSAGE_BYTES
                    || !matches!(
                        RelayMessage::from_json(raw.as_bytes()),
                        Ok(RelayMessage::Event { event, .. })
                            if event.kind == nostr::prelude::Kind::ContactList
                                && event.as_json().len() <= MAX_CONTACT_LIST_BYTES
                    ))
            {
                return Err(Error::transport(SocialError::InvalidEvent));
            }
            Message::Text(raw.to_owned())
        }
        NativeMessage::Binary(bytes) => {
            if bytes.len() > MAX_EVENT_BYTES * 2 {
                return Err(Error::transport(SocialError::InvalidEvent));
            }
            Message::Binary(bytes.to_vec())
        }
        NativeMessage::Ping(bytes) => Message::Ping(bytes.to_vec()),
        NativeMessage::Pong(bytes) => Message::Pong(bytes.to_vec()),
        NativeMessage::Close(frame) => Message::Close(frame.map(Into::into)),
        // Tungstenite only returns decoded messages from its stream.
        NativeMessage::Frame(_) => {
            return Err(Error::transport(std::io::Error::new(
                std::io::ErrorKind::InvalidData,
                "unexpected WebSocket frame",
            )));
        }
    })
}

pub(crate) struct RelayEndpoint(Url);

impl RelayEndpoint {
    pub(crate) fn for_https(url: &Url) -> Result<Self, SocialError> {
        if url.scheme() != "https" {
            return Err(SocialError::UnsafeRelay);
        }
        let mut checked = url.clone();
        checked
            .set_scheme("wss")
            .map_err(|_| SocialError::UnsafeRelay)?;
        validate_address(&checked, false)?;
        Ok(Self(checked))
    }

    pub(crate) fn parse(input: &str, allow_loopback: bool) -> Result<Self, SocialError> {
        if input.len() > crate::storage::MAX_RELAY_PROVENANCE_BYTES {
            return Err(SocialError::UnsafeRelay);
        }
        let url = Url::parse(input).map_err(|_| SocialError::UnsafeRelay)?;
        validate_address(&url, allow_loopback)?;
        if url.as_str().len() > crate::storage::MAX_RELAY_PROVENANCE_BYTES {
            return Err(SocialError::UnsafeRelay);
        }
        Ok(Self(url))
    }

    pub(crate) async fn resolve(
        &self,
        dns: Arc<Semaphore>,
        operation: &Operation,
    ) -> Result<Vec<SocketAddr>, SocialError> {
        let url = &self.0;
        let host = url.host_str().ok_or(SocialError::UnsafeRelay)?;
        let host = host
            .trim_start_matches('[')
            .trim_end_matches(']')
            .to_owned();
        let port = url
            .port_or_known_default()
            .ok_or(SocialError::UnsafeRelay)?;
        let loopback = is_loopback(url);
        operation.check()?;
        if let Ok(ip) = host.parse::<IpAddr>() {
            return Ok(vec![SocketAddr::new(ip, port)]);
        }
        operation
            .wait(async {
                // Keep the permit until the system resolver finishes, including after cancellation.
                let permit = dns.acquire_owned().await.map_err(|_| SocialError::Closed)?;
                tokio::task::spawn_blocking(move || {
                    let _permit = permit;
                    let addresses = (host.as_str(), port)
                        .to_socket_addrs()
                        .map_err(|_| SocialError::Relay)?;
                    let addresses = addresses
                        .filter(|address| {
                            admitted_ip(address.ip()) || (loopback && address.ip().is_loopback())
                        })
                        .take(MAX_DNS_ADDRESSES)
                        .collect::<Vec<_>>();
                    if addresses.is_empty() {
                        Err(SocialError::UnsafeRelay)
                    } else {
                        Ok(addresses)
                    }
                })
                .await
                .map_err(|_| SocialError::Runtime)?
            })
            .await
    }
}

#[derive(Clone)]
pub(crate) enum Frame {
    Text(Arc<RelayText>),
    Overflow,
    Disconnected,
}

pub(crate) struct RelayText {
    pub(crate) text: Arc<str>,
    _permit: OwnedSemaphorePermit,
}

#[derive(Debug)]
struct RelayChannel {
    revoked: CancellationToken,
    frames: broadcast::Sender<Frame>,
    sends: Mutex<BTreeMap<EventId, PendingSend>>,
    // Only the isolated inbox pool accepts NIP-42 challenges.
    challenge: Option<tokio::sync::watch::Sender<Option<String>>>,
}

#[derive(Debug)]
struct PendingSend {
    operation: Operation,
    dispatched: bool,
}

struct Incoming(Arc<RelayChannel>, Arc<Semaphore>);

impl Incoming {
    fn observe(&self, raw: &str) {
        if let Some(current) = &self.0.challenge
            && raw.len() <= 4096
            && let Ok(RelayMessage::Auth { challenge }) = RelayMessage::from_json(raw.as_bytes())
        {
            current.send_replace(Some(challenge.into_owned()));
            return;
        }
        if self.0.frames.receiver_count() == 0 {
            return;
        }
        let acknowledgement = if let Ok(RelayMessage::Ok { event_id, .. }) =
            RelayMessage::from_json(raw.as_bytes())
        {
            let sends = self.0.sends.lock().unwrap();
            if !sends
                .get(&event_id)
                .is_some_and(|pending| pending.dispatched)
            {
                return;
            }
            Some(sends)
        } else {
            None
        };
        let Ok(permit) = self.1.clone().try_acquire_many_owned(raw.len() as u32) else {
            let _ = self.0.frames.send(Frame::Overflow);
            return;
        };
        let text = Arc::new(RelayText {
            text: Arc::from(raw),
            _permit: permit,
        });
        let _ = self.0.frames.send(Frame::Text(text));
        drop(acknowledgement);
    }
}

impl Drop for Incoming {
    fn drop(&mut self) {
        let _ = self.0.frames.send(Frame::Disconnected);
    }
}

pub(crate) fn canonical_url(input: &str, allow_loopback: bool) -> Result<String, SocialError> {
    Ok(RelayEndpoint::parse(input, allow_loopback)?.0.to_string())
}

const MAX_CONNECTIONS: usize = 12;
pub(crate) const WINDOW_LIVE_LIMIT: usize = 3;
const MAX_FRAME_QUEUE_BYTES: usize = 8 * 1024 * 1024;
const MAX_DNS_ADDRESSES: usize = 16;

const CONNECT_TIMEOUT: Duration = Duration::from_secs(5);
const CONNECT_CONCURRENCY: usize = 4;
const ADDRESS_STAGGER: Duration = Duration::from_millis(150);
const ADDRESS_ROTATION: Duration = Duration::from_millis(900);
static HEALTH_RUNTIME: LazyLock<Result<tokio::runtime::Runtime, SocialError>> =
    LazyLock::new(crate::runtime::runtime);
static HEALTH_DNS: LazyLock<Arc<Semaphore>> = LazyLock::new(|| Arc::new(Semaphore::new(1)));

async fn connect_checked(
    endpoint: &RelayEndpoint,
    dns: Arc<Semaphore>,
    operation: &Operation,
) -> Result<TungsteniteStream<MaybeTlsStream<TcpStream>>, SocialError> {
    let addresses = endpoint.resolve(dns, operation).await?;
    operation
        .wait(connect_addresses(addresses, |address| async move {
            let tcp = TcpStream::connect(address).await.ok()?;
            let config = WebSocketConfig::default()
                .max_message_size(Some(MAX_RELAY_MESSAGE_BYTES))
                .max_frame_size(Some(MAX_RELAY_MESSAGE_BYTES))
                .max_write_buffer_size(MAX_RELAY_MESSAGE_BYTES * 2);
            let (socket, _) =
                client_async_tls_with_config(endpoint.0.as_str(), tcp, Some(config), None)
                    .await
                    .ok()?;
            Some(socket)
        }))
        .await
}

async fn connect_addresses<T, F: Future<Output = Option<T>>>(
    mut addresses: Vec<SocketAddr>,
    connect: impl Fn(SocketAddr) -> F,
) -> Result<T, SocialError> {
    let Some(first) = addresses.first().copied() else {
        return Err(SocialError::Relay);
    };
    // Give the other IP family the first alternate slot.
    if let Some(index) = addresses
        .iter()
        .position(|address| address.is_ipv4() != first.is_ipv4())
    {
        let alternate = addresses.remove(index);
        addresses.insert(1, alternate);
    }
    let mut seen = std::collections::HashSet::new();
    addresses.retain(|address| seen.insert(*address));
    let started = tokio::time::Instant::now();
    let count = addresses.len();
    let attempts = futures::stream::iter(addresses.into_iter().enumerate())
        .map(|(index, address)| {
            let connect = &connect;
            async move {
                tokio::time::sleep_until(started + ADDRESS_STAGGER * index as u32).await;
                // The preferred address keeps its full handshake budget. Rotate
                // the other slots while there are untried addresses.
                let budget = if index == 0 || index + CONNECT_CONCURRENCY > count {
                    CONNECT_TIMEOUT
                } else {
                    ADDRESS_ROTATION
                };
                tokio::time::timeout(budget, connect(address))
                    .await
                    .ok()
                    .flatten()
            }
        })
        .buffer_unordered(CONNECT_CONCURRENCY);
    futures::pin_mut!(attempts);
    while let Some(attempt) = attempts.next().await {
        if let Some(socket) = attempt {
            return Ok(socket);
        }
    }
    Err(SocialError::Relay)
}

#[derive(Clone, Copy, Debug, uniffi::Enum)]
pub enum RequestPriority {
    Interactive,
    Normal,
    Discovery,
}

#[derive(uniffi::Record)]
pub struct RelayConnectionStatus {
    pub url: String,
    pub connected: bool,
}

#[derive(uniffi::Record)]
pub struct RelayHealth {
    pub connectivity: String,
    pub protocol: String,
    pub latency_ms: Option<u64>,
}

/// Check a relay without using account policy, relay grants, or a leased peer.
/// The probe sends only an unsigned REQ for a random nonexistent event ID.
#[uniffi::export]
pub async fn relay_check_health(
    url: String,
    cancellation: Arc<crate::SocialCancellation>,
) -> Result<RelayHealth, SocialError> {
    let runtime = HEALTH_RUNTIME.as_ref().map_err(Clone::clone)?;
    let handle = runtime.handle().clone();
    crate::runtime::spawn(&handle, probe_relay_health(url, cancellation, false)).await
}

async fn probe_relay_health(
    url: String,
    cancellation: Arc<crate::SocialCancellation>,
    allow_loopback: bool,
) -> Result<RelayHealth, SocialError> {
    let started = tokio::time::Instant::now();
    let endpoint = RelayEndpoint::parse(&url, allow_loopback)?;
    let operation = Operation::new(
        CancellationToken::new(),
        cancellation,
        CancellationToken::new(),
        Some(CONNECT_TIMEOUT + Duration::from_secs(2)),
    );
    let socket = match connect_checked(
        &endpoint,
        HEALTH_DNS.clone(),
        &operation.limited_to(CONNECT_TIMEOUT),
    )
    .await
    {
        Ok(socket) => socket,
        Err(SocialError::Deadline) => {
            return Ok(RelayHealth {
                connectivity: "timeout".into(),
                protocol: "unverified".into(),
                latency_ms: None,
            });
        }
        Err(SocialError::Relay) => {
            return Ok(RelayHealth {
                connectivity: "unreachable".into(),
                protocol: "unverified".into(),
                latency_ms: None,
            });
        }
        Err(error) => return Err(error),
    };
    let handshake_ms = started.elapsed().as_millis().min(u64::MAX as u128) as u64;

    let event_id = EventId::from_byte_array(
        nostr::prelude::Keys::generate()
            .secret_key()
            .to_secret_bytes(),
    );
    let subscription =
        nostr::prelude::SubscriptionId::new(format!("boop-health-{}", &event_id.to_hex()[..24]));
    let request = serde_json::json!([
        "REQ",
        subscription,
        { "ids": [event_id.to_hex()] }
    ])
    .to_string();
    let close = serde_json::json!(["CLOSE", subscription]).to_string();
    let (mut sink, mut stream) = socket.split();
    if let Err(error) = operation
        .limited_to(Duration::from_secs(2))
        .wait(async {
            sink.send(NativeMessage::Text(request.into()))
                .await
                .map_err(|_| SocialError::Relay)
        })
        .await
    {
        if matches!(error, SocialError::Cancelled) {
            return Err(error);
        }
        return Ok(RelayHealth {
            connectivity: "reachable".into(),
            protocol: "unverified".into(),
            latency_ms: Some(handshake_ms),
        });
    }

    let response = operation
        .limited_to(Duration::from_secs(2))
        .wait(async {
            Ok(tokio::time::timeout(Duration::from_secs(2), async {
                loop {
                    let frame = stream.next().await.ok_or(SocialError::Relay)?;
                    let frame = frame.map_err(|_| SocialError::Relay)?;
                    let NativeMessage::Text(raw) = frame else {
                        continue;
                    };
                    let Ok(message) = RelayMessage::from_json(raw.as_str().as_bytes()) else {
                        continue;
                    };
                    match message {
                        RelayMessage::EndOfStoredEvents(subscription_id)
                            if subscription_id.as_ref() == &subscription =>
                        {
                            return Ok("compatible");
                        }
                        RelayMessage::Closed {
                            subscription_id, ..
                        } if subscription_id.as_ref() == &subscription => {
                            return Ok("restricted");
                        }
                        _ => {}
                    }
                }
            })
            .await)
        })
        .await;
    let protocol = match response {
        Ok(Ok(Ok(protocol))) => protocol,
        Ok(Ok(Err(SocialError::Cancelled))) | Err(SocialError::Cancelled) => {
            return Err(SocialError::Cancelled);
        }
        _ => "unverified",
    };
    let _ = operation
        .limited_to(Duration::from_millis(200))
        .wait(async {
            sink.send(NativeMessage::Text(close.into()))
                .await
                .map_err(|_| SocialError::Relay)
        })
        .await;
    operation.check_cancelled()?;
    Ok(RelayHealth {
        connectivity: "reachable".into(),
        protocol: protocol.into(),
        latency_ms: Some(handshake_ms),
    })
}

#[derive(Clone)]
pub(crate) struct RelayAccess(Option<Arc<Mutex<RestrictedRelayAccess>>>);

#[derive(Default)]
struct RestrictedRelayAccess {
    ready: bool,
    grants: BTreeMap<String, RelayGrant>,
}

struct RelayGrant {
    config: RelayConfig,
    revoked: CancellationToken,
}

impl RelayAccess {
    pub(crate) fn new(restricted: bool) -> Self {
        Self(restricted.then(|| Arc::new(Mutex::new(RestrictedRelayAccess::default()))))
    }

    pub(crate) fn restricted(&self) -> bool {
        self.0.is_some()
    }

    pub(crate) fn ready(&self) -> bool {
        self.0
            .as_ref()
            .is_none_or(|access| access.lock().unwrap().ready)
    }

    pub(crate) fn replace(&self, configured: Vec<RelayConfig>) {
        let Some(grants) = &self.0 else {
            return;
        };
        let mut access = grants.lock().unwrap();
        let mut previous = std::mem::take(&mut access.grants);
        for config in configured {
            let grant = if previous
                .get(&config.url)
                .is_some_and(|grant| grant.config == config)
            {
                previous.remove(&config.url).unwrap()
            } else {
                RelayGrant {
                    config,
                    revoked: CancellationToken::new(),
                }
            };
            access.grants.insert(grant.config.url.clone(), grant);
        }
        for grant in previous.into_values() {
            grant.revoked.cancel();
        }
        access.ready = true;
    }

    fn token(
        &self,
        url: &str,
        permits: impl FnOnce(&RelayConfig) -> bool,
    ) -> Result<CancellationToken, SocialError> {
        let Some(grants) = &self.0 else {
            return Ok(CancellationToken::new());
        };
        grants
            .lock()
            .unwrap()
            .grants
            .get(url)
            .filter(|grant| permits(&grant.config))
            .map(|grant| grant.revoked.clone())
            .ok_or(SocialError::Unauthorized)
    }
}

pub(crate) struct Network {
    pub(crate) policy: CancellationToken,
    access: RelayAccess,
    pub(crate) live_subscriptions: crate::window_sync::LiveSubscriptions,
    pub(crate) private_inbox: Mutex<std::sync::Weak<tokio_util::sync::DropGuard>>,
    client: Client,
    streams: Arc<Mutex<BTreeMap<String, Arc<RelayChannel>>>>,
    leases: AsyncMutex<BTreeMap<String, (Arc<Peer>, tokio::time::Instant)>>,
    slots: Semaphore,
    background: Semaphore,
    discovery: Semaphore,
    interactive_live: Semaphore,
    window_live: Semaphore,
    notification_live: Semaphore,
    inbox_only: bool,
}

impl Network {
    pub(crate) fn with_access(
        policy: CancellationToken,
        dns: Arc<Semaphore>,
        allow_loopback: bool,
        access: RelayAccess,
    ) -> Self {
        let streams = Arc::new(Mutex::new(BTreeMap::new()));
        let frame_bytes = Arc::new(Semaphore::new(MAX_FRAME_QUEUE_BYTES));
        let client = Client::builder()
            .max_relays(NonZeroUsize::new(MAX_CONNECTIONS))
            .connect_timeout(Duration::from_secs(5))
            .verify_subscriptions(true)
            .websocket_transport(CheckedTransport {
                policy: policy.clone(),
                dns,
                allow_loopback,
                frame_bytes,
                streams: streams.clone(),
            })
            .build();
        Self {
            policy,
            access,
            live_subscriptions: Default::default(),
            private_inbox: Default::default(),
            client,
            streams,
            leases: AsyncMutex::default(),
            slots: Semaphore::new(6),
            background: Semaphore::new(4),
            discovery: Semaphore::new(2),
            interactive_live: Semaphore::new(1),
            window_live: Semaphore::new(WINDOW_LIVE_LIMIT),
            notification_live: Semaphore::new(2),
            inbox_only: false,
        }
    }

    // Never attach a reading identity to feed queries or anonymously
    // published envelopes. The two pools share only the host policy and DNS.
    pub(crate) fn for_inbox(session: &crate::SocialSession, stop: CancellationToken) -> Self {
        let mut network = Self::with_access(
            stop,
            session.dns.clone(),
            session.options.allow_loopback_relay,
            session.relay_access.clone(),
        );
        network.inbox_only = true;
        network
    }

    pub(crate) async fn slot(
        &self,
        priority: RequestPriority,
        operation: &Operation,
    ) -> Result<NetworkSlot<'_>, SocialError> {
        operation
            .wait(async {
                let discovery = if matches!(priority, RequestPriority::Discovery) {
                    Some(
                        self.discovery
                            .acquire()
                            .await
                            .map_err(|_| SocialError::Closed)?,
                    )
                } else {
                    None
                };
                let background = if matches!(priority, RequestPriority::Interactive) {
                    None
                } else {
                    Some(
                        self.background
                            .acquire()
                            .await
                            .map_err(|_| SocialError::Closed)?,
                    )
                };
                let slot = self
                    .slots
                    .acquire()
                    .await
                    .map_err(|_| SocialError::Closed)?;
                Ok(NetworkSlot {
                    _discovery: discovery,
                    _background: background,
                    _slot: slot,
                })
            })
            .await
    }

    pub(crate) async fn peer(
        &self,
        url: &str,
        operation: &Operation,
    ) -> Result<Arc<Peer>, SocialError> {
        self.peer_for(url, operation, |relay| relay.read).await
    }

    pub(crate) async fn reconnect_peer(
        &self,
        url: &str,
        operation: &Operation,
    ) -> Result<Arc<Peer>, SocialError> {
        self.peer_for(url, operation, |_| true).await
    }

    pub(crate) async fn discovery_peer(
        &self,
        url: &str,
        operation: &Operation,
    ) -> Result<Arc<Peer>, SocialError> {
        self.peer_for(url, operation, |relay| relay.discovery).await
    }

    pub(crate) async fn write_peer(
        &self,
        url: &str,
        operation: &Operation,
    ) -> Result<Arc<Peer>, SocialError> {
        self.peer_for(url, operation, |relay| relay.write).await
    }

    async fn peer_for(
        &self,
        url: &str,
        operation: &Operation,
        permits: impl FnOnce(&RelayConfig) -> bool,
    ) -> Result<Arc<Peer>, SocialError> {
        operation
            .wait(async {
                let mut leases = self.leases.lock().await;
                let revoked = self.access.token(url, permits)?;
                let now = tokio::time::Instant::now();
                if let Some((peer, used)) = leases.get_mut(url) {
                    if !peer.channel.revoked.is_cancelled() {
                        *used = now;
                        return Ok(peer.clone());
                    }
                    self.client
                        .remove_relay(url)
                        .await
                        .map_err(|_| SocialError::Relay)?;
                    self.streams.lock().unwrap().remove(url);
                    leases.remove(url);
                }
                if leases.len() == MAX_CONNECTIONS {
                    let idle = leases
                        .iter()
                        .filter(|(_, (peer, _))| {
                            peer.channel.revoked.is_cancelled() || Arc::strong_count(peer) == 1
                        })
                        .min_by_key(|(_, (_, used))| *used)
                        .map(|(url, _)| url.clone())
                        .ok_or(SocialError::Busy)?;
                    self.client
                        .remove_relay(&idle)
                        .await
                        .map_err(|_| SocialError::Relay)?;
                    self.streams.lock().unwrap().remove(&idle);
                    leases.remove(&idle);
                }
                self.client
                    .add_relay(url)
                    // The outbox retries a lost acknowledgement after five
                    // seconds. Let the socket recover before that dispatch.
                    // Keep the SDK's adaptive backoff and jitter on failures.
                    .retry_interval(Duration::from_secs(4))
                    .await
                    .map_err(|_| SocialError::Relay)?;
                let relay = self
                    .client
                    .relay(url)
                    .await
                    .map_err(|_| SocialError::Relay)?
                    .ok_or(SocialError::Relay)?;
                let channel = Arc::new(RelayChannel {
                    challenge: self.inbox_only.then(|| tokio::sync::watch::channel(None).0),
                    revoked,
                    frames: broadcast::channel(256).0,
                    sends: Mutex::default(),
                });
                self.streams
                    .lock()
                    .unwrap()
                    .insert(url.to_owned(), channel.clone());
                let peer = Arc::new(Peer {
                    relay,
                    channel,
                    sending: AsyncMutex::new(()),
                });
                leases.insert(url.to_owned(), (peer.clone(), now));
                Ok(peer)
            })
            .await
    }

    pub(crate) async fn connection_statuses(
        &self,
        urls: Vec<String>,
    ) -> Vec<RelayConnectionStatus> {
        let leases = self.leases.lock().await;
        urls.into_iter()
            .map(|url| {
                let connected = leases.get(&url).is_some_and(|(peer, _)| {
                    !peer.channel.revoked.is_cancelled() && peer.relay.status().is_connected()
                });
                RelayConnectionStatus { url, connected }
            })
            .collect()
    }

    pub(crate) async fn live_slot(
        &self,
        operation: &Operation,
    ) -> Result<tokio::sync::SemaphorePermit<'_>, SocialError> {
        operation
            .wait(async {
                self.interactive_live
                    .acquire()
                    .await
                    .map_err(|_| SocialError::Closed)
            })
            .await
    }

    pub(crate) async fn window_live_slot(
        &self,
        operation: &Operation,
    ) -> Result<tokio::sync::SemaphorePermit<'_>, SocialError> {
        operation
            .wait(async {
                self.window_live
                    .acquire()
                    .await
                    .map_err(|_| SocialError::Closed)
            })
            .await
    }

    pub(crate) async fn notification_live_slot(
        &self,
        operation: &Operation,
    ) -> Result<tokio::sync::SemaphorePermit<'_>, SocialError> {
        operation
            .wait(async {
                self.notification_live
                    .acquire()
                    .await
                    .map_err(|_| SocialError::Closed)
            })
            .await
    }

    pub(crate) async fn shutdown(&self) {
        self.client.shutdown().await;
    }
}

pub(crate) struct NetworkSlot<'a> {
    _discovery: Option<tokio::sync::SemaphorePermit<'a>>,
    _background: Option<tokio::sync::SemaphorePermit<'a>>,
    _slot: tokio::sync::SemaphorePermit<'a>,
}

pub(crate) struct Peer {
    pub(crate) relay: nostr_sdk::relay::Relay,
    channel: Arc<RelayChannel>,
    sending: AsyncMutex<()>,
}

impl Peer {
    pub(crate) fn frames(&self) -> broadcast::Receiver<Frame> {
        self.channel.frames.subscribe()
    }

    pub(crate) async fn connect(&self, operation: &Operation) -> Result<(), SocialError> {
        operation
            .wait(async {
                // The relay owns the connection task. Dropping a caller's wait must
                // not leave try_connect suspended with the relay marked Connecting.
                self.relay.connect();
                self.relay.wait_for_connection(CONNECT_TIMEOUT).await;
                if self.relay.status().is_connected() {
                    Ok(())
                } else {
                    Err(SocialError::Relay)
                }
            })
            .await
    }

    pub(crate) async fn authenticate_inbox(
        &self,
        session: &crate::SocialSession,
        op: &Operation,
    ) -> Result<(), SocialError> {
        let challenge = self
            .channel
            .challenge
            .as_ref()
            .ok_or(SocialError::Unauthorized)?;
        let mut challenges = challenge.subscribe();
        let nonce = op
            .wait(async {
                let available = challenges
                    .wait_for(Option::is_some)
                    .await
                    .map_err(|_| SocialError::Relay)?;
                available.clone().ok_or(SocialError::Relay)
            })
            .await?;
        let signer = session.account_signer()?;
        let event = {
            let _lease = op.wait(async { Ok(session.signing.lock().await) }).await?;
            if self.channel.revoked.is_cancelled() {
                return Err(SocialError::Cancelled);
            }
            op.wait(signer.sign_inbox_auth(self.relay.url().clone(), &nonce))
                .await?
        };
        let outcome = self
            .send(&event, op, async {
                if self.channel.revoked.is_cancelled()
                    || challenge.borrow().as_ref() != Some(&nonce)
                {
                    return Err(SocialError::Cancelled);
                }
                signer.authorize().await
            })
            .await;
        if matches!(outcome, SendOutcome::Accepted) {
            Ok(())
        } else {
            Err(SocialError::Relay)
        }
    }

    pub(crate) async fn send(
        &self,
        event: &Event,
        operation: &Operation,
        before_send: impl std::future::Future<Output = Result<(), SocialError>>,
    ) -> SendOutcome {
        let Ok(_sending) = operation
            .wait(async { Ok(self.sending.lock().await) })
            .await
        else {
            return SendOutcome::NotDispatched;
        };
        if operation.wait(before_send).await.is_err() {
            return SendOutcome::NotDispatched;
        }
        // Subscribe only after authorization, then register the pending event before
        // dispatch. This captures an immediate ACK without accepting an old one.
        let mut guard = Sending {
            channel: &self.channel,
            event: Some(event.id),
        };
        let mut incoming = {
            let mut sends = self.channel.sends.lock().unwrap();
            let incoming = self.frames();
            sends.insert(
                event.id,
                PendingSend {
                    operation: operation.clone(),
                    dispatched: false,
                },
            );
            incoming
        };
        let mut acknowledged = None;
        let _ = operation
            .wait(async {
                self.relay
                    .send_msg(if event.kind == nostr::prelude::Kind::Authentication {
                        ClientMessage::auth(event.clone())
                    } else {
                        ClientMessage::event(event.clone())
                    })
                    .await
                    .map_err(|_| SocialError::Relay)?;
                loop {
                    match incoming.recv().await.map_err(|_| SocialError::Relay)? {
                        Frame::Text(raw) => {
                            if let Ok(RelayMessage::Ok {
                                event_id,
                                status,
                                message,
                            }) = RelayMessage::from_json(raw.text.as_bytes())
                                && event_id == event.id
                            {
                                acknowledged = Some((status, message.into_owned()));
                                return Ok(());
                            }
                        }
                        Frame::Overflow => return Err(SocialError::Relay),
                        Frame::Disconnected => return Err(SocialError::Relay),
                    }
                }
            })
            .await;
        let dispatched = guard.remove().is_some_and(|pending| pending.dispatched);
        match acknowledged {
            Some((true, _)) => SendOutcome::Accepted,
            Some((false, message)) => SendOutcome::Rejected(message),
            None if dispatched => SendOutcome::Unacknowledged,
            None => SendOutcome::NotDispatched,
        }
    }

    pub(crate) async fn fetch_exact(
        &self,
        id: EventId,
        operation: &Operation,
    ) -> Result<Event, SocialError> {
        operation
            .wait(async {
                self.relay
                    .fetch_events(Filter::new().id(id).limit(1))
                    .max_events(1)
                    .timeout(Duration::from_secs(5))
                    .into_future()
                    .await
                    .map_err(|_| SocialError::Relay)?
                    .into_iter()
                    .find(|event| event.id == id)
                    .ok_or(SocialError::Relay)
            })
            .await
    }
}

struct Sending<'a> {
    channel: &'a RelayChannel,
    event: Option<EventId>,
}

pub(crate) enum SendOutcome {
    Accepted,
    Rejected(String),
    Unacknowledged,
    NotDispatched,
}

impl Sending<'_> {
    fn remove(&mut self) -> Option<PendingSend> {
        let event = self.event.take()?;
        self.channel.sends.lock().unwrap().remove(&event)
    }
}

impl Drop for Sending<'_> {
    fn drop(&mut self) {
        self.remove();
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[rstest::rstest]
    #[case::eose("EOSE", "compatible")]
    #[case::closed("CLOSED", "restricted")]
    #[case::auth_then_eose("AUTH_EOSE", "compatible")]
    #[tokio::test]
    async fn health_probe_sends_only_req_and_close_and_classifies_response(
        #[case] response: &str,
        #[case] expected: &str,
    ) {
        tokio::time::timeout(Duration::from_secs(3), async {
            let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
            let address = listener.local_addr().unwrap();
            let response = response.to_owned();
            let server = tokio::spawn(async move {
                let (tcp, _) = listener.accept().await.unwrap();
                let mut socket = tokio_tungstenite::accept_async(tcp).await.unwrap();
                let request = match socket.next().await.unwrap().unwrap() {
                    NativeMessage::Text(text) => {
                        serde_json::from_str::<serde_json::Value>(&text).unwrap()
                    }
                    other => panic!("expected REQ text, got {other:?}"),
                };
                assert_eq!(request[0], "REQ");
                let subscription = request[1].as_str().unwrap().to_owned();
                assert!(subscription.len() <= 64);
                let ids = request[2]["ids"].as_array().unwrap();
                assert_eq!(ids.len(), 1);
                assert_eq!(ids[0].as_str().unwrap().len(), 64);
                if response == "AUTH_EOSE" {
                    socket
                        .send(NativeMessage::Text(
                            serde_json::json!(["AUTH", "challenge"]).to_string().into(),
                        ))
                        .await
                        .unwrap();
                }
                let response = if response == "EOSE" || response == "AUTH_EOSE" {
                    serde_json::json!(["EOSE", subscription])
                } else {
                    serde_json::json!(["CLOSED", subscription, "authentication required"])
                };
                socket
                    .send(NativeMessage::Text(response.to_string().into()))
                    .await
                    .unwrap();
                let close = match socket.next().await.unwrap().unwrap() {
                    NativeMessage::Text(text) => {
                        serde_json::from_str::<serde_json::Value>(&text).unwrap()
                    }
                    other => panic!("expected CLOSE text, got {other:?}"),
                };
                assert_eq!(close, serde_json::json!(["CLOSE", subscription]));
                socket.close(None).await.unwrap();
            });
            let result = probe_relay_health(
                format!("ws://{address}"),
                crate::SocialCancellation::new(),
                true,
            )
            .await
            .unwrap();
            assert_eq!(result.connectivity, "reachable");
            assert_eq!(result.protocol, expected);
            assert!(result.latency_ms.is_some());
            server.await.unwrap();
        })
        .await
        .unwrap();
    }

    #[rstest::rstest]
    #[case(1, 1, 2_200)]
    #[case(16, 1, 2_200)]
    #[case(16, 16, 25)]
    #[tokio::test(start_paused = true)]
    async fn address_race_keeps_the_preferred_handshake_and_reaches_later_addresses(
        #[case] count: u16,
        #[case] viable: u16,
        #[case] handshake_ms: u64,
    ) {
        let addresses = (1..=count)
            .map(|port| SocketAddr::from(([127, 0, 0, 1], port)))
            .collect();
        let connected = tokio::time::timeout(
            CONNECT_TIMEOUT,
            connect_addresses(addresses, |address| async move {
                if address.port() == viable {
                    tokio::time::sleep(Duration::from_millis(handshake_ms)).await;
                    Some(address.port())
                } else {
                    std::future::pending().await
                }
            }),
        )
        .await
        .unwrap()
        .unwrap();
        assert_eq!(connected, viable);
    }

    #[test]
    fn incoming_observer_preserves_acknowledgement_reason() {
        let frames = broadcast::channel(4).0;
        let mut received = frames.subscribe();
        let incoming = Incoming(
            Arc::new(RelayChannel {
                challenge: None,
                revoked: CancellationToken::new(),
                frames,
                sends: Mutex::default(),
            }),
            Arc::new(Semaphore::new(MAX_FRAME_QUEUE_BYTES)),
        );
        incoming.observe(r#"["NOTICE","hello"]"#);
        assert!(matches!(received.try_recv(), Ok(Frame::Text(raw)) if raw.text.contains("NOTICE")));

        let event_id = EventId::from_hex(&"00".repeat(32)).unwrap();
        incoming.0.sends.lock().unwrap().insert(
            event_id,
            PendingSend {
                operation: Operation::new(
                    CancellationToken::new(),
                    crate::SocialCancellation::new(),
                    CancellationToken::new(),
                    None,
                ),
                dispatched: true,
            },
        );
        let acknowledgement = format!(r#"["OK","{event_id}",false,"blocked: reason"]"#);
        incoming.observe(&acknowledgement);
        match received.try_recv().unwrap() {
            Frame::Text(raw) => match RelayMessage::from_json(raw.text.as_bytes()).unwrap() {
                RelayMessage::Ok {
                    event_id: actual_id,
                    status,
                    message,
                } => {
                    assert_eq!(actual_id, event_id);
                    assert!(!status);
                    assert_eq!(message, "blocked: reason");
                }
                _ => panic!("expected acknowledgement"),
            },
            Frame::Overflow => panic!("unexpected overflow"),
            Frame::Disconnected => panic!("unexpected disconnect"),
        }
    }

    #[test]
    fn acknowledgement_is_ignored_until_dispatch() {
        let frames = broadcast::channel(4).0;
        let mut received = frames.subscribe();
        let channel = Arc::new(RelayChannel {
            challenge: None,
            revoked: CancellationToken::new(),
            frames,
            sends: Mutex::default(),
        });
        let id = EventId::from_hex(&"11".repeat(32)).unwrap();
        channel.sends.lock().unwrap().insert(
            id,
            PendingSend {
                operation: Operation::new(
                    CancellationToken::new(),
                    crate::SocialCancellation::new(),
                    CancellationToken::new(),
                    None,
                ),
                dispatched: false,
            },
        );
        let incoming = Incoming(
            channel.clone(),
            Arc::new(Semaphore::new(MAX_FRAME_QUEUE_BYTES)),
        );
        let acknowledgement = format!(r#"["OK","{id}",true,""]"#);
        incoming.observe(&acknowledgement);
        assert!(matches!(
            received.try_recv(),
            Err(broadcast::error::TryRecvError::Empty)
        ));

        channel
            .sends
            .lock()
            .unwrap()
            .get_mut(&id)
            .unwrap()
            .dispatched = true;
        incoming.observe(&acknowledgement);
        assert!(matches!(received.try_recv(), Ok(Frame::Text(_))));
    }

    #[rstest::rstest]
    #[case::cancelled_while_buffered(true)]
    #[case::forwarded_to_tungstenite(false)]
    #[tokio::test]
    async fn queued_event_is_unexposed_until_the_checked_socket_writes(#[case] cancelled: bool) {
        use nostr::prelude::{EventBuilder, FinalizeEvent, Keys, Kind};
        use tokio::net::TcpListener;
        use tokio_tungstenite::accept_async;

        tokio::time::timeout(Duration::from_secs(3), async {
            let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
            let address = listener.local_addr().unwrap();
            let server = tokio::spawn(async move {
                let mut socket = accept_async(listener.accept().await.unwrap().0)
                    .await
                    .unwrap();
                match socket.next().await {
                    Some(Ok(NativeMessage::Text(text))) => {
                        match ClientMessage::from_json(text.as_str()).unwrap() {
                            ClientMessage::Event(event) => Some(event.id),
                            _ => panic!("unexpected client message"),
                        }
                    }
                    _ => None,
                }
            });
            let tcp = TcpStream::connect(address).await.unwrap();
            let (socket, _) =
                client_async_tls_with_config(format!("ws://{address}"), tcp, None, None)
                    .await
                    .unwrap();
            let policy = CancellationToken::new();
            let event = EventBuilder::new(Kind::TextNote, "buffered check")
                .finalize(&Keys::generate())
                .unwrap();
            let cancellation = crate::SocialCancellation::new();
            let channel = Arc::new(RelayChannel {
                challenge: None,
                revoked: CancellationToken::new(),
                frames: broadcast::channel(4).0,
                sends: Mutex::new(BTreeMap::from([(
                    event.id,
                    PendingSend {
                        operation: Operation::new(
                            policy.clone(),
                            cancellation.clone(),
                            CancellationToken::new(),
                            None,
                        ),
                        dispatched: false,
                    },
                )])),
            });
            let (mut sink, stream) = CheckedSocket {
                socket,
                policy,
                channel: channel.clone(),
                pending_event: None,
            }
            .split();
            sink.feed(Message::Text(ClientMessage::event(event.clone()).as_json()))
                .await
                .unwrap();
            assert!(!channel.sends.lock().unwrap()[&event.id].dispatched);
            if cancelled {
                cancellation.cancel();
            }
            assert_eq!(sink.flush().await.is_ok(), !cancelled);
            assert_eq!(
                channel.sends.lock().unwrap()[&event.id].dispatched,
                !cancelled
            );
            drop((sink, stream));
            assert_eq!(server.await.unwrap(), (!cancelled).then_some(event.id));
        })
        .await
        .unwrap();
    }
}
