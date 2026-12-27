use std::collections::{HashMap, HashSet};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, Weak};
use std::time::Duration;

use bitcoin_hashes::sha256;
use nostr::nips::nip94::Nip94Tag;
use nostr::prelude::{
    AsyncGetPublicKey, AsyncSignEvent, Coordinate, Event, EventId, Kind, Metadata, PublicKey, Tag,
    UnsignedEvent,
};
use nostr_blossom::prelude::{
    BlossomClient, BlossomUri, DownloadOptions, Error as BlossomError,
    ErrorKind as BlossomErrorKind, extract_sha256, server_urls,
};
use reqwest::dns::{Addrs, Name, Resolve, Resolving};
use serde::{Deserialize, Serialize};
use tempfile::{NamedTempFile, TempDir, tempdir_in};
use tokio::sync::{Mutex as AsyncMutex, Semaphore, SemaphorePermit};
use tokio_util::sync::CancellationToken;
use url::Url;

use crate::content::{contains_secret_identifier, content_link_ranges, sanitize_text};
use crate::host::AccountSigner;
use crate::relay::RelayEndpoint;
use crate::runtime::Operation;
use crate::{SocialCancellation, SocialError, SocialSession};

const MAX_ATTACHMENTS: usize = 8;
const MAX_ORIGINS: usize = 6;
const MIB: u64 = 1024 * 1024;
const MAX_MEDIA_BYTES: u64 = 512 * MIB;
pub(crate) const DEFAULT_MEDIA_BYTES: u64 = 256 * MIB;
const MAX_STAGE_CHUNK: usize = MIB as usize;
const DOWNLOADS_DIRECTORY: &str = "public-media-staging";

static MEDIA_TRANSFERS: Semaphore = Semaphore::const_new(2);
static MEDIA_FILES: Semaphore = Semaphore::const_new(8);
// Viewing an album can use every display lease. A user-selected upload
// must still be able to stage bytes and join the transfer queue.
static UPLOAD_STAGES: Semaphore = Semaphore::const_new(2);

async fn media_permit<'a>(
    slots: &'a Semaphore,
    operation: &Operation,
) -> Result<SemaphorePermit<'a>, SocialError> {
    operation
        .wait(async { slots.acquire().await.map_err(|_| SocialError::Cancelled) })
        .await
}

#[derive(Clone, Debug, PartialEq, Eq, uniffi::Record, serde::Serialize, serde::Deserialize)]
pub struct MediaAttachment {
    pub url: String,
    pub mime_type: Option<String>,
    pub sha256: Option<String>,
    pub size: Option<u64>,
    pub width: Option<u64>,
    pub height: Option<u64>,
    pub alt: Option<String>,
    #[serde(default)]
    pub spoiler: bool,
    pub blurhash: Option<String>,
    pub preview_url: Option<String>,
    pub preview_sha256: Option<String>,
    pub fallbacks: Vec<String>,
    pub blossom_author: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, uniffi::Record)]
pub struct PostAttachment {
    pub url: String,
    pub mime_type: String,
    pub sha256: String,
    pub size: u64,
    pub width: Option<u64>,
    pub height: Option<u64>,
    pub alt: Option<String>,
    #[serde(default)]
    pub spoiler: bool,
}

#[derive(Clone, Copy, uniffi::Record)]
pub struct PublicMediaLimits {
    pub max_bytes: u64,
    pub timeout_secs: u32,
    pub idle_timeout_secs: u32,
}

impl PublicMediaLimits {
    fn checked(limits: Option<Self>) -> Result<Self, SocialError> {
        let limits = limits.unwrap_or(Self {
            max_bytes: DEFAULT_MEDIA_BYTES,
            timeout_secs: 300,
            idle_timeout_secs: 45,
        });
        if !(1..=MAX_MEDIA_BYTES).contains(&limits.max_bytes)
            || !(1..=1800).contains(&limits.timeout_secs)
            || !(1..=1800).contains(&limits.idle_timeout_secs)
        {
            return Err(SocialError::InvalidConfiguration);
        }
        Ok(limits)
    }

    fn timeout(self) -> Duration {
        Duration::from_secs(self.timeout_secs.into())
    }
}

struct UploadFile {
    file: NamedTempFile,
    size: u64,
    _permit: SemaphorePermit<'static>,
}

#[derive(uniffi::Object)]
pub struct PublicMediaSource {
    file: AsyncMutex<Option<UploadFile>>,
    stop: CancellationToken,
    session: Weak<SocialSession>,
}

#[uniffi::export]
impl PublicMediaSource {
    pub fn release(&self) {
        self.stop.cancel();
    }

    pub fn staged_bytes(&self) -> Result<u64, SocialError> {
        if self.stop.is_cancelled() {
            return Err(SocialError::Cancelled);
        }
        let file = self.file.try_lock().map_err(|_| SocialError::Busy)?;
        if self.stop.is_cancelled() {
            return Err(SocialError::Cancelled);
        }
        Ok(file.as_ref().ok_or(SocialError::Cancelled)?.size)
    }
}

impl Drop for PublicMediaSource {
    fn drop(&mut self) {
        self.stop.cancel();
    }
}

struct DownloadFile {
    path: PathBuf,
    _owner: DownloadOwner,
    _permit: SemaphorePermit<'static>,
}

enum DownloadOwner {
    Staged { _directory: TempDir },
    Cached { _token: Arc<()> },
}

#[derive(uniffi::Object)]
pub struct PublicMediaDownload {
    file: Mutex<Option<DownloadFile>>,
    stop: CancellationToken,
    size: u64,
    mime_type: String,
    sha256: String,
    hash_verified: bool,
}

#[uniffi::export]
impl PublicMediaDownload {
    pub fn local_path(&self) -> Result<String, SocialError> {
        if self.stop.is_cancelled() {
            return Err(SocialError::Cancelled);
        }
        self.file
            .lock()
            .unwrap()
            .as_ref()
            .and_then(|file| file.path.to_str())
            .map(str::to_owned)
            .ok_or(SocialError::Cancelled)
    }

    pub fn size(&self) -> u64 {
        self.size
    }

    pub fn mime_type(&self) -> String {
        self.mime_type.clone()
    }

    pub fn sha256(&self) -> String {
        self.sha256.clone()
    }

    pub fn hash_verified(&self) -> bool {
        self.hash_verified
    }

    pub fn release(&self) {
        self.stop.cancel();
        drop(self.file.lock().unwrap().take());
    }
}

impl Drop for PublicMediaDownload {
    fn drop(&mut self) {
        self.stop.cancel();
    }
}

pub(crate) fn reset_downloads(directory: &Path) -> Result<(), SocialError> {
    let path = directory.join(DOWNLOADS_DIRECTORY);
    crate::storage::remove_directory(&path)?;
    std::fs::create_dir(path).map_err(|_| SocialError::Filesystem)
}

pub(crate) fn safe_public_url(input: &str) -> Option<Url> {
    if input.len() > 2048 || contains_secret_identifier(input) {
        return None;
    }
    let url = Url::parse(input).ok()?;
    if url.as_str().len() > 2048 {
        return None;
    }
    RelayEndpoint::for_https(&url).ok()?;
    Some(url)
}

fn download_candidates(
    primary: Url,
    hash: Option<sha256::Hash>,
    fallbacks: &[String],
    servers: Vec<Url>,
) -> Vec<Url> {
    let Some(hash) = hash else {
        return vec![primary];
    };
    let mirrors = BlossomUri::new(hash, "bin").candidate_urls(
        servers
            .into_iter()
            .filter(|url| safe_public_url(url.as_str()).is_some()),
        [],
    );
    let mut seen = HashSet::new();
    std::iter::once(primary)
        .chain(fallbacks.iter().filter_map(|url| safe_public_url(url)))
        .chain(mirrors)
        .filter(|url| seen.insert(url.clone()))
        .take(MAX_ORIGINS)
        .collect()
}

fn inline_urls(text: &str) -> Vec<(Url, &str)> {
    content_link_ranges(text)
        .filter_map(|(link, end)| Some((safe_public_url(link)?, &text[end..])))
        .collect()
}

fn trimmed_attachment(tagged: &Url) -> Option<(Url, &str)> {
    let (_, end) = content_link_ranges(tagged.as_str()).next()?;
    let (prefix, suffix) = tagged.as_str().split_at(end);
    if suffix.is_empty() || !suffix.bytes().all(|byte| byte.is_ascii_punctuation()) {
        return None;
    }
    Some((safe_public_url(prefix)?, suffix))
}

fn inline_attachment_urls<'a>(
    links: &[(Url, &str)],
    candidates: &'a [Url],
) -> (HashSet<&'a Url>, Vec<bool>) {
    let exact: HashSet<_> = candidates.iter().collect();
    let mut trimmed: HashMap<_, Vec<_>> = HashMap::new();
    for url in &exact {
        if let Some((prefix, suffix)) = trimmed_attachment(url) {
            trimmed.entry(prefix).or_default().push((suffix, *url));
        }
    }
    let mut matched = HashSet::new();
    let described = links
        .iter()
        .map(|(prefix, following)| {
            // Restore only punctuation actually present in the text. The longest matching
            // URL claims the occurrence, including when its integrity metadata is invalid.
            trimmed
                .get(prefix)
                .into_iter()
                .flatten()
                .filter(|(suffix, _)| {
                    following.strip_prefix(suffix).is_some_and(|rest| {
                        rest.is_empty()
                            || rest.starts_with(|ch: char| {
                                ch.is_whitespace() || ")]}>\"'.,;!?".contains(ch)
                            })
                    })
                })
                .max_by_key(|(suffix, _)| suffix.len())
                .map(|&(_, url)| url)
                .or_else(|| exact.get(prefix).copied())
                .is_some_and(|url| {
                    matched.insert(url);
                    true
                })
        })
        .collect();
    (matched, described)
}

fn mime(value: &str) -> Option<String> {
    let (major, minor) = value.split_once('/')?;
    let token = |text: &str| {
        !text.is_empty()
            && text.len() <= 64
            && text
                .bytes()
                .all(|byte| byte.is_ascii_alphanumeric() || b"!#$&^_.+-".contains(&byte))
    };
    (token(major) && token(minor)).then(|| value.to_ascii_lowercase())
}

fn inline_mime(url: &Url) -> Option<&'static str> {
    let file = url.path_segments()?.next_back()?;
    let (_, extension) = file.rsplit_once('.')?;
    Some(match extension.to_ascii_lowercase().as_str() {
        "jpg" | "jpeg" => "image/jpeg",
        "png" => "image/png",
        "webp" => "image/webp",
        "gif" => "image/gif",
        "avif" => "image/avif",
        "heif" => "image/heif",
        "heic" => "image/heic",
        "bmp" => "image/bmp",
        "mp4" | "m4v" => "video/mp4",
        "webm" => "video/webm",
        "mov" => "video/quicktime",
        "mp3" => "audio/mpeg",
        "m4a" => "audio/mp4",
        "flac" => "audio/flac",
        "ogg" | "oga" | "opus" => "audio/ogg",
        "aac" => "audio/aac",
        "wav" => "audio/wav",
        _ => return None,
    })
}

// Many object stores serve a verified file as generic binary. Only use
// an image/video/audio hint for an absent or generic transport type.
fn display_type(content_type: Option<&str>, hint: Option<&str>) -> String {
    let response = content_type.and_then(|value| mime(value.split(';').next()?.trim()));
    if let Some(actual) = response.as_deref()
        && !matches!(actual, "application/octet-stream" | "binary/octet-stream")
    {
        return actual.to_owned();
    }
    hint.and_then(mime)
        .filter(|value| {
            matches!(
                value.split_once('/'),
                Some(("image" | "video" | "audio", _))
            )
        })
        .unwrap_or_else(|| "application/octet-stream".to_owned())
}

// A CDN can use the original object's digest as its filename and serve a
// resized or transcoded image. NIP-92's x describes the delivered bytes;
// ox (and an ordinary media filename) cannot substitute for it. Keep
// content-addressed discovery for otherwise opaque Blossom blob URLs.
fn blob_address(url: &Url) -> Option<sha256::Hash> {
    if inline_mime(url).is_some() {
        return None;
    }
    extract_sha256(url)
}

fn attachment(url: &Url, author: PublicKey) -> MediaAttachment {
    MediaAttachment {
        url: url.to_string(),
        mime_type: None,
        sha256: blob_address(url).map(|hash| hash.to_string()),
        size: None,
        width: None,
        height: None,
        alt: None,
        spoiler: false,
        blurhash: None,
        preview_url: None,
        preview_sha256: None,
        fallbacks: Vec::new(),
        blossom_author: Some(author.to_hex()),
    }
}

fn imeta(fields: &[String], url: &Url, author: PublicKey) -> Option<MediaAttachment> {
    let values: Vec<_> = fields
        .iter()
        .filter_map(|field| field.split_once(' '))
        .filter(|(name, value)| *name != "url" && !value.is_empty())
        .filter_map(|(name, value)| {
            if matches!(name, "thumb" | "image")
                && let Some((preview, hash)) = value.split_once(' ')
            {
                return Nip94Tag::parse([name, preview, hash]).ok();
            }
            Nip94Tag::parse([name, value]).ok()
        })
        .collect();
    if fields
        .iter()
        .any(|field| field.starts_with("x ") && field[2..].parse::<sha256::Hash>().is_err())
    {
        return None;
    }
    let mut result = attachment(url, author);
    let declared_hash = values.iter().find_map(|value| {
        if let Nip94Tag::Sha256(hash) = value {
            Some(*hash)
        } else {
            None
        }
    });
    if let Some(hash) = declared_hash {
        if blob_address(url).is_some_and(|expected| expected.to_byte_array() != hash.to_bytes())
            || values
                .iter()
                .any(|value| matches!(value, Nip94Tag::Sha256(other) if *other != hash))
        {
            return None;
        }
        result.sha256 = Some(hash.to_string());
    }
    for value in values {
        match value {
            Nip94Tag::MimeType(value) if result.mime_type.is_none() => {
                result.mime_type = mime(&value)
            }
            Nip94Tag::Size(value) if result.size.is_none() => result.size = Some(value as u64),
            Nip94Tag::Dim(value)
                if result.width.is_none() && value.width > 0 && value.height > 0 =>
            {
                result.width = Some(value.width);
                result.height = Some(value.height);
            }
            Nip94Tag::Alt(value) if result.alt.is_none() => {
                result.alt = Some(sanitize_text(&value).into_owned())
            }
            Nip94Tag::Blurhash(value) if result.blurhash.is_none() && value.len() <= 128 => {
                result.blurhash = Some(sanitize_text(&value).into_owned());
            }
            Nip94Tag::Thumb { url, hash } | Nip94Tag::Image { url, hash }
                if result.preview_url.is_none() =>
            {
                if let Some(url) = safe_public_url(url.as_str()) {
                    let embedded = blob_address(&url);
                    let hash = hash.map(|value| sha256::Hash::from_byte_array(value.to_bytes()));
                    if embedded
                        .zip(hash)
                        .is_none_or(|(path, metadata)| path == metadata)
                    {
                        result.preview_sha256 = hash.or(embedded).map(|value| value.to_string());
                        result.preview_url = Some(url.to_string());
                    }
                }
            }
            Nip94Tag::Fallback(url)
                if result.sha256.is_some() && result.fallbacks.len() < MAX_ORIGINS - 1 =>
            {
                if let Some(url) = safe_public_url(url.as_str()).map(|url| url.to_string())
                    && !result.fallbacks.contains(&url)
                    && url != result.url
                {
                    result.fallbacks.push(url);
                }
            }
            _ => {}
        }
    }
    if matches!(
        result.mime_type.as_deref(),
        None | Some("application/octet-stream" | "binary/octet-stream")
    ) {
        result.mime_type = inline_mime(url).map(str::to_owned);
    }
    result.spoiler = fields.iter().any(|field| field == "spoiler 1")
        && result
            .mime_type
            .as_deref()
            .is_none_or(|value| value.starts_with("image/"));
    Some(result)
}

pub(crate) fn attachments(event: &Event) -> Vec<MediaAttachment> {
    if matches!(event.kind, Kind::Repost | Kind::GenericRepost) {
        return Vec::new();
    }
    let links = inline_urls(&event.content);
    let dedicated = matches!(event.kind.as_u16(), 20..=22 | 34235 | 34236);
    let candidates: Vec<_> = imeta_fields(event)
        .flat_map(tagged_urls)
        .filter_map(safe_public_url)
        .collect();
    let (matched, described) = inline_attachment_urls(&links, &candidates);
    let mut attachments = attachment_tags(event, |url| matched.contains(url) || dedicated);
    let mut seen: HashSet<_> = candidates
        .iter()
        .filter(|url| dedicated || matched.contains(url))
        .cloned()
        .collect();
    for ((url, _), described) in links.into_iter().zip(described) {
        if attachments.len() >= MAX_ATTACHMENTS {
            break;
        }
        if !described && seen.insert(url.clone()) {
            let mut media = attachment(&url, event.pubkey);
            media.mime_type = inline_mime(&url).map(str::to_owned);
            if media.sha256.is_some() || media.mime_type.is_some() {
                attachments.push(media);
            }
        }
    }
    attachments
}

pub(crate) fn profile_attachments(event: &Event, metadata: &Metadata) -> Vec<MediaAttachment> {
    let links: HashSet<_> = [metadata.picture.as_deref(), metadata.banner.as_deref()]
        .into_iter()
        .flatten()
        .filter_map(safe_public_url)
        .collect();
    attachment_tags(event, |url| links.contains(url))
}

fn attachment_tags(event: &Event, mut matches: impl FnMut(&Url) -> bool) -> Vec<MediaAttachment> {
    let mut positions = HashMap::<Url, usize>::new();
    let mut entries: Vec<Option<MediaAttachment>> = Vec::new();
    for fields in imeta_fields(event) {
        let tagged = tagged_urls(fields);
        let valid = fields.len() >= 2 && tagged.clone().count() == 1;
        for url in tagged
            .filter_map(safe_public_url)
            .filter(|url| matches(url))
        {
            let media = valid.then(|| imeta(fields, &url, event.pubkey)).flatten();
            let index = *positions.entry(url).or_insert(entries.len());
            if index == entries.len() {
                entries.push(media);
            } else {
                let current = &mut entries[index];
                *current = match (current.take(), media) {
                    (Some(a), Some(b))
                        if a.sha256.is_none() || b.sha256.is_none() || a.sha256 == b.sha256 =>
                    {
                        // Coalescing duplicate tags must never lift a spoiler.
                        let spoiler = a.spoiler || b.spoiler;
                        let mut combined = if a.sha256.is_some() { a } else { b };
                        combined.spoiler = spoiler;
                        Some(combined)
                    }
                    _ => None,
                };
            }
        }
    }
    entries
        .into_iter()
        .flatten()
        .take(MAX_ATTACHMENTS)
        .collect()
}

fn imeta_fields(event: &Event) -> impl Iterator<Item = &[String]> {
    event.tags.iter().filter_map(|tag| match tag.as_slice() {
        [name, fields @ ..] if name == "imeta" => Some(fields),
        _ => None,
    })
}

fn tagged_urls(fields: &[String]) -> impl Iterator<Item = &str> + Clone {
    fields.iter().filter_map(|field| field.strip_prefix("url "))
}

pub(crate) fn compose_attachments(
    mut text: String,
    attachments: &[PostAttachment],
    tags: &mut Vec<Tag>,
) -> Result<String, SocialError> {
    if attachments.len() > MAX_ATTACHMENTS {
        return Err(SocialError::InvalidMedia);
    }
    let mut seen = HashSet::new();
    let urls = attachments
        .iter()
        .map(|attachment| safe_public_url(&attachment.url).ok_or(SocialError::UnsafeMedia))
        .collect::<Result<Vec<_>, _>>()?;
    let (inline, _) = inline_attachment_urls(&inline_urls(&text), &urls);
    let mut missing = Vec::new();
    for (attachment, url) in attachments.iter().zip(&urls) {
        if !seen.insert(url)
            || !inline_attachment_urls(&inline_urls(url.as_str()), std::slice::from_ref(url))
                .0
                .contains(url)
        {
            return Err(SocialError::InvalidMedia);
        }
        let hash: sha256::Hash = attachment
            .sha256
            .parse()
            .map_err(|_| SocialError::InvalidMedia)?;
        if blob_address(url).is_some_and(|embedded| embedded != hash) {
            return Err(SocialError::MediaIntegrity);
        }
        let media_type = mime(&attachment.mime_type).ok_or(SocialError::InvalidMedia)?;
        let mut fields = vec![
            "imeta".to_owned(),
            format!("url {url}"),
            format!("m {media_type}"),
            format!("x {hash}"),
            format!("size {}", attachment.size),
        ];
        if attachment.spoiler {
            if !media_type.starts_with("image/") {
                return Err(SocialError::InvalidMedia);
            }
            fields.push("spoiler 1".to_owned());
        }
        match (attachment.width, attachment.height) {
            (Some(width), Some(height)) if width > 0 && height > 0 => {
                fields.push(format!("dim {width}x{height}"));
            }
            (None, None) => {}
            _ => return Err(SocialError::InvalidMedia),
        }
        if let Some(alt) = attachment
            .alt
            .as_deref()
            .map(str::trim)
            .filter(|alt| !alt.is_empty())
        {
            if !crate::lists::safe_text(alt, 1024) {
                return Err(SocialError::InvalidMedia);
            }
            fields.push(format!("alt {alt}"));
        }
        tags.push(Tag::parse(fields).map_err(|_| SocialError::InvalidMedia)?);
        if !inline.contains(url) {
            missing.push(url);
        }
    }
    for url in missing {
        if !text.is_empty() {
            text.push('\n');
        }
        text.push_str(url.as_str());
    }
    Ok(text)
}

struct PublicDns {
    permits: Arc<Semaphore>,
    operation: Operation,
}

impl PublicDns {
    async fn addresses(
        &self,
        endpoint: RelayEndpoint,
    ) -> Result<Vec<std::net::SocketAddr>, SocialError> {
        endpoint
            .resolve(self.permits.clone(), &self.operation)
            .await
            .map_err(|error| match error {
                SocialError::UnsafeRelay => SocialError::UnsafeMedia,
                SocialError::Relay => SocialError::MediaTransfer,
                error => error,
            })
    }
}

impl Resolve for PublicDns {
    fn resolve(&self, name: Name) -> Resolving {
        let host = format!("wss://{}", name.as_str());
        let dns = Self {
            permits: self.permits.clone(),
            operation: self.operation.clone(),
        };
        Box::pin(async move {
            let endpoint =
                RelayEndpoint::parse(&host, false).map_err(|_| SocialError::UnsafeMedia)?;
            let mut addresses = dns.addresses(endpoint).await?;
            // Reqwest applies the port from the validated URL after DNS resolution.
            for address in &mut addresses {
                address.set_port(0);
            }
            Ok(Box::new(addresses.into_iter()) as Addrs)
        })
    }
}

async fn blossom_client(
    session: &SocialSession,
    url: Url,
    operation: &Operation,
    limits: PublicMediaLimits,
    pin_origin: bool,
) -> Result<BlossomClient, SocialError> {
    let connect = session.options.deadline();
    let dns = PublicDns {
        permits: session.dns.clone(),
        operation: operation.clone(),
    };
    let mut builder = reqwest::Client::builder()
        .https_only(true)
        .no_proxy()
        .connect_timeout(connect)
        .read_timeout(Duration::from_secs(limits.idle_timeout_secs.into()));
    if pin_origin {
        let endpoint = RelayEndpoint::for_https(&url).map_err(|_| SocialError::UnsafeMedia)?;
        let host = url.domain().ok_or(SocialError::UnsafeMedia)?;
        let mut addresses = operation
            .limited_to(connect)
            .wait(dns.addresses(endpoint))
            .await?;
        for address in &mut addresses {
            address.set_port(0);
        }
        builder = builder.resolve_to_addrs(host, &addresses);
    } else {
        builder = builder.dns_resolver(Arc::new(dns));
    }
    BlossomClient::with_http_builder(url, builder).map_err(media_error)
}

fn media_error(error: BlossomError) -> SocialError {
    use std::error::Error as _;
    match error.kind() {
        BlossomErrorKind::UploadUncertain => SocialError::MediaUploadUncertain,
        BlossomErrorKind::UploadRejected => SocialError::MediaUploadRejected,
        BlossomErrorKind::Limit => SocialError::MediaTooLarge,
        BlossomErrorKind::Integrity => SocialError::MediaIntegrity,
        BlossomErrorKind::Invalid | BlossomErrorKind::Malformed => SocialError::UnsafeMedia,
        BlossomErrorKind::Io => SocialError::Filesystem,
        _ => {
            let mut cause = error.source();
            while let Some(error) = cause {
                if let Some(error) = error.downcast_ref::<SocialError>() {
                    return error.clone();
                }
                cause = error.source();
            }
            SocialError::MediaTransfer
        }
    }
}

struct MediaSigner {
    account: Arc<AccountSigner>,
    session: Arc<SocialSession>,
    operation: Operation,
}

impl std::fmt::Debug for MediaSigner {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        self.account.fmt(f)
    }
}

impl AsyncGetPublicKey for MediaSigner {
    type Error = SocialError;

    fn get_public_key_async(
        &self,
    ) -> std::pin::Pin<Box<dyn Future<Output = Result<PublicKey, SocialError>> + Send + '_>> {
        Box::pin(async { Ok(self.account.account) })
    }
}

impl AsyncSignEvent for MediaSigner {
    type Error = SocialError;

    fn sign_event_async(
        &self,
        event: UnsignedEvent,
    ) -> std::pin::Pin<Box<dyn Future<Output = Result<Event, SocialError>> + Send + '_>> {
        Box::pin(async move {
            let _signing = self
                .operation
                .wait(async { Ok(self.session.signing.lock().await) })
                .await?;
            self.operation
                .wait(self.account.sign_media_upload(event))
                .await
        })
    }
}

impl PublicMediaSource {
    fn check_owner(&self, session: &Arc<SocialSession>) -> Result<(), SocialError> {
        if !self.session.ptr_eq(&Arc::downgrade(session)) {
            return Err(SocialError::Unauthorized);
        }
        if self.stop.is_cancelled() {
            return Err(SocialError::Cancelled);
        }
        Ok(())
    }
}

#[uniffi::export]
impl SocialSession {
    /// Opens account-owned staging for bytes the host explicitly selected for public upload.
    pub async fn begin_public_media_upload(
        self: Arc<Self>,
        cancellation: Arc<SocialCancellation>,
    ) -> Result<Arc<PublicMediaSource>, SocialError> {
        let deadline = self.options.deadline();
        self.run_with_budget(
            cancellation,
            Some(deadline),
            |session, operation, _| async move {
                let permit = media_permit(&UPLOAD_STAGES, &operation).await?;
                let file = session
                    .with_store(&operation, |store| {
                        NamedTempFile::new_in(store.directory.join(DOWNLOADS_DIRECTORY))
                            .map_err(|_| SocialError::Filesystem)
                    })
                    .await?;
                let source = Arc::new(PublicMediaSource {
                    file: AsyncMutex::new(Some(UploadFile {
                        file,
                        size: 0,
                        _permit: permit,
                    })),
                    stop: operation.policy_token().child_token(),
                    session: Arc::downgrade(&session),
                });
                let weak = Arc::downgrade(&source);
                let stop = source.stop.clone();
                session.tasks.spawn(async move {
                    stop.cancelled().await;
                    if let Some(source) = weak.upgrade() {
                        let file = source.file.lock().await.take();
                        tokio::task::block_in_place(|| drop(file));
                    }
                });
                Ok(source)
            },
        )
        .await
    }

    /// Appends up to one MiB. A `Cancelled` or `Deadline` result can follow a
    /// committed write. Query `staged_bytes` for the next offset before retrying.
    pub async fn append_public_media(
        self: Arc<Self>,
        source: Arc<PublicMediaSource>,
        offset: u64,
        bytes: Vec<u8>,
        cancellation: Arc<SocialCancellation>,
    ) -> Result<u64, SocialError> {
        if bytes.is_empty() || bytes.len() > MAX_STAGE_CHUNK {
            return Err(SocialError::InvalidMedia);
        }
        let deadline = self.options.deadline();
        self.run_with_budget(
            cancellation,
            Some(deadline),
            move |session, operation, _| async move {
                source.check_owner(&session)?;
                let mut file = source.file.try_lock().map_err(|_| SocialError::Busy)?;
                let stage = file.as_mut().ok_or(SocialError::Cancelled)?;
                if stage.size != offset {
                    return Err(SocialError::InvalidMedia);
                }
                let total = offset + bytes.len() as u64;
                if total > MAX_MEDIA_BYTES {
                    return Err(SocialError::MediaTooLarge);
                }
                operation.check()?;
                source.check_owner(&session)?;
                tokio::task::block_in_place(|| {
                    if stage.file.write_all(&bytes).is_err() {
                        source.stop.cancel();
                        return Err(SocialError::Filesystem);
                    }
                    stage.size = total;
                    Ok(total)
                })
            },
        )
        .await
    }

    /// Sends the staged bytes to the specified public Blossom server.
    pub async fn upload_public_media(
        self: Arc<Self>,
        source: Arc<PublicMediaSource>,
        server: String,
        mime_type: String,
        limits: Option<PublicMediaLimits>,
        cancellation: Arc<SocialCancellation>,
    ) -> Result<PostAttachment, SocialError> {
        let limits = PublicMediaLimits::checked(limits)?;
        let media_type = mime(&mime_type).ok_or(SocialError::InvalidMedia)?;
        let server = safe_public_url(&server)
            .filter(|url| url.domain().is_some())
            .ok_or(SocialError::UnsafeMedia)?;
        let dispatched = Arc::new(AtomicBool::new(false));
        let attempt = dispatched.clone();
        self.run_with_budget(cancellation, Some(limits.timeout()), move |session, operation, _| async move {
            source.check_owner(&session)?;
            let _transfer = media_permit(&MEDIA_TRANSFERS, &operation).await?;
            let file = source.file.try_lock().map_err(|_| SocialError::Busy)?;
            let stage = file.as_ref().ok_or(SocialError::Cancelled)?;
            if stage.size == 0 {
                return Err(SocialError::InvalidMedia);
            }
            if stage.size > limits.max_bytes {
                return Err(SocialError::MediaTooLarge);
            }
            let reader = tokio::task::block_in_place(|| stage.file.reopen())
                .map(tokio::fs::File::from_std)
                .map_err(|_| SocialError::Filesystem)?;
            let client = blossom_client(&session, server, &operation, limits, true).await?;
            let signer = MediaSigner {
                account: session.account_signer()?,
                session,
                operation: operation.clone(),
            };
            let descriptor = operation.wait(async {
                tokio::select! {
                    biased;
                    () = source.stop.cancelled() => Err(SocialError::Cancelled),
                    result = client.upload_seekable(
                        reader, limits.max_bytes, Some(media_type.clone()), None, Some(&signer),
                        || {
                            operation.check().map_err(|error| BlossomError::new(BlossomErrorKind::Other, error))?;
                            attempt.store(true, Ordering::Release);
                            Ok(())
                        },
                    ) => result.map_err(media_error),
                }
            }).await?;
            let url = safe_public_url(descriptor.url.as_str())
                .ok_or(SocialError::MediaUploadUncertain)?;
            Ok(PostAttachment {
                url: url.to_string(),
                mime_type: display_type(Some(&descriptor.mime_type), Some(&media_type)),
                sha256: descriptor.sha256.to_string(),
                size: descriptor.size,
                width: None,
                height: None,
                alt: None,
                spoiler: false,
            })
        }).await.map_err(|error| match error {
            SocialError::Cancelled | SocialError::Deadline | SocialError::MediaTransfer if dispatched.load(Ordering::Acquire) => {
                SocialError::MediaUploadUncertain
            }
            error => error,
        })
    }

    /// This request is explicit. The SDK never downloads media while building a presentation.
    pub async fn download_public_media(
        self: Arc<Self>,
        attachment: MediaAttachment,
        limits: Option<PublicMediaLimits>,
        cancellation: Arc<SocialCancellation>,
    ) -> Result<Arc<PublicMediaDownload>, SocialError> {
        self.open_public_media(attachment, limits, None, cancellation)
            .await
    }
}

impl SocialSession {
    pub(crate) async fn open_public_media(
        self: Arc<Self>,
        attachment: MediaAttachment,
        limits: Option<PublicMediaLimits>,
        post: Option<EventId>,
        cancellation: Arc<SocialCancellation>,
    ) -> Result<Arc<PublicMediaDownload>, SocialError> {
        let limits = PublicMediaLimits::checked(limits)?;
        self.run_with_budget(
            cancellation,
            Some(limits.timeout()),
            move |session, operation, _| async move {
                let permit = media_permit(&MEDIA_FILES, &operation).await?;
                let primary = safe_public_url(&attachment.url).ok_or(SocialError::UnsafeMedia)?;
                let explicit = attachment
                    .sha256
                    .as_deref()
                    .map(|hash| {
                        hash.parse::<sha256::Hash>()
                            .map_err(|_| SocialError::InvalidMedia)
                    })
                    .transpose()?;
                let path_hash = blob_address(&primary);
                if path_hash
                    .zip(explicit)
                    .is_some_and(|(path, metadata)| path != metadata)
                {
                    return Err(SocialError::MediaIntegrity);
                }
                let expected_hash = explicit.or(path_hash);
                if attachment.size.is_some_and(|size| size > limits.max_bytes) {
                    return Err(SocialError::MediaTooLarge);
                }
                let cache_key = post.map(|post| {
                    sha256::Hash::hash(
                        format!(
                            "{post}\n{primary}\n{expected_hash:?}\n{:?}",
                            attachment.size
                        )
                        .as_bytes(),
                    )
                    .to_string()
                });
                let (directory, servers, cached, cache_epoch) = session
                    .with_store(&operation, |store| {
                        let directory = tempdir_in(store.directory.join(DOWNLOADS_DIRECTORY))
                            .map_err(|_| SocialError::Filesystem)?;
                        let cached = match &cache_key {
                            Some(key) => crate::media_cache::acquire(store, key, limits.max_bytes)?,
                            None => None,
                        };
                        let mut servers = Vec::new();
                        if cached.is_none()
                            && let Some(author) = attachment
                                .blossom_author
                                .as_deref()
                                .and_then(|author| PublicKey::from_hex(author).ok())
                                .filter(|_| expected_hash.is_some())
                            && let Ok(read) = store.read_view()
                            && let Ok(Some(event)) =
                                read.latest(&Coordinate::new(Kind::BlossomServerList, author))
                            && !event.is_expired()
                            && read
                                .withdrawals(&[&event])
                                .is_ok_and(|withdrawn| withdrawn.is_empty())
                        {
                            servers = server_urls(&event);
                        }
                        Ok((directory, servers, cached, store.cache_epoch()))
                    })
                    .await?;
                let path = directory.path().join("media");
                let lease =
                    |media: crate::media_cache::CachedMedia,
                     entry: Option<crate::media_cache::CacheLease>| {
                        let (path, owner) = match entry {
                            Some(entry) => (
                                entry.path,
                                DownloadOwner::Cached {
                                    _token: entry.token,
                                },
                            ),
                            None => (
                                path.clone(),
                                DownloadOwner::Staged {
                                    _directory: directory,
                                },
                            ),
                        };
                        let download = Arc::new(PublicMediaDownload {
                            file: Mutex::new(Some(DownloadFile {
                                path,
                                _owner: owner,
                                _permit: permit,
                            })),
                            stop: operation.policy_token().child_token(),
                            size: media.size,
                            mime_type: display_type(
                                Some(&media.mime),
                                attachment.mime_type.as_deref(),
                            ),
                            sha256: media.sha256,
                            hash_verified: expected_hash.is_some(),
                        });
                        let weak = Arc::downgrade(&download);
                        let stop = download.stop.clone();
                        session.tasks.spawn(async move {
                            stop.cancelled().await;
                            if let Some(download) = weak.upgrade() {
                                download.release();
                            }
                        });
                        download
                    };
                if let Some((entry, cached)) = cached {
                    let hash = tokio::task::block_in_place(|| {
                        let mut file = std::fs::File::open(&entry.path)?;
                        let mut engine = sha256::Hash::engine();
                        std::io::copy(&mut file, &mut engine)?;
                        Ok::<_, std::io::Error>(sha256::Hash::from_engine(engine))
                    })
                    .map_err(|_| SocialError::Filesystem)?;
                    if cached.sha256 != hash.to_string()
                        || expected_hash.is_some_and(|expected| expected != hash)
                    {
                        if let Some(key) = &cache_key {
                            session
                                .with_store(&operation, |store| {
                                    crate::media_cache::remove(store, key)
                                })
                                .await?;
                        }
                        return Err(SocialError::MediaIntegrity);
                    }
                    return Ok(lease(cached, Some(entry)));
                }
                let _transfer = media_permit(&MEDIA_TRANSFERS, &operation).await?;
                let client =
                    blossom_client(&session, primary.clone(), &operation, limits, false).await?;
                let urls =
                    download_candidates(primary, expected_hash, &attachment.fallbacks, servers);
                let options = DownloadOptions {
                    max_bytes: limits.max_bytes,
                    expected_size: attachment.size,
                    expected_hash,
                    max_redirects: 4,
                };
                let mut last_error = SocialError::MediaTransfer;
                for url in urls {
                    operation.check()?;
                    let mut file = tokio::fs::File::create(&path)
                        .await
                        .map_err(|_| SocialError::Filesystem)?;
                    let download = operation
                        .wait(async {
                            client
                                .download_to(url, &mut file, options, |url| {
                                    safe_public_url(url.as_str()).is_some()
                                })
                                .await
                                .map_err(media_error)
                        })
                        .await;
                    drop(file);
                    match download {
                        Ok(download) => {
                            let mime_type = display_type(download.content_type.as_deref(), None);
                            let media = crate::media_cache::CachedMedia {
                                size: download.size,
                                mime: mime_type,
                                sha256: download.sha256.to_string(),
                            };
                            let entry = if let (Some(key), Some(post)) = (&cache_key, post) {
                                session
                                    .with_store(&operation, |store| {
                                        if store.cache_epoch() == cache_epoch {
                                            return crate::media_cache::insert(
                                                store, key, &post, &path, &media,
                                            );
                                        }
                                        Ok(None)
                                    })
                                    .await
                                    .ok()
                                    .flatten()
                            } else {
                                None
                            };
                            operation.check()?;
                            return Ok(lease(media, entry));
                        }
                        Err(
                            error @ (SocialError::Cancelled
                            | SocialError::Deadline
                            | SocialError::Filesystem),
                        ) => return Err(error),
                        Err(error) => last_error = error,
                    }
                }
                Err(last_error)
            },
        )
        .await
    }
}
#[cfg(test)]
mod tests {
    use super::*;
    use nostr::prelude::{EventBuilder, FinalizeEvent, Keys};
    use rstest::rstest;

    #[test]
    fn generic_servers_keep_display_types_without_relabelling_explicit_content() {
        assert_eq!(
            display_type(Some("application/octet-stream"), Some("image/jpeg")),
            "image/jpeg"
        );
        assert_eq!(display_type(None, Some("video/mp4")), "video/mp4");
        assert_eq!(
            display_type(Some("text/html; charset=utf-8"), Some("image/jpeg")),
            "text/html"
        );
        assert_eq!(
            display_type(None, Some("text/html")),
            "application/octet-stream"
        );
    }

    #[tokio::test]
    async fn occupied_media_slots_wait_and_release_on_cancellation() {
        let token = CancellationToken::new();
        let operation = Operation::background(&token, None);
        let slots = Semaphore::new(1);
        let occupied = media_permit(&slots, &operation).await.unwrap();
        let mut queued = Box::pin(media_permit(&slots, &operation));
        assert!(futures::poll!(&mut queued).is_pending());
        drop(occupied);
        let active = queued.await.unwrap();
        let mut cancelled = Box::pin(media_permit(&slots, &operation));
        assert!(futures::poll!(&mut cancelled).is_pending());
        token.cancel();
        assert!(matches!(cancelled.await, Err(SocialError::Cancelled)));
        drop(active);
        assert_eq!(slots.available_permits(), 1);
    }

    #[test]
    fn imeta_only_applies_to_public_inline_media_and_preserves_verifiable_metadata() {
        let url = "https://example.com/a.png";
        let hash = sha256::Hash::hash(b"image");
        let signed = EventBuilder::new(Kind::TextNote, format!("See ({url})"))
            .tag(
                Tag::parse([
                    "imeta",
                    &format!("url {url}"),
                    "m image/png",
                    "dim 10x20",
                    "size 5",
                    "alt With spaces",
                    "fallback https://mirror.example.net/a.png",
                    "fallback https://127.0.0.1/a.png",
                    &format!("x {hash}"),
                ])
                .unwrap(),
            )
            .tag(
                Tag::parse([
                    "imeta",
                    "url https://tracking.example.org/unreferenced.png",
                    "m image/png",
                ])
                .unwrap(),
            )
            .finalize(&Keys::generate())
            .unwrap();
        let entries = attachments(&signed);
        assert_eq!(entries.len(), 1);
        assert_eq!(entries[0].url, url);
        assert!(!entries[0].spoiler);
        assert_eq!(entries[0].sha256, Some(hash.to_string()));
        assert_eq!(
            (entries[0].width, entries[0].height, entries[0].size),
            (Some(10), Some(20), Some(5))
        );
        assert_eq!(entries[0].alt.as_deref(), Some("With spaces"));
        assert_eq!(entries[0].fallbacks, ["https://mirror.example.net/a.png"]);
    }

    #[rstest]
    #[case::normalized(
        "See https://EXAMPLE.com:443/a.png",
        "https://example.com/a.png",
        false
    )]
    #[case::punctuation(
        "See (https://EXAMPLE.com/a.png?label=a.)",
        "https://example.com/a.png?label=a.",
        false
    )]
    #[case::appended("Caption", "https://example.com/a.png?label=a.", true)]
    fn composition_roundtrips_verified_metadata(
        #[case] text: &str,
        #[case] url: &str,
        #[case] appended: bool,
    ) {
        let sha256 = sha256::Hash::hash(b"image").to_string();
        let mut tags = Vec::new();
        let content = compose_attachments(
            text.to_owned(),
            &[PostAttachment {
                url: url.to_owned(),
                sha256: sha256.clone(),
                mime_type: "image/png".to_owned(),
                size: 5,
                width: None,
                height: None,
                alt: None,
                spoiler: true,
            }],
            &mut tags,
        )
        .unwrap();
        assert_eq!(
            content,
            if appended {
                format!("{text}\n{url}")
            } else {
                text.to_owned()
            }
        );
        let signed = EventBuilder::new(Kind::TextNote, content)
            .tags(tags)
            .finalize(&Keys::generate())
            .unwrap();
        let entries = attachments(&signed);
        assert_eq!(entries.len(), 1);
        assert_eq!(entries[0].url, url);
        assert!(entries[0].spoiler);
        assert_eq!(entries[0].sha256, Some(sha256));
    }

    #[test]
    fn one_inline_occurrence_claims_only_the_longest_attachment_url() {
        let trimmed = "https://example.com/image.png?label=a";
        let restored = format!("{trimmed}.");
        let hash = sha256::Hash::hash(b"image");
        let event = EventBuilder::new(Kind::TextNote, format!("See ({restored})"))
            .tags([trimmed, &restored].map(|url| {
                Tag::parse(["imeta", &format!("url {url}"), &format!("x {hash}")]).unwrap()
            }))
            .finalize(&Keys::generate())
            .unwrap();
        let entries = attachments(&event);
        assert_eq!(entries.len(), 1);
        assert_eq!(entries[0].url, restored);

        let requested = [trimmed, &restored].map(|url| PostAttachment {
            url: url.to_owned(),
            sha256: hash.to_string(),
            mime_type: "image/png".to_owned(),
            size: 5,
            width: None,
            height: None,
            alt: None,
            spoiler: false,
        });
        let mut tags = Vec::new();
        let content = compose_attachments(event.content, &requested, &mut tags).unwrap();
        assert_eq!(content, format!("See ({restored})\n{trimmed}"));
        let event = EventBuilder::new(Kind::TextNote, content)
            .tags(tags)
            .finalize(&Keys::generate())
            .unwrap();
        assert_eq!(attachments(&event).len(), 2);
    }

    #[test]
    fn composition_rejects_an_attachment_with_an_unrecoverable_url_suffix() {
        let attachment = PostAttachment {
            url: "https://example.com/image.png)tail".into(),
            sha256: sha256::Hash::hash(b"image").to_string(),
            mime_type: "image/png".into(),
            size: 5,
            width: None,
            height: None,
            alt: None,
            spoiler: false,
        };
        assert!(matches!(
            compose_attachments(String::new(), &[attachment], &mut Vec::new()),
            Err(SocialError::InvalidMedia)
        ));
    }

    #[test]
    fn mirror_budget_counts_distinct_urls_and_requires_an_expected_hash() {
        let primary = Url::parse("https://example.com/a.png").unwrap();
        let fallback = "https://alternate.example.com/a.png".to_owned();
        let fallbacks = vec![fallback.clone(); MAX_ORIGINS + 1];
        let server = |name| Url::parse(name).unwrap();
        let mut servers = vec![server("https://mirror.example.com"); MAX_ORIGINS + 1];
        servers.push(server("https://other.example.com"));
        assert_eq!(
            download_candidates(primary.clone(), None, &fallbacks, servers.clone()),
            std::slice::from_ref(&primary)
        );
        let hash = sha256::Hash::hash(b"image");
        assert_eq!(
            download_candidates(primary.clone(), Some(hash), &fallbacks, servers)
                .into_iter()
                .map(|url| url.to_string())
                .collect::<Vec<_>>(),
            [
                primary.to_string(),
                fallback,
                format!("https://mirror.example.com/{hash}.bin"),
                format!("https://other.example.com/{hash}.bin"),
            ]
        );
    }

    #[test]
    fn cdn_filenames_and_original_hashes_do_not_replace_the_delivered_digest() {
        let original = sha256::Hash::hash(b"original");
        let actual = sha256::Hash::hash(b"re-encoded");
        let url = format!("https://cdn.example/{original}.jpg");
        let event = |fields: Vec<String>| {
            let mut builder = EventBuilder::new(Kind::TextNote, url.clone());
            if !fields.is_empty() {
                let mut tag = vec!["imeta".to_string(), format!("url {url}")];
                tag.extend(fields);
                builder = builder.tag(Tag::parse(tag).unwrap());
            }
            builder.finalize(&Keys::generate()).unwrap()
        };
        for fields in [
            vec![],
            vec![format!("ox {original}")],
            vec!["m application/octet-stream".to_owned()],
        ] {
            let media = &attachments(&event(fields))[0];
            assert_eq!(media.mime_type.as_deref(), Some("image/jpeg"));
            assert!(media.sha256.is_none());
            assert!(blob_address(&Url::parse(&media.url).unwrap()).is_none());
        }
        let signed = event(vec![format!("ox {original}"), format!("x {actual}")]);
        assert_eq!(attachments(&signed)[0].sha256, Some(actual.to_string()));
        let blob = Url::parse(&format!("https://blossom.example/{original}")).unwrap();
        assert_eq!(blob_address(&blob), Some(original));
    }

    #[test]
    fn a_spoiler_survives_duplicate_metadata_in_either_order() {
        let url = "https://cdn.example/photo.png";
        let tags = [
            Tag::parse(["imeta", &format!("url {url}"), "spoiler 1"]).unwrap(),
            Tag::parse([
                "imeta",
                &format!("url {url}"),
                &format!("x {}", sha256::Hash::hash(b"image")),
            ])
            .unwrap(),
        ];
        for fields in [tags.clone(), [tags[1].clone(), tags[0].clone()]] {
            let event = EventBuilder::new(Kind::TextNote, url)
                .tags(fields)
                .finalize(&Keys::generate())
                .unwrap();
            let media = attachments(&event);
            assert_eq!(media.len(), 1);
            assert!(media[0].spoiler);
            assert!(media[0].sha256.is_some());
        }
    }

    #[test]
    fn conflicting_integrity_metadata_never_falls_back_to_a_bare_link() {
        let url = "https://example.com/a.png?label=a.";
        let hash = sha256::Hash::hash(b"image");
        let conflicting = sha256::Hash::hash(b"other");
        let event = EventBuilder::new(Kind::TextNote, url)
            .tags([hash, conflicting].map(|hash| {
                Tag::parse(["imeta", &format!("url {url}"), &format!("x {hash}")]).unwrap()
            }))
            .finalize(&Keys::generate())
            .unwrap();
        assert!(attachments(&event).is_empty());
    }

    #[test]
    fn media_urls_do_not_inherit_the_relay_provenance_limit() {
        let url = format!("https://example.com/image.png?token={}", "a".repeat(512));
        assert!(safe_public_url(&url).is_some());
    }

    #[rstest]
    #[case::plaintext("http://example.org")]
    #[case::loopback("https://127.0.0.1")]
    #[case::mapped_loopback("https://[::ffff:7f00:1]")]
    #[case::local_hostname("https://a.local")]
    #[case::credentials("https://user@example.org")]
    fn public_media_rejects_unadmitted_destinations(#[case] url: &str) {
        assert!(safe_public_url(url).is_none());
    }
}
