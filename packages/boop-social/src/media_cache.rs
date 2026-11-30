use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Duration;

use nostr::prelude::{Event, Filter, Kind, Tag};
use rusqlite::{Connection, OptionalExtension};
use tokio_util::sync::CancellationToken;

use crate::storage::{AccountStore, private_error};
use crate::{SocialCancellation, SocialError, SocialSession};

pub(crate) const DIRECTORY: &str = "public-media-cache";
const TTL: i64 = 30 * 60;
const SWEEP_PERIOD: Duration = Duration::from_secs(5 * 60);
const MAX_BYTES: i64 = 512 * 1024 * 1024;
const MAX_FILES: i64 = 256;

pub(crate) struct CachedMedia {
    pub(crate) size: u64,
    pub(crate) mime: String,
    pub(crate) sha256: String,
}

pub(crate) struct CacheLease {
    pub(crate) path: PathBuf,
    pub(crate) token: Arc<()>,
}

fn in_use(store: &AccountStore, key: &str) -> bool {
    store
        .media_leases
        .get(key)
        .is_some_and(|lease| lease.strong_count() > 0)
}

fn lease(store: &mut AccountStore, key: &str, path: PathBuf) -> CacheLease {
    store
        .media_leases
        .retain(|_, lease| lease.strong_count() > 0);
    let token = store
        .media_leases
        .get(key)
        .and_then(std::sync::Weak::upgrade)
        .unwrap_or_else(|| {
            let token = Arc::new(());
            store
                .media_leases
                .insert(key.to_owned(), Arc::downgrade(&token));
            token
        });
    CacheLease { path, token }
}

pub(crate) fn migrate(db: &Connection) -> Result<(), SocialError> {
    db.execute_batch(
        "CREATE TABLE IF NOT EXISTS public_media_cache (
            key TEXT PRIMARY KEY, post TEXT NOT NULL, address TEXT,
            size INTEGER NOT NULL, mime TEXT NOT NULL, sha256 TEXT NOT NULL,
            used INTEGER NOT NULL, bookmarked INTEGER NOT NULL DEFAULT 0
        ) WITHOUT ROWID;",
    )
    .map_err(private_error)
}

pub(crate) fn recover(directory: &Path, db: &Connection) -> Result<(), SocialError> {
    let root = directory.join(DIRECTORY);
    if !root.exists() {
        db.execute("DELETE FROM public_media_cache", [])
            .map_err(private_error)?;
    }
    crate::storage::ensure_directory(&root)?;
    for file in std::fs::read_dir(root).map_err(|_| SocialError::Filesystem)? {
        let file = file.map_err(|_| SocialError::Filesystem)?;
        let name = file.file_name();
        let name = name.to_str().unwrap_or_default();
        let indexed = db
            .query_row(
                "SELECT 1 FROM public_media_cache WHERE key=?1",
                [name],
                |_| Ok(()),
            )
            .optional()
            .map_err(private_error)?
            .is_some();
        if !indexed {
            std::fs::remove_file(file.path()).map_err(|_| SocialError::Filesystem)?;
        }
    }
    Ok(())
}

fn path(store: &AccountStore, key: &str) -> Result<PathBuf, SocialError> {
    if key.len() != 64 || !key.bytes().all(|byte| byte.is_ascii_hexdigit()) {
        return Err(SocialError::PrivateStorage);
    }
    Ok(store.directory.join(DIRECTORY).join(key))
}

pub(crate) fn remove(store: &AccountStore, key: &str) -> Result<(), SocialError> {
    if in_use(store, key) {
        store
            .private
            .execute(
                "UPDATE public_media_cache SET used=-1,bookmarked=0 WHERE key=?1",
                [key],
            )
            .map_err(private_error)?;
        return Ok(());
    }
    match std::fs::remove_file(path(store, key)?) {
        Ok(()) => {}
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
        Err(_) => return Err(SocialError::Filesystem),
    }
    store
        .private
        .execute("DELETE FROM public_media_cache WHERE key=?1", [key])
        .map_err(private_error)?;
    Ok(())
}

pub(crate) fn clear(store: &AccountStore) -> Result<(), SocialError> {
    let mut statement = store
        .private
        .prepare("SELECT key FROM public_media_cache")
        .map_err(private_error)?;
    let keys = statement
        .query_map([], |row| row.get::<_, String>(0))
        .map_err(private_error)?
        .collect::<Result<Vec<_>, _>>()
        .map_err(private_error)?;
    drop(statement);
    for key in keys {
        remove(store, &key)?;
    }
    Ok(())
}

pub(crate) fn acquire(
    store: &mut AccountStore,
    key: &str,
    max_bytes: u64,
) -> Result<Option<(CacheLease, CachedMedia)>, SocialError> {
    let now = crate::time::now().as_second();
    let entry = store
        .private
        .query_row(
            "SELECT size,mime,sha256 FROM public_media_cache
         WHERE key=?1 AND used>=0 AND (used>?2 OR bookmarked=1)",
            (key, now.saturating_sub(TTL)),
            |row| {
                Ok(CachedMedia {
                    size: row
                        .get::<_, i64>(0)?
                        .try_into()
                        .map_err(|_| rusqlite::Error::InvalidQuery)?,
                    mime: row.get(1)?,
                    sha256: row.get(2)?,
                })
            },
        )
        .optional()
        .map_err(private_error)?;
    let Some(entry) = entry else { return Ok(None) };
    if entry.size > max_bytes {
        return Err(SocialError::MediaTooLarge);
    }
    let source = path(store, key)?;
    if !std::fs::symlink_metadata(&source)
        .is_ok_and(|metadata| metadata.is_file() && metadata.len() == entry.size)
    {
        remove(store, key)?;
        return Ok(None);
    }
    store
        .private
        .execute(
            "UPDATE public_media_cache SET used=?2 WHERE key=?1",
            (key, now),
        )
        .map_err(private_error)?;
    Ok(Some((lease(store, key, source), entry)))
}

pub(crate) fn insert(
    store: &mut AccountStore,
    key: &str,
    post: &nostr::prelude::EventId,
    source: &Path,
    media: &CachedMedia,
) -> Result<Option<CacheLease>, SocialError> {
    let size = i64::try_from(media.size).map_err(|_| SocialError::MediaTooLarge)?;
    let destination = path(store, key)?;
    let now = crate::time::now().as_second();
    if in_use(store, key)
        || destination.is_file()
            && store
                .private
                .query_row(
                    "SELECT EXISTS(SELECT 1 FROM public_media_cache
                 WHERE key=?1 AND (used>?2 OR bookmarked=1))",
                    (key, now.saturating_sub(TTL)),
                    |row| row.get::<_, bool>(0),
                )
                .map_err(private_error)?
    {
        return Ok(None);
    }
    let mut totals: (i64, i64) = store
        .private
        .query_row(
            "SELECT COUNT(*),COALESCE(SUM(size),0) FROM public_media_cache WHERE key<>?1",
            [key],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .map_err(private_error)?;
    while totals.0 >= MAX_FILES || totals.1 + size > MAX_BYTES {
        let victim = {
            let mut statement = store.private.prepare(
                "SELECT key,size FROM public_media_cache WHERE key<>?1 AND bookmarked=0 ORDER BY used,key",
            ).map_err(private_error)?;
            let rows = statement
                .query_map([key], |row| {
                    Ok((row.get::<_, String>(0)?, row.get::<_, i64>(1)?))
                })
                .map_err(private_error)?;
            let mut victim = None;
            for row in rows {
                let row = row.map_err(private_error)?;
                if !in_use(store, &row.0) {
                    victim = Some(row);
                    break;
                }
            }
            victim
        };
        let Some((victim, size)) = victim else {
            return Ok(None);
        };
        remove(store, &victim)?;
        totals.0 -= 1;
        totals.1 -= size;
    }
    let address = store
        .public()?
        .typed_event(*post)?
        .as_ref()
        .and_then(crate::protocol::coordinate);
    remove(store, key)?;
    store
        .private
        .execute(
            "INSERT INTO public_media_cache(key,post,address,size,mime,sha256,used)
         VALUES (?1,?2,?3,?4,?5,?6,?7)",
            (
                key,
                post.to_hex(),
                address.map(|value| value.to_string()),
                size,
                &media.mime,
                &media.sha256,
                now,
            ),
        )
        .map_err(private_error)?;
    if std::fs::rename(source, &destination).is_err() {
        remove(store, key)?;
        return Err(SocialError::Filesystem);
    }
    Ok(Some(lease(store, key, destination)))
}

pub(crate) async fn maintain(session: Arc<SocialSession>, stop: CancellationToken) {
    let mut interval = tokio::time::interval(SWEEP_PERIOD);
    interval.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
    loop {
        tokio::select! {
            biased;
            _ = stop.cancelled() => break,
            _ = interval.tick() => {}
        }
        let work = session
            .clone()
            .run(SocialCancellation::new(), |session, op, _| async move {
                let heads = session
                    .with_store(&op, |store| {
                        let any: bool = store
                            .private
                            .query_row(
                                "SELECT EXISTS(SELECT 1 FROM public_media_cache)",
                                [],
                                |row| row.get(0),
                            )
                            .map_err(private_error)?;
                        if any {
                            bookmark_heads(store)
                        } else {
                            Ok(Vec::new())
                        }
                    })
                    .await?;
                let signer = session.account_signer()?;
                let mut ids = HashSet::new();
                let mut addresses = HashSet::new();
                for event in heads {
                    op.check()?;
                    let private = match op.wait(crate::lists::decrypt(&signer, &event)).await {
                        Ok(tags) => tags,
                        Err(SocialError::InvalidEvent) => Vec::new(),
                        Err(error) => return Err(error),
                    };
                    for tag in event.tags.iter().chain(private.iter()) {
                        bookmark_reference(tag, &mut ids, &mut addresses);
                    }
                }
                session
                    .with_store(&op, |store| reap(store, &ids, &addresses))
                    .await
            });
        tokio::select! {
            biased;
            _ = stop.cancelled() => break,
            _ = work => {}
        }
    }
}

fn bookmark_heads(store: &AccountStore) -> Result<Vec<Event>, SocialError> {
    let read = store.read_view()?;
    let kinds = [Kind::from(10003), Kind::from(30003)];
    let (events, _) = read.read_related(&[Filter::new().author(store.viewer).kinds(kinds)], 512)?;
    let mut heads = HashMap::new();
    for (event, withdrawn) in events.into_iter().map(|event| (event, false)).chain(
        crate::lists::retained_heads(&store.private, store.viewer, kinds[0])?
            .into_iter()
            .chain(crate::lists::retained_heads(
                &store.private,
                store.viewer,
                kinds[1],
            )?),
    ) {
        if let Some(address) = crate::protocol::coordinate(&event)
            && heads.get(&address).is_none_or(|(head, _): &(Event, bool)| {
                event.id == head.id || crate::protocol::wins(&event, head)
            })
        {
            heads.insert(address, (event, withdrawn));
        }
    }
    let withdrawn =
        read.withdrawals(&heads.values().map(|(event, _)| event).collect::<Vec<_>>())?;
    Ok(heads
        .into_values()
        .filter_map(|(event, deleted)| {
            (!deleted && !event.is_expired() && !withdrawn.contains(&event.id)).then_some(event)
        })
        .collect())
}

fn bookmark_reference(tag: &Tag, ids: &mut HashSet<String>, addresses: &mut HashSet<String>) {
    match tag.as_slice() {
        [name, value, ..] if name == "e" => {
            if let Ok(id) = nostr::prelude::EventId::from_hex(value) {
                ids.insert(id.to_hex());
            }
        }
        [name, value, ..] if name == "a" => {
            if let Ok(address) = nostr::prelude::Coordinate::parse(value) {
                addresses.insert(address.to_string());
            }
        }
        _ => {}
    }
}

fn reap(
    store: &AccountStore,
    ids: &HashSet<String>,
    addresses: &HashSet<String>,
) -> Result<(), SocialError> {
    let now = crate::time::now().as_second();
    let mut statement = store
        .private
        .prepare("SELECT key,post,address,used FROM public_media_cache")
        .map_err(private_error)?;
    let entries = statement
        .query_map([], |row| {
            Ok((
                row.get::<_, String>(0)?,
                row.get::<_, String>(1)?,
                row.get::<_, Option<String>>(2)?,
                row.get::<_, i64>(3)?,
            ))
        })
        .map_err(private_error)?
        .collect::<Result<Vec<_>, _>>()
        .map_err(private_error)?;
    drop(statement);
    for (key, post, address, used) in entries {
        let bookmarked =
            ids.contains(&post) || address.is_some_and(|address| addresses.contains(&address));
        if used < 0 || (!bookmarked && now.saturating_sub(used) >= TTL) {
            remove(store, &key)?;
        } else {
            store
                .private
                .execute(
                    "UPDATE public_media_cache SET bookmarked=?2 WHERE key=?1 AND bookmarked<>?2",
                    (&key, bookmarked),
                )
                .map_err(private_error)?;
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use nostr::prelude::{EventId, Keys};
    use zeroize::Zeroizing;

    #[test]
    fn expired_bookmarks_survive_reopening_and_leases_survive_expiry() {
        let root = tempfile::tempdir().unwrap();
        let viewer = Keys::generate().public_key().to_hex();
        let open =
            || AccountStore::open(root.path(), &viewer, Zeroizing::new(vec![42; 32]), 16).unwrap();
        let mut store = open();
        let post = EventId::from_byte_array([1; 32]);
        let bookmark = EventId::from_byte_array([2; 32]);
        let first = "1".repeat(64);
        let saved = "2".repeat(64);
        let source = root.path().join("image");
        std::fs::write(&source, b"image bytes").unwrap();
        let media = CachedMedia {
            size: 11,
            mime: "image/png".into(),
            sha256: "c".repeat(64),
        };
        drop(insert(&mut store, &first, &post, &source, &media).unwrap());
        std::fs::write(&source, b"image bytes").unwrap();
        drop(insert(&mut store, &saved, &bookmark, &source, &media).unwrap());
        let (opened, cached) = acquire(&mut store, &first, 12).unwrap().unwrap();
        assert_eq!(cached.mime, "image/png");
        store
            .private
            .execute(
                "UPDATE public_media_cache SET used=?1",
                [crate::time::now().as_second() - TTL],
            )
            .unwrap();
        assert!(acquire(&mut store, &first, 12).unwrap().is_none());
        let bookmark_ids = HashSet::from([bookmark.to_hex()]);
        reap(&store, &bookmark_ids, &HashSet::new()).unwrap();
        assert_eq!(std::fs::read(&opened.path).unwrap(), b"image bytes");
        drop(opened);
        reap(&store, &bookmark_ids, &HashSet::new()).unwrap();
        assert!(!path(&store, &first).unwrap().exists());
        drop(store);

        let mut store = open();
        let (reopened, _) = acquire(&mut store, &saved, 12).unwrap().unwrap();
        assert_eq!(std::fs::read(&reopened.path).unwrap(), b"image bytes");
        store
            .private
            .execute("UPDATE public_media_cache SET used=0", [])
            .unwrap();
        reap(&store, &HashSet::new(), &HashSet::new()).unwrap();
        assert_eq!(std::fs::read(&reopened.path).unwrap(), b"image bytes");
        drop(reopened);
        reap(&store, &HashSet::new(), &HashSet::new()).unwrap();
        assert!(!path(&store, &saved).unwrap().exists());
    }
}
