use std::collections::HashSet;
use std::path::Path;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use base64::Engine as _;
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use bitcoin_hashes::{HashEngine as _, sha256};
use nostr::event::{FinalizeUnsignedEvent, IntoEventBuilder};
use nostr::nips::nip94::Nip94Tag;
use nostr::nips::nipb7::NipB7Tag;
use nostr::prelude::{Coordinate, Event, Kind, PublicKey, Tag};
use nostr_blossom::prelude::{
    BlobDescriptor, BlossomAuthorization, BlossomAuthorizationScope, BlossomAuthorizationVerb,
};
use reqwest::header::{ACCEPT_ENCODING, CONTENT_TYPE, HeaderValue, LOCATION};
use reqwest::{Client, Method, Response, StatusCode};
use tempfile::TempPath;
use tokio::io::AsyncWriteExt;
use tokio::sync::{Semaphore, SemaphorePermit};
use tokio_util::sync::CancellationToken;
use url::Url;

use crate::content::{contains_secret_identifier, content_links, sanitize_text};
use crate::relay::RelayEndpoint;
use crate::runtime::Operation;
use crate::{Publication, SocialCancellation, SocialError, SocialSession};

const MAX_ATTACHMENTS: usize = 8;
const MAX_ORIGINS: usize = 6;
const MAX_UPLOAD: usize = 16 * 1024 * 1024;
const MAX_DOWNLOAD: u64 = 64 * 1024 * 1024;
const DOWNLOADS_DIRECTORY: &str = "public-media-staging";
pub(crate) const UPLOAD_CONTENT: &str = "Upload public social media";

static MEDIA_TRANSFERS: Semaphore = Semaphore::const_new(2);
static MEDIA_LEASES: Semaphore = Semaphore::const_new(8);

#[derive(Clone, Debug, PartialEq, Eq, uniffi::Record)]
pub struct MediaAttachment {
    pub url: String,
    pub mime_type: Option<String>,
    pub sha256: Option<String>,
    pub size: Option<u64>,
    pub width: Option<u64>,
    pub height: Option<u64>,
    pub alt: Option<String>,
    pub blurhash: Option<String>,
    pub preview_url: Option<String>,
    pub preview_sha256: Option<String>,
    pub fallbacks: Vec<String>,
    pub blossom_author: Option<String>,
}

#[derive(uniffi::Record)]
pub struct PublicMediaUpload {
    pub server: String,
    pub mime_type: String,
    /// Bytes explicitly supplied for public upload by the host. No private media handle is accepted.
    pub bytes: Vec<u8>,
}

struct DownloadFile {
    path: TempPath,
    _permit: SemaphorePermit<'static>,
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

fn public_endpoint(url: &Url) -> Option<RelayEndpoint> {
    if url.scheme() != "https" {
        return None;
    }
    let mut checked = url.clone();
    checked.set_scheme("wss").ok()?;
    RelayEndpoint::parse(checked.as_str(), false).ok()
}

pub(crate) fn safe_public_url(input: &str) -> Option<Url> {
    if input.len() > 2048 || contains_secret_identifier(input) {
        return None;
    }
    let url = Url::parse(input).ok()?;
    public_endpoint(&url)?;
    Some(url)
}

fn canonical_server(url: &str) -> Option<Url> {
    let url = safe_public_url(url)?;
    if !matches!(url.host(), Some(url::Host::Domain(domain)) if !domain.ends_with('.'))
        || url.query().is_some()
        || url.path() != "/"
    {
        return None;
    }
    Some(url)
}

fn hash_from_url(url: &Url) -> Option<sha256::Hash> {
    let stem = url.path_segments()?.next_back()?.split('.').next()?;
    stem.parse().ok()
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
        "mp4" => "video/mp4",
        "webm" => "video/webm",
        "mov" => "video/quicktime",
        "mp3" => "audio/mpeg",
        "m4a" => "audio/mp4",
        "flac" => "audio/flac",
        "wav" => "audio/wav",
        _ => return None,
    })
}

fn attachment(url: &Url, author: PublicKey) -> MediaAttachment {
    MediaAttachment {
        url: url.to_string(),
        mime_type: None,
        sha256: hash_from_url(url).map(|hash| hash.to_string()),
        size: None,
        width: None,
        height: None,
        alt: None,
        blurhash: None,
        preview_url: None,
        preview_sha256: None,
        fallbacks: Vec::new(),
        blossom_author: Some(author.to_hex()),
    }
}

fn imeta(fields: &[String], urls: &HashSet<&str>, event: &Event) -> Option<MediaAttachment> {
    let mut tagged_urls = fields.iter().filter_map(|field| field.strip_prefix("url "));
    let tagged_url = tagged_urls.next()?;
    if tagged_urls.next().is_some()
        || fields.len() < 2
        || (!urls.contains(tagged_url) && !matches!(event.kind.as_u16(), 20..=22 | 34235 | 34236))
    {
        return None;
    }
    let url = safe_public_url(tagged_url)?;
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
    let mut result = attachment(&url, event.pubkey);
    let declared_hash = values.iter().find_map(|value| {
        if let Nip94Tag::Sha256(hash) = value {
            Some(*hash)
        } else {
            None
        }
    });
    if let Some(hash) = declared_hash {
        if hash_from_url(&url).is_some_and(|expected| expected.to_byte_array() != hash.to_bytes())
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
                    let embedded = hash_from_url(&url);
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
            Nip94Tag::Fallback(url) if result.fallbacks.len() < MAX_ORIGINS - 1 => {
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
    if result.mime_type.is_none() {
        result.mime_type = inline_mime(&url).map(str::to_owned);
    }
    Some(result)
}

pub(crate) fn attachments(event: &Event) -> Vec<MediaAttachment> {
    if matches!(event.kind, Kind::Repost | Kind::GenericRepost) {
        return Vec::new();
    }
    if event.kind == Kind::Metadata {
        return profile_attachments(event);
    }
    let links: Vec<_> = content_links(&event.content).collect();
    let mut attachments = attachment_tags(event, &links.iter().copied().collect());
    for url in links.into_iter().filter_map(safe_public_url) {
        if attachments.len() >= MAX_ATTACHMENTS {
            break;
        }
        if !attachments.iter().any(|item| item.url == url.as_str()) {
            let mut media = attachment(&url, event.pubkey);
            media.mime_type = inline_mime(&url).map(str::to_owned);
            if media.sha256.is_some() || media.mime_type.is_some() {
                attachments.push(media);
            }
        }
    }
    attachments
}

fn profile_attachments(event: &Event) -> Vec<MediaAttachment> {
    let Ok(value) = serde_json::from_str::<serde_json::Value>(&event.content) else {
        return Vec::new();
    };
    let links: HashSet<_> = ["picture", "banner"]
        .into_iter()
        .filter_map(|field| value.get(field)?.as_str())
        .collect();
    attachment_tags(event, &links)
}

fn attachment_tags(event: &Event, links: &HashSet<&str>) -> Vec<MediaAttachment> {
    let mut seen = HashSet::new();
    event
        .tags
        .iter()
        .filter_map(|tag| {
            let [name, fields @ ..] = tag.as_slice() else {
                return None;
            };
            (name == "imeta")
                .then(|| imeta(fields, links, event))
                .flatten()
        })
        .filter(|attachment| seen.insert(attachment.url.clone()))
        .take(MAX_ATTACHMENTS)
        .collect()
}

fn upload_note_tag(attachment: &MediaAttachment, url: &Url) -> Result<Vec<String>, SocialError> {
    let hash = attachment
        .sha256
        .as_deref()
        .ok_or(SocialError::InvalidMedia)?
        .parse::<sha256::Hash>()
        .map_err(|_| SocialError::InvalidMedia)?;
    if hash_from_url(url).is_some_and(|embedded| embedded != hash) {
        return Err(SocialError::MediaIntegrity);
    }
    let mime = attachment
        .mime_type
        .as_deref()
        .and_then(mime)
        .ok_or(SocialError::InvalidMedia)?;
    let mut fields = vec![
        "imeta".to_owned(),
        format!("url {url}"),
        format!("m {mime}"),
        format!("x {hash}"),
    ];
    if let Some(size) = attachment.size {
        fields.push(format!("size {size}"));
    }
    if let Some((width, height)) = attachment
        .width
        .zip(attachment.height)
        .filter(|(w, h)| *w > 0 && *h > 0)
    {
        fields.push(format!("dim {width}x{height}"));
    }
    if let Some(alt) = attachment
        .alt
        .as_deref()
        .map(str::trim)
        .filter(|alt| !alt.is_empty())
    {
        if contains_secret_identifier(alt) {
            return Err(SocialError::InvalidMedia);
        }
        fields.push(format!("alt {alt}"));
    }
    Ok(fields)
}

async fn checked_client(
    session: &SocialSession,
    url: &Url,
    operation: &Operation,
) -> Result<Client, SocialError> {
    let endpoint = public_endpoint(url).ok_or(SocialError::UnsafeMedia)?;
    let host = url.host_str().ok_or(SocialError::UnsafeMedia)?;
    let address = endpoint
        .resolve(session.dns.clone(), operation)
        .await
        .map_err(|error| match error {
            SocialError::UnsafeRelay => SocialError::UnsafeMedia,
            SocialError::Relay => SocialError::MediaTransfer,
            error => error,
        })?;
    Client::builder()
        .https_only(true)
        .redirect(reqwest::redirect::Policy::none())
        .no_proxy()
        .retry(reqwest::retry::never())
        .resolve(host, address)
        .build()
        .map_err(|_| SocialError::MediaTransfer)
}

async fn download_response(
    session: &SocialSession,
    mut url: Url,
    expected: Option<sha256::Hash>,
    operation: &Operation,
) -> Result<Response, SocialError> {
    for redirect in 0..=2 {
        operation.check()?;
        let client = checked_client(session, &url, operation).await?;
        let response = operation
            .wait(async {
                client
                    .get(url.clone())
                    .header(ACCEPT_ENCODING, "identity")
                    .send()
                    .await
                    .map_err(|_| SocialError::MediaTransfer)
            })
            .await?;
        if response.status() == StatusCode::OK {
            return Ok(response);
        }
        if !matches!(
            response.status(),
            StatusCode::TEMPORARY_REDIRECT | StatusCode::PERMANENT_REDIRECT
        ) || redirect == 2
        {
            break;
        }
        let location = response
            .headers()
            .get(LOCATION)
            .and_then(|value| value.to_str().ok())
            .ok_or(SocialError::MediaTransfer)?;
        let next = url.join(location).map_err(|_| SocialError::UnsafeMedia)?;
        let next = safe_public_url(next.as_str()).ok_or(SocialError::UnsafeMedia)?;
        if expected.is_none_or(|hash| hash_from_url(&next) != Some(hash)) {
            return Err(SocialError::UnsafeMedia);
        }
        url = next;
    }
    Err(SocialError::MediaTransfer)
}

async fn save_download(
    directory: &Path,
    mut response: Response,
    expected: Option<sha256::Hash>,
    expected_size: Option<u64>,
) -> Result<(TempPath, u64, String, sha256::Hash), SocialError> {
    let mime_type = response
        .headers()
        .get(CONTENT_TYPE)
        .and_then(|value| value.to_str().ok())
        .and_then(|value| mime(value.split(';').next()?.trim()))
        .unwrap_or_else(|| "application/octet-stream".to_owned());
    let declared = response.content_length();
    if declared.is_some_and(|size| size > MAX_DOWNLOAD) {
        return Err(SocialError::MediaTooLarge);
    }
    if declared
        .zip(expected_size)
        .is_some_and(|(actual, expected)| actual != expected)
    {
        return Err(SocialError::MediaIntegrity);
    }
    let named = tempfile::NamedTempFile::new_in(directory).map_err(|_| SocialError::Filesystem)?;
    let (file, path) = named.into_parts();
    let mut file = tokio::fs::File::from_std(file);
    let mut digest = sha256::Hash::engine();
    let mut total = 0_u64;
    while let Some(bytes) = response
        .chunk()
        .await
        .map_err(|_| SocialError::MediaTransfer)?
    {
        total += bytes.len() as u64;
        if total > MAX_DOWNLOAD {
            return Err(SocialError::MediaTooLarge);
        }
        if expected_size.is_some_and(|size| total > size) {
            return Err(SocialError::MediaIntegrity);
        }
        digest.input(&bytes);
        file.write_all(&bytes)
            .await
            .map_err(|_| SocialError::Filesystem)?;
    }
    let hash = sha256::Hash::from_engine(digest);
    if declared.is_some_and(|declared| declared != total)
        || expected_size.is_some_and(|size| size != total)
        || expected.is_some_and(|value| value != hash)
    {
        return Err(SocialError::MediaIntegrity);
    }
    file.flush().await.map_err(|_| SocialError::Filesystem)?;
    Ok((path, total, mime_type, hash))
}

async fn supports_put(client: &Client, url: Url) -> bool {
    let Ok(response) = client.request(Method::OPTIONS, url).send().await else {
        return false;
    };
    response.status().is_success()
        && ["allow", "access-control-allow-methods"]
            .into_iter()
            .all(|name| {
                response
                    .headers()
                    .get_all(name)
                    .iter()
                    .filter_map(|value| value.to_str().ok())
                    .any(|value| value.split(',').any(|method| method.trim() == "PUT"))
            })
}

fn upload_authorization(
    account: PublicKey,
    server: &Url,
    hash: sha256::Hash,
) -> nostr::prelude::UnsignedEvent {
    let now = crate::time::now();
    BlossomAuthorization::new(
        UPLOAD_CONTENT.to_owned(),
        crate::time::to_nostr(crate::time::shift(now, jiff::SignedDuration::from_secs(90))),
        BlossomAuthorizationVerb::Upload,
        BlossomAuthorizationScope::BlobSha256Hashes(vec![hash]),
    )
    .into_event_builder()
    .tag(
        Tag::parse(["server", server.host_str().expect("validated server")])
            .expect("valid server tag"),
    )
    .custom_created_at(crate::time::to_nostr(crate::time::shift(
        now,
        -crate::time::SECOND,
    )))
    .finalize_unsigned(account)
}

async fn upload_descriptor(mut response: Response) -> Result<BlobDescriptor, SocialError> {
    let mut bytes = Vec::new();
    while let Some(chunk) = response
        .chunk()
        .await
        .map_err(|_| SocialError::MediaUploadUncertain)?
    {
        if bytes.len() + chunk.len() > 16 * 1024 {
            return Err(SocialError::MediaUploadUncertain);
        }
        bytes.extend_from_slice(&chunk);
    }
    serde_json::from_slice(&bytes).map_err(|_| SocialError::MediaUploadUncertain)
}

async fn check_upload_response(
    response: Response,
    author: PublicKey,
    hash: sha256::Hash,
    size: usize,
    mime_type: String,
) -> Result<MediaAttachment, SocialError> {
    match response.status() {
        StatusCode::OK | StatusCode::CREATED => {}
        StatusCode::BAD_REQUEST
        | StatusCode::UNAUTHORIZED
        | StatusCode::PAYMENT_REQUIRED
        | StatusCode::FORBIDDEN
        | StatusCode::NOT_FOUND
        | StatusCode::METHOD_NOT_ALLOWED
        | StatusCode::CONFLICT
        | StatusCode::LENGTH_REQUIRED
        | StatusCode::PAYLOAD_TOO_LARGE
        | StatusCode::UNSUPPORTED_MEDIA_TYPE
        | StatusCode::TOO_MANY_REQUESTS => {
            return Err(SocialError::MediaTransfer);
        }
        _ => return Err(SocialError::MediaUploadUncertain),
    }
    let descriptor = upload_descriptor(response).await?;
    let public_url =
        safe_public_url(descriptor.url.as_str()).ok_or(SocialError::MediaUploadUncertain)?;
    if descriptor.sha256 != hash
        || usize::try_from(descriptor.size).ok() != Some(size)
        || hash_from_url(&public_url) != Some(hash)
    {
        return Err(SocialError::MediaUploadUncertain);
    }
    let mut attachment = attachment(&public_url, author);
    attachment.mime_type = Some(mime_type);
    attachment.size = Some(u64::from(descriptor.size));
    Ok(attachment)
}

#[uniffi::export]
impl SocialSession {
    /// Queues a public kind-1 note with NIP-92 metadata for the specified public attachments.
    pub async fn enqueue_public_media_note(
        self: Arc<Self>,
        token: String,
        mut content: String,
        attachments: Vec<MediaAttachment>,
        cancellation: Arc<SocialCancellation>,
    ) -> Result<Publication, SocialError> {
        if attachments.len() > MAX_ATTACHMENTS || contains_secret_identifier(&content) {
            return Err(SocialError::InvalidMedia);
        }
        let inline: HashSet<_> = content_links(&content).collect();
        let mut missing = Vec::new();
        let mut tags = Vec::with_capacity(attachments.len());
        let mut seen = HashSet::new();
        for attachment in &attachments {
            let url = safe_public_url(&attachment.url).ok_or(SocialError::UnsafeMedia)?;
            if !seen.insert(url.clone()) {
                return Err(SocialError::InvalidMedia);
            }
            tags.push(upload_note_tag(attachment, &url)?);
            if !inline.contains(url.as_str()) {
                missing.push(url);
            }
        }
        for url in missing {
            if !content.is_empty() {
                content.push('\n');
            }
            content.push_str(url.as_str());
        }
        self.enqueue_public_event(token, 1, content, tags, cancellation)
            .await
    }

    /// This request is explicit. The SDK never downloads media while building a presentation.
    pub async fn download_public_media(
        self: Arc<Self>,
        attachment: MediaAttachment,
        cancellation: Arc<SocialCancellation>,
    ) -> Result<Arc<PublicMediaDownload>, SocialError> {
        self.run_with_budget(
            cancellation,
            Some(Duration::from_secs(90)),
            move |session, operation, _| async move {
                let _transfer = MEDIA_TRANSFERS
                    .try_acquire()
                    .map_err(|_| SocialError::Busy)?;
                let permit = MEDIA_LEASES.try_acquire().map_err(|_| SocialError::Busy)?;
                let primary = safe_public_url(&attachment.url).ok_or(SocialError::UnsafeMedia)?;
                let explicit_hash = attachment
                    .sha256
                    .as_ref()
                    .map(|hash| {
                        hash.parse::<sha256::Hash>()
                            .map_err(|_| SocialError::InvalidMedia)
                    })
                    .transpose()?;
                let path_hash = hash_from_url(&primary);
                if path_hash
                    .zip(explicit_hash)
                    .is_some_and(|(path, metadata)| path != metadata)
                {
                    return Err(SocialError::MediaIntegrity);
                }
                let expected = explicit_hash.or(path_hash);
                if attachment.size.is_some_and(|size| size > MAX_DOWNLOAD) {
                    return Err(SocialError::MediaTooLarge);
                }
                let mut candidates = vec![primary];
                for url in attachment
                    .fallbacks
                    .iter()
                    .take(MAX_ORIGINS - 1)
                    .filter_map(|url| safe_public_url(url))
                {
                    if !candidates.contains(&url) {
                        candidates.push(url);
                    }
                }
                let directory = session
                    .with_store(&operation, |store| {
                        if let Some((author, hash)) =
                            attachment.blossom_author.as_deref().zip(expected)
                            && let Ok(author) = PublicKey::from_hex(author)
                            && let Ok(public) = store.public()
                            && let Ok(Some(event)) =
                                public.latest(&Coordinate::new(Kind::BlossomServerList, author))
                            && !event.is_expired()
                            && store.withdrawn(&event).is_ok_and(|withdrawn| !withdrawn)
                        {
                            for tag in event.tags.iter() {
                                if candidates.len() >= MAX_ORIGINS {
                                    break;
                                }
                                let Ok(NipB7Tag::Server(url)) = NipB7Tag::try_from(tag) else {
                                    continue;
                                };
                                if let Some(mut url) = canonical_server(url.as_str()) {
                                    url.set_path(&hash.to_string());
                                    if !candidates.contains(&url) {
                                        candidates.push(url);
                                    }
                                }
                            }
                        }
                        Ok(store.directory.join(DOWNLOADS_DIRECTORY))
                    })
                    .await?;
                let mut last_error = SocialError::MediaTransfer;
                for url in candidates {
                    operation.check()?;
                    let attempt = operation.limited_to(Duration::from_secs(45));
                    let response = download_response(
                        &session,
                        url,
                        expected,
                        &attempt.limited_to(session.options.deadline()),
                    )
                    .await;
                    let downloaded = match response {
                        Ok(response) => {
                            attempt
                                .wait(save_download(
                                    &directory,
                                    response,
                                    expected,
                                    attachment.size,
                                ))
                                .await
                        }
                        Err(error) => Err(error),
                    };
                    match downloaded {
                        Ok((path, size, mime_type, hash)) => {
                            operation.check()?;
                            let download = Arc::new(PublicMediaDownload {
                                file: Mutex::new(Some(DownloadFile {
                                    path,
                                    _permit: permit,
                                })),
                                stop: operation.policy_token().child_token(),
                                size,
                                mime_type,
                                sha256: hash.to_string(),
                                hash_verified: expected.is_some(),
                            });
                            let weak = Arc::downgrade(&download);
                            let stop = download.stop.clone();
                            session.tasks.spawn(async move {
                                stop.cancelled().await;
                                if let Some(download) = weak.upgrade() {
                                    download.release();
                                }
                            });
                            return Ok(download);
                        }
                        Err(error @ (SocialError::Cancelled | SocialError::Filesystem)) => {
                            return Err(error);
                        }
                        Err(error) => last_error = error,
                    }
                }
                Err(last_error)
            },
        )
        .await
    }

    /// The caller has already chosen to put these exact bytes on a public Blossom server.
    pub async fn upload_public_media(
        self: Arc<Self>,
        upload: PublicMediaUpload,
        cancellation: Arc<SocialCancellation>,
    ) -> Result<MediaAttachment, SocialError> {
        let dispatched = Arc::new(AtomicBool::new(false));
        let attempt = dispatched.clone();
        self.run_with_budget(
            cancellation,
            Some(Duration::from_secs(60)),
            move |session, operation, _| async move {
                let _transfer = MEDIA_TRANSFERS
                    .try_acquire()
                    .map_err(|_| SocialError::Busy)?;
                if upload.bytes.is_empty() {
                    return Err(SocialError::InvalidMedia);
                }
                if upload.bytes.len() > MAX_UPLOAD {
                    return Err(SocialError::MediaTooLarge);
                }
                let mime_type = mime(&upload.mime_type).ok_or(SocialError::InvalidMedia)?;
                let server = canonical_server(&upload.server).ok_or(SocialError::UnsafeMedia)?;
                let mut url = server.clone();
                let hash = sha256::Hash::hash(&upload.bytes);
                url.set_path(&hash.to_string());
                let size = upload.bytes.len();
                let client = checked_client(
                    &session,
                    &server,
                    &operation.limited_to(session.options.deadline()),
                )
                .await?;
                let discovery = operation.limited_to(Duration::from_secs(3));
                if !discovery
                    .wait(async { Ok(supports_put(&client, url.clone()).await) })
                    .await
                    .unwrap_or(false)
                {
                    operation.check()?;
                    url.set_path("/upload");
                }
                let signer = session.account_signer()?;
                let authorization = {
                    let _signing = operation
                        .wait(async { Ok(session.signing.lock().await) })
                        .await?;
                    operation
                        .wait(signer.sign_media_upload(upload_authorization(
                            signer.account,
                            &server,
                            hash,
                        )))
                        .await?
                };
                let auth = URL_SAFE_NO_PAD.encode(authorization.as_json());
                let mut header = HeaderValue::from_str(&format!("Nostr {auth}"))
                    .map_err(|_| SocialError::InvalidMedia)?;
                header.set_sensitive(true);
                operation.check()?;
                operation
                    .wait(async {
                        attempt.store(true, Ordering::Release);
                        let response = client
                            .put(url)
                            .header(CONTENT_TYPE, mime_type.as_str())
                            .header("X-SHA-256", hash.to_string())
                            .header(reqwest::header::AUTHORIZATION, header)
                            .body(upload.bytes)
                            .send()
                            .await
                            .map_err(|_| SocialError::MediaUploadUncertain)?;
                        check_upload_response(response, signer.account, hash, size, mime_type).await
                    })
                    .await
            },
        )
        .await
        .map_err(|error| match error {
            SocialError::Cancelled | SocialError::Deadline
                if dispatched.load(Ordering::Acquire) =>
            {
                SocialError::MediaUploadUncertain
            }
            error => error,
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use nostr::prelude::{EventBuilder, FinalizeEvent, Keys};
    use rstest::rstest;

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
        assert_eq!(entries[0].sha256, Some(hash.to_string()));
        assert_eq!(
            (entries[0].width, entries[0].height, entries[0].size),
            (Some(10), Some(20), Some(5))
        );
        assert_eq!(entries[0].alt.as_deref(), Some("With spaces"));
        assert_eq!(entries[0].fallbacks, ["https://mirror.example.net/a.png"]);
    }

    #[test]
    fn blossom_upload_auth_binds_verb_domain_blob_and_expiration() {
        let account = Keys::generate().public_key();
        let hash = sha256::Hash::hash(b"my public photo");
        let server = canonical_server("https://blossom.example.org").unwrap();
        let event = upload_authorization(account, &server, hash);
        let scope: Vec<_> = event.tags.iter().map(Tag::as_slice).collect();
        assert_eq!(event.kind, Kind::BlossomAuth);
        assert_eq!(event.pubkey, account);
        assert!(scope.contains(&&["server".to_owned(), "blossom.example.org".to_owned()][..]));
        assert!(scope.contains(&&["t".to_owned(), "upload".to_owned()][..]));
        assert!(scope.contains(&&["x".to_owned(), hash.to_string()][..]));
        let expiration = scope
            .iter()
            .find(|fields| fields[0] == "expiration")
            .unwrap()[1]
            .parse::<u64>()
            .unwrap();
        assert_eq!(expiration - event.created_at.as_secs(), 91);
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

    #[tokio::test]
    async fn an_unverified_download_never_gets_a_readable_lease() {
        let make_response = || {
            let http = tokio_tungstenite::tungstenite::http::Response::builder()
                .header("Content-Type", "image/png")
                .body(b"sample".as_slice())
                .unwrap();
            Response::from(http)
        };
        let staging = tempfile::tempdir().unwrap();
        assert!(matches!(
            save_download(
                staging.path(),
                make_response(),
                Some(sha256::Hash::hash(b"other")),
                None
            )
            .await,
            Err(SocialError::MediaIntegrity)
        ));
        assert_eq!(std::fs::read_dir(staging.path()).unwrap().count(), 0);
        let hash = sha256::Hash::hash(b"sample");
        let (path, size, mime_type, actual) =
            save_download(staging.path(), make_response(), Some(hash), Some(6))
                .await
                .unwrap();
        assert_eq!((size, mime_type.as_str(), actual), (6, "image/png", hash));
        assert_eq!(std::fs::read(&path).unwrap(), b"sample");
        drop(path);
        assert_eq!(std::fs::read_dir(staging.path()).unwrap().count(), 0);
    }

    #[tokio::test]
    async fn upload_timeout_and_unverified_success_leave_outcome_uncertain() {
        let author = Keys::generate().public_key();
        let hash = sha256::Hash::hash(b"sample");
        let check = |status, body| {
            let http = tokio_tungstenite::tungstenite::http::Response::builder()
                .status(status)
                .body(body)
                .unwrap();
            check_upload_response(
                Response::from(http),
                author,
                hash,
                6,
                "image/png".to_owned(),
            )
        };
        let descriptor = serde_json::json!({
            "url": format!("https://example.org/{hash}.png"),
            "sha256": hash.to_string(),
            "size": 6,
            "type": "image/png",
            "uploaded": 1772019044,
        })
        .to_string();
        assert!(matches!(
            check(StatusCode::REQUEST_TIMEOUT, String::new()).await,
            Err(SocialError::MediaUploadUncertain)
        ));
        assert!(matches!(
            check(StatusCode::UNAUTHORIZED, String::new()).await,
            Err(SocialError::MediaTransfer)
        ));
        assert!(matches!(
            check(
                StatusCode::CREATED,
                descriptor.replace("example.org", "127.0.0.1")
            )
            .await,
            Err(SocialError::MediaUploadUncertain)
        ));
        let confirmed = check(StatusCode::CREATED, descriptor).await.unwrap();
        assert_eq!(confirmed.sha256, Some(hash.to_string()));
        assert_eq!(confirmed.size, Some(6));
    }
}
