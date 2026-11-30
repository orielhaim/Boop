use std::collections::BTreeMap;
use std::sync::Arc;

use base64::{Engine, engine::general_purpose::STANDARD};
use bitcoin_hashes::sha256;
use nostr::nips::nip51::Nip51Tag;
use nostr::prelude::{
    Coordinate, Event, EventId, Filter, Kind, PublicKey, Tag, Timestamp, UnsignedEvent,
};
use rusqlite::{Connection, OptionalExtension};
use zeroize::Zeroizing;

use crate::host::{AccountSigner, parse_account};
use crate::{
    IdentityBase, IdentityKind, IdentityMutationOutcome, SocialCancellation, SocialError,
    SocialSession,
};

const MAX_WITHDRAWAL_BYTES: i64 = 2 * 1024 * 1024;

#[derive(Clone, Copy, Debug, PartialEq, Eq, uniffi::Enum, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ListKind {
    Mutes,
    Pins,
    Bookmarks,
    Interests,
    FollowSet,
    BookmarkSet,
    ArticleSet,
    VideoSet,
    PictureSet,
    KindMuteSet,
    InterestSet,
    StarterPack,
    MediaStarterPack,
}

impl ListKind {
    fn kind(self) -> Kind {
        Kind::from(match self {
            Self::Mutes => 10000,
            Self::Pins => 10001,
            Self::Bookmarks => 10003,
            Self::Interests => 10015,
            Self::FollowSet => 30000,
            Self::BookmarkSet => 30003,
            Self::ArticleSet => 30004,
            Self::VideoSet => 30005,
            Self::PictureSet => 30006,
            Self::KindMuteSet => 30007,
            Self::InterestSet => 30015,
            Self::StarterPack => 39089,
            Self::MediaStarterPack => 39092,
        })
    }
}

pub(crate) fn is_list(kind: Kind) -> bool {
    matches!(
        kind.as_u16(),
        10000
            | 10001
            | 10003
            | 10015
            | 30000
            | 30003
            | 30004
            | 30005
            | 30006
            | 30007
            | 30015
            | 39089
            | 39092
    )
}

pub(crate) fn migrate(db: &Connection) -> Result<(), SocialError> {
    db.execute_batch(
        "CREATE TABLE private_list_heads (
        coordinate TEXT PRIMARY KEY, id TEXT NOT NULL, created_at INTEGER NOT NULL,
        event TEXT NOT NULL, withdrawn INTEGER NOT NULL DEFAULT 0
    ) WITHOUT ROWID;
         CREATE TABLE own_withdrawals (
            target TEXT PRIMARY KEY, through INTEGER NOT NULL
        ) WITHOUT ROWID;",
    )
    .map_err(crate::storage::private_error)
}

pub(crate) fn own_withdrawals(
    db: &Connection,
    viewer: PublicKey,
    targets: &[&Event],
) -> Result<std::collections::HashSet<EventId>, SocialError> {
    let mut withdrawn = std::collections::HashSet::new();
    let mut own_targets = targets
        .iter()
        .filter(|event| event.pubkey == viewer && event.kind != Kind::EventDeletion)
        .peekable();
    if own_targets.peek().is_none() {
        return Ok(withdrawn);
    }
    let mut statement = db
        .prepare_cached("SELECT through FROM own_withdrawals WHERE target=?1")
        .map_err(crate::storage::private_error)?;
    for event in own_targets {
        for target in crate::protocol::WithdrawalTarget::for_event(event) {
            let through: Option<i64> = statement
                .query_row([target.key()], |row| row.get(0))
                .optional()
                .map_err(crate::storage::private_error)?;
            if through.is_some_and(|through| {
                target.applies_through(Timestamp::from_secs(through as u64), event.created_at)
            }) {
                withdrawn.insert(event.id);
                break;
            }
        }
    }
    Ok(withdrawn)
}

pub(crate) fn retained_head(
    db: &Connection,
    address: &Coordinate,
    cached: Option<Event>,
) -> Result<Option<Event>, SocialError> {
    Ok(select_retained_head(db, address, cached)?
        .and_then(|(event, withdrawn)| (!withdrawn).then_some(event)))
}

pub(crate) fn authoritative_head(
    db: &Connection,
    address: &Coordinate,
    cached: Option<Event>,
) -> Result<Option<Event>, SocialError> {
    let head = select_retained_head(db, address, cached)?.map(|(event, _)| event);
    if head.is_none() && address.kind.is_addressable() {
        let count: u32 = db
            .query_row(
                "SELECT count(*) FROM private_list_heads WHERE coordinate GLOB '3????:*'",
                [],
                |row| row.get(0),
            )
            .map_err(crate::storage::private_error)?;
        if count >= 256 {
            return Err(SocialError::IdentityUnavailable);
        }
    }
    Ok(head)
}

fn select_retained_head(
    db: &Connection,
    address: &Coordinate,
    cached: Option<Event>,
) -> Result<Option<(Event, bool)>, SocialError> {
    let retained: Option<(String, String, i64, bool)> = db
        .query_row(
            "SELECT event,id,created_at,withdrawn FROM private_list_heads WHERE coordinate=?1",
            [address.to_string()],
            |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?)),
        )
        .optional()
        .map_err(|_| SocialError::PrivateStorage)?;
    let head = if let Some((raw, id, created_at, withdrawn)) = retained {
        let stored = crate::protocol::admit(&raw)?;
        if crate::protocol::coordinate(&stored).as_ref() != Some(address)
            || stored.id.to_hex() != id
            || stored.created_at.as_secs() as i64 != created_at
        {
            return Err(SocialError::PrivateStorage);
        }
        match cached {
            Some(event) if crate::protocol::wins(&event, &stored) => Some((event, false)),
            _ => Some((stored, withdrawn)),
        }
    } else {
        cached.map(|event| (event, false))
    };
    head.map(|(event, withdrawn)| {
        let withdrawn =
            withdrawn || own_withdrawals(db, address.public_key, &[&event])?.contains(&event.id);
        Ok((event, withdrawn))
    })
    .transpose()
}

pub(crate) fn retained_heads(
    db: &Connection,
    owner: PublicKey,
    kind: Kind,
) -> Result<Vec<(Event, bool)>, SocialError> {
    let mut statement = db
        .prepare("SELECT coordinate FROM private_list_heads ORDER BY coordinate")
        .map_err(|_| SocialError::PrivateStorage)?;
    let coordinates = statement
        .query_map([], |row| row.get::<_, String>(0))
        .map_err(|_| SocialError::PrivateStorage)?
        .collect::<Result<Vec<_>, _>>()
        .map_err(|_| SocialError::PrivateStorage)?;
    coordinates
        .into_iter()
        .filter_map(|raw| match Coordinate::parse(&raw) {
            Ok(coordinate) if coordinate.public_key == owner && coordinate.kind == kind => {
                Some(select_retained_head(db, &coordinate, None))
            }
            Ok(_) => None,
            Err(_) => Some(Err(SocialError::PrivateStorage)),
        })
        .filter_map(|head| match head {
            Ok(Some(event)) => Some(Ok(event)),
            Ok(None) => None,
            Err(error) => Some(Err(error)),
        })
        .collect()
}

pub(crate) fn retain_identity_event(
    db: &Connection,
    viewer: PublicKey,
    event: &Event,
) -> Result<bool, SocialError> {
    if event.pubkey != viewer {
        return Ok(false);
    }
    if is_list(event.kind)
        && let Some(address) = crate::protocol::coordinate(event)
    {
        let changed = db.execute(
            "INSERT INTO private_list_heads(coordinate,id,created_at,event)
             SELECT ?1,?2,?3,?4 WHERE EXISTS(SELECT 1 FROM private_list_heads WHERE coordinate=?1)
                OR (?5 AND (SELECT COUNT(*) FROM private_list_heads WHERE coordinate GLOB '3????:*') < 256)
                OR ?6
             ON CONFLICT(coordinate) DO UPDATE SET id=excluded.id, created_at=excluded.created_at,
               event=excluded.event, withdrawn=0
             WHERE excluded.created_at>private_list_heads.created_at
                OR (excluded.created_at=private_list_heads.created_at AND excluded.id<private_list_heads.id)",
            (address.to_string(), event.id.to_hex(), event.created_at.as_secs() as i64,
                event.as_json(), !event.content.is_empty(), !event.kind.is_addressable()),
        ).map_err(crate::storage::private_error)?;
        return Ok(changed != 0);
    } else if event.kind == Kind::EventDeletion {
        let mut statement = db.prepare_cached(
            "INSERT INTO own_withdrawals(target,through) VALUES(?1,?2)
             ON CONFLICT(target) DO UPDATE SET through=excluded.through WHERE excluded.through>through",
        ).map_err(crate::storage::private_error)?;
        let mut changed = false;
        for target in event
            .tags
            .iter()
            .filter_map(|tag| crate::protocol::WithdrawalTarget::parse(tag, viewer))
        {
            changed |= statement
                .execute((target.key(), event.created_at.as_secs() as i64))
                .map_err(crate::storage::private_error)?
                != 0;
        }
        if changed {
            let bytes: i64 = db
                .query_row(
                    "SELECT coalesce(sum(length(CAST(target AS BLOB))+24),0) FROM own_withdrawals",
                    [],
                    |row| row.get(0),
                )
                .map_err(crate::storage::private_error)?;
            if bytes > MAX_WITHDRAWAL_BYTES {
                return Err(SocialError::PrivateStorageFull);
            }
        }
        return Ok(changed);
    }
    Ok(false)
}

#[derive(Clone, Debug, PartialEq, Eq, uniffi::Record, serde::Serialize, serde::Deserialize)]
pub struct ListAddress {
    pub kind: ListKind,
    pub identifier: Option<String>,
}

impl ListAddress {
    fn coordinate(&self, owner: PublicKey) -> Result<Coordinate, SocialError> {
        let kind = self.kind.kind();
        let identifier = self.identifier.as_deref().unwrap_or_default();
        if self.identifier.is_some() != kind.is_addressable()
            || (kind.is_addressable() && !safe_text(identifier, 180))
            || (self.kind == ListKind::KindMuteSet
                && identifier
                    .parse::<u16>()
                    .ok()
                    .is_none_or(|value| value.to_string() != identifier))
        {
            return Err(SocialError::InvalidConfiguration);
        }
        Ok(Coordinate::new(kind, owner).identifier(identifier))
    }
}

#[derive(Clone, Debug, PartialEq, Eq, uniffi::Enum, serde::Serialize, serde::Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum ListEntry {
    #[serde(rename = "public_key")]
    Author {
        #[serde(rename = "value")]
        public_key: String,
    },
    Event {
        #[serde(rename = "value")]
        event_id: String,
    },
    Address {
        #[serde(rename = "value")]
        coordinate: String,
    },
    Hashtag {
        #[serde(rename = "value")]
        hashtag: String,
    },
    Word {
        #[serde(rename = "value")]
        word: String,
    },
}

impl ListEntry {
    pub(crate) fn tag(&self, kind: ListKind) -> Result<Tag, SocialError> {
        use ListKind::*;
        let tag = match self {
            Self::Author { public_key }
                if matches!(
                    kind,
                    Mutes | FollowSet | KindMuteSet | StarterPack | MediaStarterPack
                ) =>
            {
                Nip51Tag::PublicKey(parse_account(public_key)?).into()
            }
            Self::Event { event_id }
                if matches!(
                    kind,
                    Mutes | Pins | Bookmarks | BookmarkSet | ArticleSet | VideoSet | PictureSet
                ) =>
            {
                Nip51Tag::Event(EventId::from_hex(event_id).map_err(|_| SocialError::InvalidEvent)?)
                    .into()
            }
            Self::Address { coordinate }
                if matches!(
                    kind,
                    Bookmarks | BookmarkSet | ArticleSet | VideoSet | PictureSet
                ) =>
            {
                let coordinate =
                    Coordinate::parse(coordinate).map_err(|_| SocialError::InvalidEvent)?;
                if !coordinate.kind.is_addressable() || !safe_text(&coordinate.identifier, 180) {
                    return Err(SocialError::InvalidEvent);
                }
                coordinate
                    .public_key
                    .xonly()
                    .map_err(|_| SocialError::InvalidEvent)?;
                Tag::parse(["a".to_owned(), coordinate.to_string()])
                    .map_err(|_| SocialError::InvalidEvent)?
            }
            Self::Hashtag { hashtag } if matches!(kind, Mutes | Interests | InterestSet) => {
                let value =
                    crate::content::normalize_hashtag(hashtag).ok_or(SocialError::InvalidEvent)?;
                Nip51Tag::Hashtag(value).into()
            }
            Self::Word { word } if kind == Mutes => {
                let value = normalize_mute_word(word).ok_or(SocialError::InvalidEvent)?;
                Nip51Tag::Word(value).into()
            }
            _ => return Err(SocialError::InvalidEvent),
        };
        Ok(tag)
    }

    pub(crate) fn from_tag(tag: &Tag, kind: ListKind) -> Option<Self> {
        let [name, value, ..] = tag.as_slice() else {
            return None;
        };
        let value = value.clone();
        let entry = match name.as_str() {
            "p" => Self::Author {
                public_key: parse_account(&value.to_ascii_lowercase()).ok()?.to_hex(),
            },
            "e" => Self::Event { event_id: value },
            "a" => Self::Address { coordinate: value },
            "t" => Self::Hashtag { hashtag: value },
            "word" => Self::Word { word: value },
            _ => return None,
        };
        let normalized = entry.tag(kind).ok()?;
        let value = normalized.content()?.to_owned();
        Some(match entry {
            Self::Author { .. } => Self::Author { public_key: value },
            Self::Event { .. } => Self::Event { event_id: value },
            Self::Address { .. } => Self::Address { coordinate: value },
            Self::Hashtag { .. } => Self::Hashtag { hashtag: value },
            Self::Word { .. } => Self::Word { word: value },
        })
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, uniffi::Enum, serde::Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ListPrivacy {
    Public,
    Private,
}

#[derive(Clone, Debug, PartialEq, Eq, uniffi::Enum, serde::Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum ListChange {
    #[serde(rename = "entry")]
    SetEntry {
        privacy: ListPrivacy,
        entry: ListEntry,
        present: bool,
    },
    #[serde(rename = "metadata")]
    SetTitle { title: Option<String> },
}

#[derive(uniffi::Record, serde::Serialize)]
pub struct SocialList {
    pub event_id: String,
    pub owner: String,
    pub address: ListAddress,
    pub title: Option<String>,
    pub public_entries: Vec<ListEntry>,
    pub private_entries: Option<Vec<ListEntry>>,
}

#[derive(uniffi::Record)]
pub struct SocialListSummary {
    pub event_id: String,
    pub address: ListAddress,
    pub title: Option<String>,
}

#[derive(uniffi::Record)]
pub struct SocialListInventory {
    pub lists: Vec<SocialListSummary>,
    pub scan_limited: bool,
}

#[derive(serde::Serialize)]
pub(crate) struct BrowsingLists {
    lists: Vec<BrowsingList>,
    limited: bool,
}

#[derive(serde::Serialize)]
struct BrowsingList {
    id: String,
    owner: String,
    title: Option<String>,
    identifier: String,
    coordinate: String,
    kind: &'static str,
}

impl SocialSession {
    pub(crate) async fn browsing_lists(
        self: Arc<Self>,
        refresh: bool,
        cancellation: Arc<SocialCancellation>,
    ) -> Result<BrowsingLists, SocialError> {
        let owner = self.account();
        let bookmarks = self
            .clone()
            .list_inventory(
                owner.clone(),
                ListKind::BookmarkSet,
                32,
                cancellation.clone(),
            )
            .await?;
        let viewer = parse_account(&owner)?;
        self.run(cancellation, move |session, op, network| async move {
            session.ensure_blocks(&op).await?;
            let follow_set = Filter::new().kind(ListKind::FollowSet.kind());
            let mut limited = !refresh || bookmarks.scan_limited;
            if refresh {
                let targets = session
                    .with_store(&op, |store| {
                        let routing = crate::routing::Routing::load(store, &[])?;
                        Ok(routing
                            .configured()
                            .iter()
                            .filter(|relay| relay.read)
                            .map(|relay| relay.url.clone())
                            .collect::<Vec<_>>())
                    })
                    .await?;
                let coverage = crate::sync::read_interactive(
                    &session,
                    &network,
                    targets.iter().cloned(),
                    &[follow_set.clone().limit(96)],
                    &op,
                )
                .await;
                limited |= coverage.is_empty()
                    || coverage.len() != targets.len()
                    || coverage
                        .iter()
                        .any(|scope| scope.state != crate::CoverageState::Complete);
            }
            session
                .with_store(&op, |store| {
                    if !store.moderation.ready() {
                        return Err(SocialError::ModerationUnavailable);
                    }
                    let read = store.read_view()?;
                    let (events, scan_limited) = read.read_related(&[follow_set], 256)?;
                    let mut heads = BTreeMap::<Coordinate, Event>::new();
                    for event in events {
                        op.check()?;
                        if store.moderation.author_muted(event.pubkey)
                            || store
                                .moderation
                                .blocks
                                .as_ref()
                                .is_some_and(|keys| keys.contains(&event.pubkey))
                        {
                            continue;
                        }
                        if let Some(coordinate) = crate::protocol::coordinate(&event)
                            && safe_text(&coordinate.identifier, 180)
                            && heads
                                .get(&coordinate)
                                .is_none_or(|current| crate::protocol::wins(&event, current))
                        {
                            heads.insert(coordinate, event);
                        }
                    }
                    let withdrawn = read.withdrawals(&heads.values().collect::<Vec<_>>())?;
                    let mut public: Vec<_> = heads
                        .into_iter()
                        .filter(|(_, event)| !event.is_expired() && !withdrawn.contains(&event.id))
                        .collect();
                    public.sort_unstable_by_key(|(_, event)| {
                        (std::cmp::Reverse(event.created_at), event.id)
                    });
                    limited |= scan_limited || public.len() > 48;
                    let mut lists = Vec::new();
                    for list in bookmarks.lists {
                        let coordinate = list.address.coordinate(viewer)?;
                        lists.push(BrowsingList {
                            id: list.event_id,
                            owner: owner.clone(),
                            title: list.title,
                            coordinate: coordinate.to_string(),
                            identifier: coordinate.identifier,
                            kind: "bookmark_set",
                        });
                    }
                    lists.extend(public.into_iter().take(48).map(|(coordinate, event)| {
                        BrowsingList {
                            id: event.id.to_hex(),
                            owner: event.pubkey.to_hex(),
                            title: title(&event),
                            coordinate: coordinate.to_string(),
                            identifier: coordinate.identifier,
                            kind: "follow_set",
                        }
                    }));
                    Ok(BrowsingLists { lists, limited })
                })
                .await
        })
        .await
    }
}

#[derive(Default)]
pub(crate) struct ListCache(pub(crate) BTreeMap<Coordinate, (EventId, Vec<Tag>)>);

impl ListCache {
    pub(crate) fn tags(&self, coordinate: &Coordinate, revision: EventId) -> Option<&[Tag]> {
        let (id, tags) = self.0.get(coordinate)?;
        (*id == revision).then_some(tags)
    }

    pub(crate) fn insert(&mut self, coordinate: Coordinate, event: EventId, tags: Vec<Tag>) {
        if self.0.len() >= 32 && !self.0.contains_key(&coordinate) {
            let evict = self
                .0
                .keys()
                .find(|key| key.kind != Kind::MuteList)
                .cloned();
            if let Some(evict) = evict {
                self.0.remove(&evict);
            }
        }
        self.0.insert(coordinate, (event, tags));
    }
}

pub(crate) fn safe_text(text: &str, max: usize) -> bool {
    !text.is_empty()
        && text.len() <= max
        && !text.chars().any(char::is_control)
        && !crate::content::contains_secret_identifier(text)
}

pub(crate) fn normalize_mute_word(word: &str) -> Option<String> {
    let value = crate::content::unicode_fold(word.trim()).trim().to_owned();
    safe_text(&value, 180).then_some(value)
}

fn mutation_request(
    coordinate: &Coordinate,
    base: &IdentityBase,
    change: &ListChange,
    kind: ListKind,
) -> String {
    match (change, kind) {
        (
            ListChange::SetEntry {
                privacy,
                entry,
                present,
            },
            ListKind::Mutes,
        ) => format!(
            "host-mute-list:{}",
            sha256::Hash::hash(format!("{base:?}:{entry:?}:{privacy:?}:{present}").as_bytes())
        ),
        _ => format!(
            "list:{}",
            sha256::Hash::hash(format!("{coordinate}:{base:?}:{change:?}").as_bytes())
        ),
    }
}

pub(crate) fn encrypted_payload(data: &str, legacy: bool) -> bool {
    if data.is_empty() {
        return true;
    }
    if data.len() > crate::config::MAX_EVENT_BYTES {
        return false;
    }
    if legacy && let Some((ciphertext, iv)) = data.split_once("?iv=") {
        return STANDARD.decode(iv).is_ok_and(|iv| iv.len() == 16)
            && STANDARD
                .decode(ciphertext)
                .is_ok_and(|bytes| !bytes.is_empty() && bytes.len() % 16 == 0);
    }
    STANDARD
        .decode(data)
        .is_ok_and(|bytes| bytes.len() >= 99 && bytes[0] == 2)
}

pub(crate) async fn decrypt(
    signer: &AccountSigner,
    event: &Event,
) -> Result<Vec<Tag>, SocialError> {
    if event.content.is_empty() {
        return Ok(Vec::new());
    }
    if event.pubkey != signer.account || !is_list(event.kind) {
        return Err(SocialError::Unauthorized);
    }
    if !encrypted_payload(&event.content, true) {
        return Err(SocialError::InvalidEvent);
    }
    let payload = Zeroizing::new(signer.transform_list(false, event.content.clone()).await?);
    if payload.len() > crate::config::MAX_EVENT_BYTES {
        return Err(SocialError::InvalidEvent);
    }
    let tags: Vec<Tag> = serde_json::from_str(&payload).map_err(|_| SocialError::InvalidEvent)?;
    if tags.len() > 512
        || tags.iter().any(|tag| {
            tag.len() > 16
                || tag
                    .as_slice()
                    .iter()
                    .any(|value| value.len() > 4096 || value.contains('\0'))
        })
    {
        return Err(SocialError::InvalidEvent);
    }
    Ok(tags)
}

fn title(event: &Event) -> Option<String> {
    event
        .tags
        .iter()
        .find(|tag| tag.kind() == "title")
        .and_then(Tag::content)
        .filter(|title| safe_text(title, 512))
        .map(str::to_owned)
}

impl SocialSession {
    pub(crate) async fn load_private_list(
        &self,
        coordinate: &Coordinate,
        op: &crate::runtime::Operation,
    ) -> Result<(), SocialError> {
        let signer = self.account_signer()?;
        if coordinate.public_key != signer.account {
            return Err(SocialError::Unauthorized);
        }
        let head = self
            .with_store(op, |store| {
                let head = visible_private_head(store, coordinate)?;
                let revision = head.as_ref().map(|head| head.id);
                let cached = store.lists.0.get(coordinate).map(|(id, _)| *id);
                if revision == cached {
                    return Ok(None);
                }
                if store.lists.0.remove(coordinate).is_some() {
                    store.notify_views();
                }
                Ok(head)
            })
            .await?;
        let Some(head) = head else { return Ok(()) };
        let tags = op.wait(decrypt(&signer, &head)).await?;
        self.with_store(op, |store| {
            if visible_private_head(store, coordinate)?.is_none_or(|current| current.id != head.id)
            {
                return Err(SocialError::IdentityUnavailable);
            }
            store.lists.insert(coordinate.clone(), head.id, tags);
            store.notify_views();
            Ok(())
        })
        .await
    }
}

pub(crate) fn visible_private_head(
    store: &crate::storage::AccountStore,
    coordinate: &Coordinate,
) -> Result<Option<Event>, SocialError> {
    let read = store.read_view()?;
    match read.private_list_head(coordinate)? {
        Some(head) if !head.is_expired() && read.withdrawals(&[&head])?.is_empty() => {
            Ok(Some(head))
        }
        _ => Ok(None),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use nostr::prelude::{Keys, Timestamp};

    #[test]
    fn retained_head_rejects_database_metadata_that_disagrees_with_event() {
        let db = Connection::open_in_memory().unwrap();
        migrate(&db).unwrap();
        let keys = Keys::generate();
        let address = Coordinate::new(Kind::MuteList, keys.public_key());
        let mut unsigned = UnsignedEvent::new(
            keys.public_key(),
            Timestamp::from_secs(1),
            Kind::MuteList,
            Vec::new(),
            STANDARD.encode([2u8; 99]),
        );
        unsigned.ensure_id();
        let id = unsigned.id();
        let event = unsigned.add_signature(keys.sign_schnorr(id)).unwrap();
        db.execute(
            "INSERT INTO private_list_heads(coordinate,id,created_at,event,withdrawn) VALUES(?1,?2,?3,?4,0)",
            (
                address.to_string(),
                EventId::from_byte_array([0; 32]).to_hex(),
                event.created_at.as_secs() as i64,
                event.as_json(),
            ),
        )
        .unwrap();

        assert!(matches!(
            retained_head(&db, &address, None),
            Err(SocialError::PrivateStorage)
        ));
    }

    #[test]
    fn hashtag_mute_normalizes_compatibility_prefix_after_case_folding() {
        let tag = ListEntry::Hashtag {
            hashtag: "＃Straße".to_owned(),
        }
        .tag(ListKind::Mutes)
        .unwrap();
        assert_eq!(tag.as_slice(), ["t", "strasse"]);
    }

    #[test]
    fn mute_words_trim_after_unicode_folding_and_keep_internal_spaces() {
        let tag = ListEntry::Word {
            word: "　Straße　 mute phrase　".to_owned(),
        }
        .tag(ListKind::Mutes)
        .unwrap();
        assert_eq!(tag.as_slice(), ["word", "strasse  mute phrase"]);
        assert_eq!(
            ListEntry::from_tag(&tag, ListKind::Mutes),
            Some(ListEntry::Word {
                word: "strasse  mute phrase".to_owned()
            })
        );
    }
}

#[uniffi::export]
impl SocialSession {
    pub async fn list_inventory(
        self: Arc<Self>,
        owner: String,
        kind: ListKind,
        limit: u32,
        cancellation: Arc<SocialCancellation>,
    ) -> Result<SocialListInventory, SocialError> {
        let owner = parse_account(&owner)?;
        if !(1..=100).contains(&limit) {
            return Err(SocialError::InvalidConfiguration);
        }
        self.run(cancellation, move |session, op, _| async move {
            session
                .with_store(&op, |store| {
                    let viewer = session.account_signer()?.account;
                    let public = store.public()?;
                    let read = crate::presentation::ReadView::new(
                        &public.db,
                        &store.private,
                        viewer,
                        false,
                    )?;
                    let filter = Filter::new().kind(kind.kind()).author(owner);
                    let (events, mut scan_limited) = read.read_related(&[filter], 512)?;
                    let mut heads = BTreeMap::<Coordinate, (Event, bool)>::new();
                    for event in events {
                        op.check()?;
                        if let Some(coordinate) = crate::protocol::coordinate(&event)
                            && heads
                                .get(&coordinate)
                                .is_none_or(|(current, _)| crate::protocol::wins(&event, current))
                        {
                            heads.insert(coordinate, (event, false));
                        }
                    }
                    if owner == viewer {
                        for (event, withdrawn) in
                            retained_heads(&store.private, owner, kind.kind())?
                        {
                            op.check()?;
                            let Some(coordinate) = crate::protocol::coordinate(&event) else {
                                return Err(SocialError::PrivateStorage);
                            };
                            if heads.get(&coordinate).is_none_or(|(current, _)| {
                                event.id == current.id || crate::protocol::wins(&event, current)
                            }) {
                                heads.insert(coordinate, (event, withdrawn));
                            }
                        }
                    }
                    let withdrawals = read
                        .withdrawals(&heads.values().map(|(event, _)| event).collect::<Vec<_>>())?;
                    let mut lists = Vec::new();
                    for (coordinate, (event, withdrawn)) in heads {
                        if withdrawn || event.is_expired() || withdrawals.contains(&event.id) {
                            continue;
                        }
                        let address = ListAddress {
                            kind,
                            identifier: coordinate
                                .kind
                                .is_addressable()
                                .then_some(coordinate.identifier),
                        };
                        if address.coordinate(owner).is_err() {
                            continue;
                        }
                        if lists.len() == limit as usize {
                            scan_limited = true;
                            break;
                        }
                        lists.push(SocialListSummary {
                            event_id: event.id.to_hex(),
                            address,
                            title: title(&event),
                        });
                    }
                    Ok(SocialListInventory {
                        lists,
                        scan_limited,
                    })
                })
                .await
        })
        .await
    }

    pub async fn read_list(
        self: Arc<Self>,
        owner: String,
        address: ListAddress,
        include_private: bool,
        cancellation: Arc<SocialCancellation>,
    ) -> Result<Option<SocialList>, SocialError> {
        let owner = parse_account(&owner)?;
        let coordinate = address.coordinate(owner)?;
        self.run(cancellation, move |session, operation, _| async move {
            let signer = session.account_signer()?;
            if include_private && owner != signer.account {
                return Err(SocialError::Unauthorized);
            }
            if address.kind == ListKind::Mutes && owner == signer.account {
                session.ensure_blocks(&operation).await?;
                let owned = session
                    .with_store(&operation, |store| {
                        Ok(store.moderation.host_mute_list.clone())
                    })
                    .await?;
                if let Some(list) = owned {
                    let entries = |tags: Vec<Vec<String>>| {
                        tags.into_iter()
                            .filter_map(|tag| {
                                ListEntry::from_tag(&Tag::parse(tag).ok()?, ListKind::Mutes)
                            })
                            .collect()
                    };
                    return Ok(list.event_id.map(|event_id| SocialList {
                        event_id,
                        owner: owner.to_hex(),
                        title: None,
                        address,
                        public_entries: entries(list.public_tags),
                        private_entries: include_private.then(|| entries(list.private_tags)),
                    }));
                }
            }
            if include_private {
                session.load_private_list(&coordinate, &operation).await?;
            }
            session
                .with_store(&operation, |store| {
                    let event = if owner == signer.account {
                        visible_private_head(store, &coordinate)?
                    } else {
                        match store.read_view()?.latest(&coordinate)? {
                            Some(event) if !event.is_expired() && !store.withdrawn(&event)? => {
                                Some(event)
                            }
                            _ => None,
                        }
                    };
                    let Some(event) = event else { return Ok(None) };
                    let entries = |tags: &[Tag]| {
                        tags.iter()
                            .filter_map(|tag| ListEntry::from_tag(tag, address.kind))
                            .collect()
                    };
                    let private_entries = if include_private {
                        let tags = store
                            .lists
                            .tags(&coordinate, event.id)
                            .ok_or(SocialError::IdentityUnavailable)?;
                        Some(entries(tags))
                    } else {
                        None
                    };
                    Ok(Some(SocialList {
                        event_id: event.id.to_hex(),
                        owner: owner.to_hex(),
                        title: title(&event),
                        public_entries: entries(&event.tags),
                        private_entries,
                        address,
                    }))
                })
                .await
        })
        .await
    }

    pub async fn edit_list(
        self: Arc<Self>,
        token: String,
        address: ListAddress,
        base: IdentityBase,
        change: ListChange,
        cancellation: Arc<SocialCancellation>,
    ) -> Result<IdentityMutationOutcome, SocialError> {
        let base = base.canonical()?;
        self.run(
            cancellation,
            move |session, operation, network| async move {
                let _guard = operation
                    .wait(async { Ok(session.identity_changes.lock().await) })
                    .await?;
                let signer = session.account_signer()?;
                let coordinate = address.coordinate(signer.account)?;
                let change = match change {
                    ListChange::SetEntry {
                        privacy,
                        entry,
                        present,
                    } => ListChange::SetEntry {
                        privacy,
                        entry: ListEntry::from_tag(&entry.tag(address.kind)?, address.kind)
                            .ok_or(SocialError::InvalidEvent)?,
                        present,
                    },
                    change => change,
                };
                // Keep private mutation details out of receipt and publication records.
                let request = mutation_request(&coordinate, &base, &change, address.kind);
                let host_request = matches!(
                    (&change, address.kind),
                    (ListChange::SetEntry { .. }, ListKind::Mutes)
                )
                .then_some(request.as_str());
                let mut pending_host = false;
                if let Some(request) = host_request {
                    match session
                        .with_store(&operation, |store| {
                            crate::identity::identity_receipt(&store.private, &token, request)
                        })
                        .await?
                    {
                        crate::identity::IdentityReceipt::Applied => {
                            return Ok(IdentityMutationOutcome::Applied);
                        }
                        crate::identity::IdentityReceipt::Unchanged => {
                            return Ok(IdentityMutationOutcome::Unchanged);
                        }
                        crate::identity::IdentityReceipt::Missing => {}
                        crate::identity::IdentityReceipt::Pending { .. } => pending_host = true,
                    }
                }
                let host_state = if address.kind == ListKind::Mutes {
                    Some(
                        session
                            .read_host_identity(&signer, IdentityKind::Mutes, &operation)
                            .await?,
                    )
                } else {
                    None
                };
                if host_state.as_ref().is_some_and(|state| state.owned) {
                    let ListChange::SetEntry {
                        privacy,
                        entry,
                        present,
                    } = change
                    else {
                        return Err(SocialError::InvalidConfiguration);
                    };
                    if matches!(entry, ListEntry::Author { .. }) {
                        return Err(SocialError::Unauthorized);
                    }
                    let request = host_request.ok_or(SocialError::IdentityUnavailable)?;
                    let change = crate::IdentityChange::SetMuteListEntry {
                        entry: entry.clone(),
                        privacy,
                        present,
                    };
                    let state = host_state
                        .as_ref()
                        .ok_or(SocialError::IdentityUnavailable)?;
                    if pending_host
                        && let Some(outcome) = session
                            .resolve_host_receipt(
                                &operation,
                                &token,
                                request,
                                &signer,
                                state,
                                (&base, &change),
                            )
                            .await?
                    {
                        return Ok(outcome);
                    }
                    let head = state
                        .mute_list
                        .as_ref()
                        .ok_or(SocialError::IdentityUnavailable)?;
                    let base_head = crate::identity::check_mute_base(&base, head)?;
                    if crate::identity::mute_change_satisfied(head, &change)? {
                        session
                            .with_store(&operation, |store| {
                                crate::identity::record_identity_unchanged(
                                    &store.private,
                                    &token,
                                    request,
                                )
                            })
                            .await?;
                        return Ok(IdentityMutationOutcome::Unchanged);
                    }
                    return session
                        .delegate_identity(
                            &operation,
                            &token,
                            request,
                            &signer,
                            signer.identity_request(change, base, None),
                            base_head.as_ref().map(|(id, time)| (id.as_str(), *time)),
                        )
                        .await
                        .map(|()| IdentityMutationOutcome::Applied);
                }
                if pending_host {
                    return Err(SocialError::IdentityMutationUncertain);
                }
                match session
                    .with_store(&operation, |store| {
                        crate::identity::identity_receipt(&store.private, &token, &request)
                    })
                    .await?
                {
                    crate::identity::IdentityReceipt::Applied => {
                        return Err(SocialError::PublicationConflict);
                    }
                    crate::identity::IdentityReceipt::Unchanged => {
                        return Ok(IdentityMutationOutcome::Unchanged);
                    }
                    crate::identity::IdentityReceipt::Missing => {}
                    crate::identity::IdentityReceipt::Pending { .. } => {
                        return Err(SocialError::IdentityMutationUncertain);
                    }
                }
                if let Some(existing) = session
                    .with_store(&operation, |store| {
                        crate::publication::status_for_request(&store.private, &token, &request)
                    })
                    .await?
                {
                    return Ok(IdentityMutationOutcome::Queued(existing));
                }
                session
                    .with_store(&operation, |store| {
                        crate::publication::check_identity_publication(
                            &store.private,
                            &coordinate.to_string(),
                            None,
                        )
                    })
                    .await?;
                let latest = session
                    .read_relay_identity(&network, &coordinate, &operation)
                    .await?;
                crate::identity::check_base(&base, latest.as_ref())?;
                let mut tags: Vec<Tag> = latest
                    .as_ref()
                    .map(|event| event.tags.iter().cloned().collect())
                    .unwrap_or_default();
                let mut content = latest
                    .as_ref()
                    .map(|event| event.content.clone())
                    .unwrap_or_default();
                if latest.is_none() && coordinate.kind.is_addressable() {
                    tags.push(Tag::identifier(coordinate.identifier.clone()));
                }
                let changed = match change {
                    ListChange::SetEntry {
                        privacy,
                        entry,
                        present,
                    } => {
                        let edit = |tags: &mut Vec<Tag>| -> Result<bool, SocialError> {
                            let matches = |tag: &Tag| {
                                ListEntry::from_tag(tag, address.kind).as_ref() == Some(&entry)
                            };
                            if present {
                                if tags.iter().any(matches) {
                                    return Ok(false);
                                }
                                tags.push(entry.tag(address.kind)?);
                                Ok(true)
                            } else {
                                let previous = tags.len();
                                tags.retain(|tag| !matches(tag));
                                Ok(previous != tags.len())
                            }
                        };
                        match privacy {
                            ListPrivacy::Public => edit(&mut tags)?,
                            ListPrivacy::Private => {
                                let mut private = match &latest {
                                    Some(event) => operation.wait(decrypt(&signer, event)).await?,
                                    None => Vec::new(),
                                };
                                let changed = edit(&mut private)?;
                                if changed {
                                    if private.len() > 512 {
                                        return Err(SocialError::InvalidEvent);
                                    }
                                    content = if private.is_empty() {
                                        String::new()
                                    } else {
                                        let json = serde_json::to_string(&private)
                                            .map_err(|_| SocialError::InvalidEvent)?;
                                        let encrypted = operation
                                            .wait(signer.transform_list(true, json))
                                            .await?;
                                        if encrypted.is_empty()
                                            || !encrypted_payload(&encrypted, false)
                                        {
                                            return Err(SocialError::InvalidEvent);
                                        }
                                        encrypted
                                    };
                                }
                                changed
                            }
                        }
                    }
                    ListChange::SetTitle { title } => {
                        if !coordinate.kind.is_addressable()
                            || title.as_deref().is_some_and(|title| !safe_text(title, 512))
                        {
                            return Err(SocialError::InvalidEvent);
                        }
                        let previous = tags
                            .iter()
                            .find(|tag| tag.kind() == "title")
                            .and_then(Tag::content);
                        if previous == title.as_deref() {
                            false
                        } else {
                            tags.retain(|tag| tag.kind() != "title");
                            if let Some(title) = title {
                                tags.push(
                                    Tag::parse(["title".to_owned(), title])
                                        .map_err(|_| SocialError::InvalidEvent)?,
                                );
                            }
                            true
                        }
                    }
                };
                if !changed {
                    session
                        .with_store(&operation, |store| {
                            crate::identity::record_identity_unchanged(
                                &store.private,
                                &token,
                                &request,
                            )
                        })
                        .await?;
                    return Ok(IdentityMutationOutcome::Unchanged);
                }
                let mut unsigned = UnsignedEvent::new(
                    signer.account,
                    crate::identity::successor_time(latest.as_ref())?,
                    coordinate.kind,
                    tags,
                    content,
                );
                unsigned.ensure_id();
                crate::protocol::validate_unsigned(&unsigned)?;
                session
                    .enqueue(&operation, &token, &request, &unsigned)
                    .await
                    .map(IdentityMutationOutcome::Queued)
            },
        )
        .await
    }
}
