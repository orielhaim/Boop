# Boop Social SDK

Boop Social is a standalone GPL-3.0 Rust library. It owns its Tokio runtime, relay pool and databases. The Boop host composes it with MarmotKit through generated Kotlin and Swift bindings. The Cargo graph contains no MDK crates. [Architecture](arch.md)

## Start an account session

1. Create a `SocialEngine` with an application-private storage root. It locks the root with `File::try_lock()`. A competing engine returns `Busy` and other filesystem failures return `Filesystem`.
2. Activate the canonical lowercase public key with an asynchronous host signer and a random 32-byte device storage key. Bind the signer to the returned generation.
3. Set the session policy to enabled, foreground and unlocked, then configure the account's read, write and discovery relays. The engine keeps public Social traffic separate from private messaging routes.
4. Use the session while the policy remains active. Policy revocation stops subscriptions, publication and transport. Retirement, account replacement and shutdown drain admitted work before closing the account's databases.

The host signs a verified, purpose-specific unsigned Nostr event and returns its Schnorr signature. Social checks the returned signature against the exact NIP-01 event ID. Android wraps its storage key with Android Keystore. iOS uses an unlocked device-only Keychain item. The identity secret stays in the host.

## Find and synchronize events

`configure_relays` replaces the account's explicit roles in encrypted storage. Discovery batches author keys on up to three configured discovery relays and uses bounded refresh and failure cooldowns. NIP-65 write relays route author reads. The SDK's Gossip store selects relay roles from the latest committed declaration for each author. Validated hints and configured read relays supply fallback routes. Publication uses the author's write relays and can include read relays for directed public recipients. Follow and mute entries are excluded from recipient routing.

The pool supports twelve peer connections, six concurrent finite requests and four live subscriptions. Interactive work has reserved capacity. Each filter contains up to 32 authors. The checked transport accepts public TLS endpoints and rejects credentials, fragments, special-use domains and non-public addresses. Each connection or reconnect dials a vetted address with the original TLS server name and Host header. The transport follows no redirects. Literal loopback WebSockets require explicit development configuration. Reads are anonymous and no NIP-42 authenticator is installed.

`synchronize` reconciles bounded historical windows per relay and normalized filter scope. It uses NIP-77 download-only with the Negentropy crate and requests missing event IDs in batches. It checks that each requested event matches the original scope. For relays without NIP-77, bounded REQs use overlapping checkpoints. A response that reaches the REQ limit splits into smaller windows. A saturated single second remains truncated. `subscribe_live` ingests stored and live events and reconnects with backoff while its caller and session remain active. Historical synchronization establishes coverage after any live gap.

Coverage distinguishes complete, partial, limit-truncated, unavailable, interrupted and uncommitted results. It reports new commits, previously observed events and invalid inputs. EOSE applies to a specific relay response. It says nothing about history elsewhere. The engine advances a checkpoint only after the relevant events are visible in committed storage and the cache epoch still matches. Reset clears coverage before rebuilding the cache.

## Store and validate events

NostrDB owns public event bytes and indexes. SQLCipher schema version 4 adds account-local moderation preferences and notification read and delivery state. It preserves signed events, relay configuration, coverage and publication state. An event ID index makes publication receipts a batched presentation lookup. The 16,384-page limit bounds durable state. Cache reset closes NostrDB and preserves encrypted preferences, notification receipts, jobs and acknowledgements. The public LMDB map is configurable from 16 to 512 MiB.

Public events must be in the supported kind set and pass envelope, tag, timestamp, ID and signature checks. Original Nostr events remain queryable by ID. Replacement selects the newest timestamp and then the lowest event ID for a tie. Addressable kinds are scoped by author, kind and identifier. The SDK validates typed references before exposing them. Expiration and authorized deletion requests produce local visibility flags. The underlying event remains in the cache. The SDK does not publish deletion requests.

The ingestion gate permits one unconfirmed NostrDB write. It subscribes by exact event ID before admitting the write. A stream notification prompts a fresh read transaction, which is the commit proof. Duplicates use the committed record. The code checks the database after attaching the stream and once at the deadline to cover a missed wake or a late duplicate. Dropping the stream releases the native subscription. If the writer fails to commit, the engine keeps the pending marker and prevents further admissions until it observes that commit or the cache is reset.

## Publish and mutate identity

Pass a caller-generated operation token to `enqueue_note` or `enqueue_public_event`. The encrypted queue binds the token to its intent and a fixed set of targets. A repeat with the same intent returns the current receipt. A different intent with the same token fails. The worker signs once, persists the signed event before sending, and records per-relay acknowledgements and retry state. A retry sends the same bytes with the same event ID. Backoff and relay cooldown survive a restart.

A lost acknowledgement leaves a possibly published result. A later verified acknowledgement can resolve that uncertainty. If the enqueue committed before a caller was cancelled, use `cancel_publication` with the same token to prevent future dispatch. Cancellation cannot retract a frame already sent to a relay. Acknowledgement describes the relay's response and does not guarantee permanent access or remote removal.

For profile, follow, relay and mute changes, supply the expected event ID or explicitly request first-time initialization. Standalone writes require complete reads of the selected authority set, preserve unrecognized tags and profile fields, and serialize local replacements. A cached head absent from those responses prevents a write. Boop delegates protected identity changes to MDK. MDK checks the current native head independently before writing profile, follow and relay declarations. It also owns the encrypted mute/block list. Concurrent writers on other devices can still publish replacements.

## Feeds and threads

Call `SocialSession.open_feed(source, page_size, cancellation)` or `open_thread(target, limit, cancellation)` after enabling the session. Both return a `SocialWindow` with a cache snapshot. Following uses the current public follow list plus the active account. Profile, public follow set, hashtag and selected relay use the same timeline engine. Discover selects authors from the account's local social graph. Search windows use NostrDB's local full-text index. Public bookmarks use public NIP-51 references. Private bookmark windows resolve decrypted references from the local cache without making requests for those references or their related events.

Read `snapshot()` once, then call `observe(revision, cancellation)` with the last revision applied. A delta replaces or removes rows by ID and provides the complete visible ID order when that order changes. `info` changes carry the anchor, availability, synchronization and thread structure. A consumer that misses a sequence receives a snapshot and can resume from that revision. No receive call owns a mutable cursor. Cancellation leaves the caller's supplied revision valid for retry. `close_window()`, policy revocation and retirement release the window and cancel network work. Closing the Kotlin object also releases its native handle.

Feed order is descending by `(created_at, id)`. NostrDB seeks to the timestamp and Rust resolves IDs at the page boundary, including ties larger than one page. Search sets `search_limited` when it hits NostrDB's 128-result cap. `set_anchor` freezes the visible ceiling and exposes newer-content availability. `load_older` and `load_newer` expand or shift the retained slice, and `jump_to_latest` follows the live head again. A session admits up to eight windows. Feed pages contain up to 40 posts with up to 120 retained in one window. A thread exposes bounded ancestry and reply nodes by post ID, with detached branches and missing context marked separately.

Cached content, related events and publication receipts are read together under the account store lock and one NostrDB transaction. Native post-commit notifications coalesce into projection updates. The window also reprojects when an observed event expires. Profile, quote and engagement lookups are batched, and engagement counts represent verified local observations. Withdrawal, expiry and mute state suppress display material while the underlying public event stays in the cache. The SDK keeps signed publications in its durable queue until they also appear in the public cache.

Windows use Phase 2 relay routing, historical reconciliation and WebSocket subscriptions. A window requests inclusive historical ranges, overlaps catch-up reads and preserves the user's position when events arrive out of order. A range saturated within a single second stays partial if reconciliation cannot prove coverage. Selected-relay windows use NostrDB's relay index. Relay evidence from earlier cache versions can be recovered by synchronizing again. This design follows MarmotKit's cache-first window and caller-owned revision model and uses bounded historical scopes independently of live subscriptions, as in Applesauce's timeline loader. [Applesauce timeline loader source](https://github.com/hzrd149/applesauce/blob/master/packages/loaders/src/loaders/timeline-loader.ts)

## Content and public media

Ordinary notes preserve literal text. NIP-23 articles use Pulldown-cmark to produce typed inlines and structure. Presentation resolves public Nostr identifiers, hashtags, links, mentions, and custom emoji. It suppresses secret identifiers and projects HTML as inert text. The underlying signed event retains its original bytes.

Pulldown-cmark and Linkify keep parsing independent of the unpublished MarmotKit workspace crate and its Odin build. The SDK uses rust-nostr's NIP codecs and `nostr-blossom` for authorization and descriptor decoding. Reqwest streams public HTTP responses under SDK limits. Social disables automatic redirects, validates each destination and pins the checked DNS result.

NIP-92 descriptors include safe URLs, hashes, MIME types, dimensions, alt text, previews and bounded fallbacks. `download_public_media` is explicit and returns a temporary local file lease for a host player or viewer. It streams up to 64 MiB, verifies a declared hash and size, and stops on cancellation or account policy changes. A download lease exposes a computed hash and whether it was verified against a known hash. `upload_public_media` requires explicitly supplied detached bytes up to 16 MiB, uses a host-signed BUD-11 authorization restricted to the upload hash and server, and returns a validated descriptor. Use `enqueue_public_media_note` to attach public descriptors to a durable publication. The Social SDK has no private Marmot media handles or credentials. [NIP-92](https://github.com/nostr-protocol/nips/blob/master/92.md) · [Blossom](https://github.com/hzrd149/blossom)

## Graph and Discover

`graph_relationship`, `graph_connections` and `discover_candidates` report relationships from verified public follow lists in NostrDB. The SDK uses `nostr-social-graph` for follow edges, reverse edges, mutual connections and distances. A native NostrDB subscription tracks changes to follow heads, public mutes and withdrawals. The graph updates the in-memory projection and rebuilds it from the committed heads after a cache reset or reopen. Follower discovery may be partial because it depends on available, verified public lists.

Discover reads the account's public list and up to 48 first-degree contact lists. It ranks second-degree authors by the number of first-degree connections that follow them, then by public key. It selects up to 96 authors and displays their posts in chronological order with the same stable cursor as other feeds. The ranking uses neither engagement nor behavioral tracking. The publisher's position in the graph carries no claim about credibility. [Graph library source](https://docs.rs/crate/nostr-social-graph/0.2.5/source/)

## Lists and moderation

`list_inventory` and `read_list` return typed NIP-51 heads and entries. `edit_list` applies one requested change to an expected head and uses the publication queue for standalone writes. It preserves untouched tags and rejects stale heads. Public entries are ordinary event tags. Private entries are encrypted by the host to the active identity with NIP-44. The SDK keeps decrypted entries in memory while active and discards them when policy is revoked. SQLCipher retains up to 256 signed heads for the viewer's encrypted lists across a public cache reset. The public cache and publication ledger contain only the encrypted payload. Encrypted list content from another identity is never sent to the host decryptor. [NIP-51](https://github.com/nostr-protocol/nips/blob/master/51.md)

Boop gets blocks and the current mute list from the same account-scoped MDK revision. The host waits on the native stream and returns a new snapshot when MDK commits a list. The SDK fails closed while the authoritative block snapshot is unavailable. MDK handles changes to kind 10000 with an expected-head check and preserves unrelated entries. Boop treats author entries in this list as blocks, and MDK writes new author blocks privately. Use local moderation preferences for author mutes that should leave chat unaffected.

A standalone host without a block source can return an empty block snapshot with revision zero and omit the host-owned mute list. Its update callback can wait for cancellation. The SDK then reads verified kind 10000 events from its own public cache. The host can return `IdentityUnavailable` for private list operations when its signer cannot encrypt or decrypt for itself.

`set_moderation_settings` stores author, word, hashtag, hidden event and event-kind preferences in SQLCipher. It also controls sensitive media, the resource-abuse filter and an optional one- or two-hop restriction. Graph distance can only recognize authors in the current local graph. Feeds and search omit suppressed posts. Threads retain structural placeholders without the post body. Warn mode suppresses media URLs in attachments until the host changes the sensitivity policy. Moderation changes reproject open windows through the existing watch and delta sequence. The SDK applies the same policy before notifications and retains public events under the content permanence policy.

`submit_report` queues a public NIP-56 report only when the request contains explicit confirmation and a selected reason. A note report binds the cached event to its actual author. Incoming reports do not modify local policy. [NIP-56](https://github.com/nostr-protocol/nips/blob/master/56.md)

## Search and notifications

`search` accepts text, hashtags, identifiers or typed event references. It checks NostrDB's post and profile indexes and uses a bounded recent scan to close gaps left by their tokenizers or kind coverage. The local matcher handles Unicode normalization, letter case and optional Hebrew vowel marks. It ranks exact matches, phrases, words and prefixes with public follow context and stable timestamp and ID tie-breaks. Each result reports whether it was already cached and which queried relays returned it.

Search is local unless the caller supplies explicitly selected, configured read relays. The SDK sends the opted-in query to at most three relays, discards irrelevant responses before ingesting them, and reports individual coverage and local scan limits. EOSE covers only that capped response. Starting a new search cancels the previous search, and session policy changes cancel relay work. [NIP-50](https://github.com/nostr-protocol/nips/blob/master/50.md)

`notifications` returns a moderated, paginated activity inbox. `observe_notifications` waits for a revision change, and `mark_notifications_read` updates private state. The inbox classifies verified committed mentions, replies, reactions, reposts, quotes, discovered follows and poll responses. It deduplicates activity, resolves references against cached targets and retains up to 2,048 entries across 30 days. Use `configure_notification_relays` to follow addressed events on up to two explicitly selected read relays. Native delivery is limited to recent unread activity, uses stable account-scoped identifiers and sends generic localized text without event or author details. Delivery depends on existing OS permission and an enabled, unlocked, foreground session. The SDK provides no push service or background execution entitlement.

The SDK projects NIP-23 articles, NIP-68 pictures, NIP-71 regular and addressable videos, and NIP-88 polls. Polls report known votes using one latest eligible response per author. `publish_poll` and `vote_in_poll` use the poll's declared, transport-checked relays and the durable publication queue. [NIP-88](https://github.com/nostr-protocol/nips/blob/master/88.md)

## Dependencies

Rust 1.89 is the minimum supported toolchain. Social uses the published Nostr crates and shares their `faster-hex` 0.10 dependency. Cargo pins the [Boop NostrDB fork](https://github.com/orielhaim/nostrdb-rs/tree/edb2835eb6f2ab3a609000007b730f4cbfee7983), which includes the upstream stream and empty-filter fixes, target-aware native builds, and a C submodule with fixes for subscription setup and initialization cleanup.

| Dependency                                  | Version                | Use                                                                                                                            |
| ------------------------------------------- | ---------------------- | ------------------------------------------------------------------------------------------------------------------------------ |
| `nostr`, `nostr-sdk`, `nostr-gossip-memory` | 0.45.8, 0.45.7, 0.45.1 | Nostr protocol types and signatures, relay connection lifecycle, subscription requests, Gossip role selection and test relays. |
| `negentropy`, `faster-hex`                  | 0.5.3, 0.10.1          | NIP-77 set reconciliation and its hexadecimal wire encoding.                                                                   |
| `nostrdb`, `libsodium-sys-stable`           | 0.10.0, 1.24.6         | Indexed public event cache, native commit notifications and transaction-scoped reads.                                          |
| `rusqlite`, SQLCipher, OpenSSL              | 0.43.0, 4.20.0, 3.6.3  | Encrypted durable state and local account transactions.                                                                        |
| `uniffi`                                    | 0.33.0                 | Generated asynchronous Kotlin and Swift interfaces.                                                                            |
| `nostr-social-graph`                        | 0.2.5                  | In-memory graph projection of verified follow and mute heads. Default features are disabled.                                   |

Social uses NostrDB directly because `nostr-ndb` 0.45.2 reports success at queue admission and uses its general query path for reconciliation. Social requires a confirmed transaction read and detects when a reconciliation query would exceed its local bound. [Adapter source](https://docs.rs/crate/nostr-ndb/0.45.2/source/src/lib.rs)

Jiff handles absolute UTC arithmetic for persisted retry times, relay coverage, and expiration. Nostr events and filters keep rust-nostr timestamps, and the database keeps Unix seconds. Tokio uses its monotonic clock for deadlines, connection timeouts, and sleeping. Jiff builds with the `std` feature and without a time-zone database. [Jiff timestamp API](https://docs.rs/jiff/1.0.3/jiff/struct.Timestamp.html)

## Verify and build

From this directory, run the standalone checks.

```sh
cargo +1.89.0 fmt --check
cargo +1.89.0 clippy --locked --all-targets -- -D warnings
cargo +1.89.0 test --locked
cargo tree --locked -e normal,build,dev
cargo tree --locked -i faster-hex
```

Rust tests share isolated fixtures and named cases through rstest. Deadline tests use paused Tokio time. Loopback integration tests use real time because the engine owns its runtime and uses real sockets. [rstest fixture API](https://docs.rs/rstest/0.29.0/rstest/attr.fixture.html)

The Rust fixtures use local loopback relays to verify validation, commit observation and capacity failures, replacement, duplicate history, download-only reconciliation, reconnects, and retry after a lost acknowledgement. Window tests exercise same-second paging, anchor retention, cancelled observation, sequence recovery, relay history, live content and related-event updates. Thread and media fixtures cover missing ancestry, visibility and parsing. The Android instrumentation fixture loads generated bindings and signs with a generated MDK identity. It also exercises delivery when supplied a controlled relay. [Boop development instructions](../../DEVELOPMENT.md)

```sh
bun scripts/build-native.ts android armeabi-v7a,arm64-v8a,x86,x86_64
bun scripts/build-native.ts bindings
bun scripts/build-native.ts ios
```

The native scripts use locked Cargo builds and verify artifact hashes. Android produces a separate `libboop_social.so` beside `libmarmot_uniffi.so`. CocoaPods compiles the wrappers into separate `BoopSocial` and `BoopMarmot` modules. The Apple build produces a dynamic `BoopSocialFFI` framework. Keep the generated bindings paired with their binary.

On Windows, use native Perl for host OpenSSL and MSYS2 make, Perl, pkgconf and diffutils for Android C builds. Set `BOOP_SOCIAL_TARGET_DIR` to a short build path if needed. Set `BOOP_MSYS2_BIN` when the tools live outside the default path.
