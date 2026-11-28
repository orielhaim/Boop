# Boop Social SDK

Boop Social is a standalone GPL-3.0 Rust library. It owns its Tokio runtime, relay pool and databases. The Boop host composes it with MarmotKit through generated Kotlin and Swift bindings. The Cargo graph contains no MDK crates. [Architecture](arch.md)

## Start an account session

1. Create a `SocialEngine` with an application-private storage root. It locks the root with `File::try_lock()`. A competing engine returns `Busy` and other filesystem failures return `Filesystem`.
2. Activate the canonical lowercase public key with an asynchronous host signer and a random 32-byte device storage key. Bind the signer to the returned generation.
3. Set the session policy to enabled, foreground and unlocked, then configure the account's read, write and discovery relays. The engine keeps public Social traffic separate from private messaging routes.
4. Use the session while the policy remains active. Policy revocation stops subscriptions, publication and transport. Retirement, account replacement and shutdown drain admitted work before closing the account's databases. Once started, shutdown completes and releases the root lock even if its caller stops waiting.

The host signs a verified, purpose-specific unsigned Nostr event and returns its Schnorr signature. Social checks the returned signature against the exact NIP-01 event ID. Android wraps its storage key with Android Keystore. iOS uses an unlocked device-only Keychain item. The identity secret stays in the host.

## Find and synchronize events

`configure_relays` replaces the account's explicit roles in encrypted storage. Discovery batches author keys on up to three configured discovery relays and uses bounded refresh and failure cooldowns. NIP-65 write relays route author reads. The SDK's Gossip store selects relay roles from the latest committed declaration for each author. Validated hints and configured read relays supply fallback routes. Publication uses the author's write relays and can include read relays for directed public recipients. Follow and mute entries are excluded from recipient routing.

The pool supports twelve peer connections, six concurrent finite requests and four live subscriptions. Interactive work has reserved capacity. Live subscriptions renew their permits after a bounded lease so another scope can acquire one. Each filter contains up to 32 authors. The checked transport accepts public TLS endpoints and rejects credentials, fragments, special-use domains and non-public addresses. Relay URLs must fit the 232-byte provenance limit. Each connection or reconnect tries vetted addresses with the original TLS server name and Host header. The transport follows no redirects. Literal loopback WebSockets require explicit development configuration. Reads are anonymous and no NIP-42 authenticator is installed.

`synchronize` reconciles bounded historical windows per relay and normalized filter scope. It uses NIP-77 download-only with the Negentropy crate and requests missing event IDs in batches. It checks that each requested event matches the original scope. For relays without NIP-77, bounded REQs use overlapping checkpoints. A response that reaches the REQ limit splits into smaller windows. A saturated single second remains truncated. `subscribe_live` ingests stored and live events and reconnects with backoff while its caller and session remain active. Historical synchronization establishes coverage after any live gap.

Coverage distinguishes complete, partial, limit-truncated, unavailable, interrupted and uncommitted results. It reports new commits, previously observed events and invalid inputs. EOSE applies to a specific relay response. It says nothing about history elsewhere. The engine can ingest and report verified later slices beyond a saturated timestamp. The contiguous checkpoint stays before the gap until the relay supplies complete evidence. A cache replacement invalidates the affected results and clears obsolete checkpoints.

Historical and catch-up passes retain independent progress by relay and filter. Refreshes reuse stable keys for recent history and catch-up. Older pages keep separate checkpoints so paging back cannot replace current progress. Each checkpoint records the start of its contiguous coverage. An unfinished pass resumes its narrower time slice after backpressure, cancellation or restart. Open windows rotate bounded live subscriptions and prioritize history scopes they have not attempted. The raw relay queue has an 8 MiB aggregate budget, and a history response caps event bytes at 4 MiB. A saturated timestamp may remain incomplete. Connection and receive-buffer gaps never count as completed coverage.

## Store and validate events

NostrDB owns public event bytes and indexes. SQLCipher stores retained withdrawal state, unresolved notification references, coverage checkpoints, and outstanding cache writes for acknowledged publications. The application bounds the encrypted store at 16,384 SQLite pages and returns `PrivateStorageFull` on SQLite exhaustion. Discard obsolete drafts or release completed receipts to reuse their pages. Pending and uncertain operations stay in the ledger. The public LMDB map is configurable from 16 to 512 MiB.

Public events pass kind, envelope, tag, timestamp, ID and signature checks. Kind-3 contact lists allow up to 512 KiB and 8,192 tags. Other events retain a 32 KiB envelope limit. Replacement selects the newest timestamp and then the lowest event ID for a tie. NIP-09 withdrawals query records by the target author and verify the signed request before hiding content locally. A withdrawal never removes the event from relays, and the SDK never publishes deletion requests.

The ingestion gate serializes active commit verification against cache maintenance. Enqueueing in NostrDB only confirms admission to its native queue. An exact-ID subscription prompts a fresh transaction to prove the public commit. On retry, the SDK checks for the event before enqueueing again. A write that outlives its operation remains uncertain while subsequent writes proceed. Coverage advances only after the relevant commits are verified. The SDK commits verified list and withdrawal events from the active account to SQLCipher before enqueueing them in NostrDB. Reprocessing the same event is idempotent. A 2 MiB withdrawal-state budget protects space for other private state. Exhaustion leaves existing withdrawals intact and returns `PrivateStorageFull`. The host can recover the public cache with `compact_public_cache` or `reset_cache`.

`compact_public_cache` uses native NostrDB pruning to retain the viewer's authored events, the full thirty-day notification horizon and older relationship events from current follows. The SDK verifies the kept event IDs in the replacement before switching directories and saves the prior database for rollback. Prune reassigns note keys and drops relay provenance. The SDK preserves notification checkpoints and covered windows whose retained results do not require that provenance. Windows recalculate their snapshots and keep their pagination position where the anchor survives. Reads wait asynchronously during maintenance and can return on cancellation. Once the native copy starts it runs to completion, with a cancellation check before replacing the active cache. A cancellation that races the directory swap or a reset can still leave the replaced cache active. A dense recent cache can still require a reset.

## Publish and mutate identity

Call `publish_post` with a typed note, reply, or quote. Use `publish_repost` or `publish_reaction` for their corresponding actions. The SDK resolves and checks cached reference targets before constructing NIP-10, NIP-18, NIP-22 and NIP-25 events. `profile` resolves metadata and the relationship to its author in the same public snapshot. An explicit refresh queries up to four read routes and reports their coverage. Diagnostic interoperability endpoints can still take or return signed Nostr events.

Use `create_draft`, `list_drafts` and `read_draft` to work with up to 256 encrypted drafts. Editing, discarding and publishing a draft use its revision. `publish_draft` queues that exact revision and leaves the draft available for further editing or explicit discard.

Pass a caller-generated operation token. The encrypted queue binds it to a SHA-256 intent fingerprint and a fixed set of relay targets. A repeat with the same intent returns the saved receipt. The worker wakes for new work or its next durable retry deadline. It writes signed bytes before sending and reuses the event ID and bytes on every retry. Cancellation removes unpublished payloads. Maintenance discards completed signed payloads older than thirty days. It preserves pending work and per-relay receipts, including uncertain outcomes.

The publication and host identity ledgers accept 4,096 receipts each. `release_publication_receipts` releases explicitly retired terminal tokens in small batches. Callers must stop using a token before releasing its receipt, since a released token no longer identifies the old operation. Pending and uncertain receipts cannot be released.

A lost acknowledgement leaves a possibly published result. A later verified acknowledgement can resolve that uncertainty. The SDK saves confirmed acknowledgements in SQLCipher and retries any failed local insertion from the retained signed event without resending it. Check `Publication.local_cache_pending` independently of the relay state when a caller needs the event in the local cache. If the enqueue committed before a caller was cancelled, use `cancel_publication` with the same token to prevent future dispatch. Cancellation cannot retract a frame already sent to a relay. Acknowledgement describes the relay's response and does not guarantee permanent access or remote removal.

For profile, follow, relay and mute changes, supply the expected event ID or explicitly request first-time initialization. Standalone writes require complete reads of the selected authority set, preserve unrecognized tags and profile fields, and serialize local replacements. A cached head absent from those responses prevents a write. Boop delegates protected identity changes to MDK. MDK checks the current native head independently before writing profile, follow and relay declarations. It also owns the encrypted mute/block list. Reusing an uncertain token queries the authoritative host for a changed head that satisfies the original request. An inconclusive read preserves the uncertain receipt without resending the mutation. Concurrent writers on other devices can still publish replacements.

## Feeds and threads

Call `SocialSession.open_feed(source, page_size, cancellation)` or `open_thread(target, limit, cancellation)` after enabling the session. Both return a `SocialWindow` with a cache snapshot. Following uses the current public follow list plus the active account. Profile, public follow set, hashtag and selected relay use the same timeline engine. Discover selects authors from the account's local social graph. Search windows use NostrDB's local full-text index. Public bookmarks use public NIP-51 references. Private bookmark windows resolve decrypted references from the local cache without making requests for those references or their related events.

Read `snapshot()` once, then call `observe(revision, cancellation)` with the last revision applied. A delta replaces or removes rows by ID and provides the complete visible ID order when that order changes. `info` changes carry the anchor, availability, synchronization and thread structure. A consumer that misses a sequence receives a snapshot and can resume from that revision. No receive call owns a mutable cursor. Cancellation leaves the caller's supplied revision valid for retry. `close_window()`, policy revocation and retirement release the window and cancel network work. Closing the Kotlin object also releases its native handle.

Feed order is descending by `(created_at, id)`. NostrDB seeks to the timestamp and Rust resolves IDs at the page boundary, including ties larger than one page. Search sets `search_limited` when it hits NostrDB's 128-result cap. `set_anchor` freezes the visible ceiling and exposes newer-content availability. `load_older` and `load_newer` expand or shift the retained slice, and `jump_to_latest` follows the live head again. A session admits up to eight windows. Feed pages contain up to 40 posts with up to 120 retained in one window. A thread exposes bounded ancestry and reply nodes by post ID, with detached branches and missing context marked separately.

Cached content, related events and publication receipts are read together under the account store lock and one NostrDB transaction. Native post-commit notifications coalesce into projection updates. The window also reprojects when an observed event expires. Profile, quote and engagement lookups are batched, and engagement counts represent verified local observations. Withdrawal, expiry and mute state suppress display material while the underlying public event stays in the cache. The SDK keeps signed publications in its durable queue until they also appear in the public cache.

Windows use Phase 2 relay routing, historical reconciliation and WebSocket subscriptions. A window requests inclusive historical ranges, overlaps catch-up reads and preserves the user's position when events arrive out of order. A range saturated within a single second stays partial if reconciliation cannot prove coverage. Selected-relay windows use NostrDB's relay index. Relay evidence from earlier cache versions can be recovered by synchronizing again. This design follows MarmotKit's cache-first window and caller-owned revision model and uses bounded historical scopes independently of live subscriptions, as in Applesauce's timeline loader. [Applesauce timeline loader source](https://github.com/hzrd149/applesauce/blob/master/packages/loaders/src/loaders/timeline-loader.ts)

## Content and public media

Ordinary notes preserve literal text. NIP-23 articles use Pulldown-cmark to produce typed inlines and structure. Presentation resolves public Nostr identifiers, hashtags, links, mentions, and custom emoji. It suppresses secret identifiers and projects HTML as inert text. The underlying signed event retains its original bytes.

Pulldown-cmark and Linkify keep parsing independent of the unpublished MarmotKit workspace crate and its Odin build. The SDK uses rust-nostr's NIP codecs and `nostr-blossom` for public media transfers. Blossom streams through the SDK's HTTPS destination checks and pins the validated DNS results. The transport can try multiple validated addresses.

NIP-92 descriptors include HTTPS URLs, hashes, MIME types, dimensions, alt text, previews and bounded fallbacks. `download_public_media` streams into a temporary file lease. It verifies known hash and size values before returning the lease. If the original HTTPS URL has no digest, the SDK tries only that URL and returns the computed hash with `hash_verified` set to false. When a digest is known and the source fails, the client tries explicit fallbacks and then the author's cached BUD-03 servers in order. It checks every redirect and pins connections to admitted DNS results.

Use `begin_public_media_upload` and `append_public_media` to stage host-selected bytes in chunks of up to 1 MiB. `upload_public_media` streams the staged bytes and returns a verified `PostAttachment`. The SDK uses [nostr-blossom](https://github.com/orielhaim/nostr/tree/29bc477eb5da9cb5fea597eb125da4eda5e35376/nostr-blossom) for endpoint discovery, transfers and BUD-11 signing. Host signatures authorize one hash on one domain for up to five minutes. `MediaUploadUncertain` means the server may have stored the bytes. The SDK never retries this outcome automatically. Call `release` on the staging handle when the bytes are no longer needed.

Uploads and downloads default to 256 MiB, a five-minute total deadline and a 45-second read timeout. `PublicMediaLimits` can set a transfer limit up to 512 MiB and timeouts up to 30 minutes. At most two transfers and eight temporary files are allowed across the SDK process. Staging files and download leases are released on account policy changes. Supply public `PostAttachment` values in `PostComposition.attachments` for posts, replies and quotes. Encrypted drafts persist descriptors and use the same durable publication pipeline. The Social SDK has no interface for reading private Marmot files or using private attachment credentials. [NIP-92](https://github.com/nostr-protocol/nips/blob/master/92.md) · [Blossom](https://github.com/hzrd149/blossom)

## Graph and Discover

`graph_relationship`, `graph_connections` and `discover_candidates` read verified public follow lists from NostrDB. Unknown direct relationships are absent values. `graph_connections` pages by public key and reports a continuation and any local limit. The Following feed queries every contact in author batches. The SDK uses `nostr-social-graph` for reverse edges and distances, with a native NostrDB subscription for follow heads, public mutes and withdrawals. Follower discovery remains limited to verified lists available locally. Only the second-degree projection uses the `frontier_truncated` flag.

Discover rotates through batches of 48 first-degree contact lists and uses up to 1,024 edges from each for second-degree expansion. It ranks up to 96 authors by the number of observed first-degree connections who follow them, with public-key ties, and orders posts chronologically. [Graph library source](https://docs.rs/crate/nostr-social-graph/0.2.5/source/)

## Lists and moderation

`list_inventory` and `read_list` return typed NIP-51 heads and entries. `edit_list` applies one requested change to an expected head and uses the publication queue for standalone writes. It preserves untouched tags and rejects stale heads. Public entries are ordinary event tags. Private entries are encrypted by the host to the active identity with NIP-44. The SDK keeps decrypted entries in memory while active and discards them when policy is revoked. SQLCipher retains up to 256 signed heads for the viewer's encrypted lists across a public cache reset. The public cache and publication ledger contain only the encrypted payload. Encrypted list content from another identity is never sent to the host decryptor. [NIP-51](https://github.com/nostr-protocol/nips/blob/master/51.md)

Boop gets blocks and the current mute list from the same account-scoped MDK revision. Standalone accounts atomically install public and decrypted private mutes for a verified list head. Until that policy is ready, feeds, previews, threads, search and notification delivery fail closed. A projected window cannot return its old snapshot after moderation changes. MDK owns the shared kind-10000 event. Social author mutes use local preferences and leave messaging and calling restrictions unchanged.

A standalone host without a block source can return an empty block snapshot with revision zero and omit the host-owned mute list. Its update callback can wait for cancellation. The SDK then reads verified kind 10000 events from its own public cache. The host can return `IdentityUnavailable` for private list operations when its signer cannot encrypt or decrypt for itself.

`set_moderation_settings` stores author, word, hashtag, hidden event and event-kind preferences in SQLCipher. It also controls sensitive media, the resource-abuse filter and an optional one- or two-hop restriction. Graph distance can only recognize authors in the current local graph. Feeds and search omit suppressed posts. Threads retain structural placeholders without the post body. Warn mode suppresses media URLs in attachments until the host changes the sensitivity policy. Moderation changes reproject open windows through the existing watch and delta sequence. The SDK applies the same policy before notifications and retains public events under the content permanence policy.

Windows use committed NostrDB note keys to check whether a change can affect their source, related data or author state. Unrelated commits do not rebuild the projection. A bounded history of committed keys supports several active windows. If a window falls behind it reprojects from the database. Private state changes and cache replacement invalidate the projection directly.

The `active_windows_skip_unrelated_commits_and_observe_related_profiles` integration test opens eight cached 30-post windows, commits 150 unrelated events, and verifies that a later profile change reaches every window. Across three paired Windows debug runs, median process CPU for that workload fell from 1,063 ms to 656 ms, and median burst time fell from 1,562 ms to 1,438 ms. These measurements describe the local fixture.

`submit_report` queues a public NIP-56 report only when the request contains explicit confirmation and a selected reason. A note report binds the cached event to its actual author. Incoming reports do not modify local policy. [NIP-56](https://github.com/nostr-protocol/nips/blob/master/56.md)

## Search and notifications

`search` accepts text, hashtags, identifiers or typed event references. It checks NostrDB's post and profile indexes and uses a bounded recent scan to close gaps left by their tokenizers or kind coverage. The local matcher handles Unicode normalization, letter case and optional Hebrew vowel marks. It ranks exact matches, phrases, words and prefixes with public follow context and stable timestamp and ID tie-breaks. Each result reports whether it was already cached and which queried relays returned it.

Search is local unless the caller supplies explicitly selected, configured read relays. The SDK sends the opted-in query to at most three relays, discards irrelevant responses before ingesting them, and reports individual coverage and local scan limits. EOSE covers only that capped response. Starting a new search cancels the previous search, and session policy changes cancel relay work. [NIP-50](https://github.com/nostr-protocol/nips/blob/master/50.md)

`notifications` returns a moderated inbox with per-relay coverage and a retention-limit indicator. The inbox keeps up to 2,048 entries across thirty days. Use `configure_notification_relays` to select up to two configured read relays. Live activity complements the same historical reconciliation used by feeds, with separate durable checkpoints for direct mentions, NIP-22 root tags and locally authored targets. When addressed activity refers to an uncached post, the SDK saves the reference and requests it without the inbox age limit. It verifies the target's author before recording a notification. `resolution_pending` counts activity awaiting a target or source event, and `resolution_incomplete` also accounts for the unresolved-activity retention limit. A relay can have complete inbox coverage while references are still unresolved.

`observe_notifications` waits for changes and `mark_notifications_read` persists read state. Native delivery records success, unavailable permissions and temporary failures separately. Delivery is limited to recent unread activity with a stable account-scoped identifier. The session must be enabled, foreground and unlocked.

The SDK projects NIP-23 articles, NIP-68 pictures, NIP-71 regular and addressable videos, and NIP-88 polls. Polls report known votes using one latest eligible response per author. `publish_poll` and `vote_in_poll` use the poll's declared, transport-checked relays and the durable publication queue. [NIP-88](https://github.com/nostr-protocol/nips/blob/master/88.md)

## Dependencies

Rust 1.89 is the minimum supported toolchain. Social uses the published Nostr crates and shares their `faster-hex` 0.10 dependency. Cargo pins the [Boop NostrDB fork](https://github.com/orielhaim/nostrdb-rs/tree/edb2835eb6f2ab3a609000007b730f4cbfee7983), which includes the upstream stream and empty-filter fixes, target-aware native builds, and a C submodule with fixes for subscription setup and initialization cleanup.

- Rust Nostr's stream yields events and errors but hides the reason for normal completion. Its reconciliation accepts supplied items, but exposes its received set after its own database processing. The checked relay path uses the SDK's relay and subscription ownership plus typed frames and Negentropy so it can distinguish raw EOSE, disconnects, gaps, invalid events, and verified commits for each relay. It preserves whether an EVENT reached transport when an acknowledgement is missing. [Rust Nostr SDK 0.45.7 source](https://docs.rs/crate/nostr-sdk/0.45.7/source/)
- NostrDB content blocks and `shatter` identify Nostr spans. The presentation parser also preserves Markdown structure, custom emoji and secret-identifier redaction throughout links and text. NostrDB's profile index powers local search. Profile projections select an exact signed head to enforce NIP-01 timestamp ties and NIP-09 visibility. [NostrDB fork](https://github.com/orielhaim/nostrdb-rs/tree/edb2835eb6f2ab3a609000007b730f4cbfee7983) [Shatter parser](https://docs.rs/shatter/0.1.2/shatter/)
- Aho-Corasick compiles the normalized mute phrases. The SDK checks Unicode word boundaries after matching, including Hebrew. `quick_cache` offers weighted eviction and concurrent miss deduplication. The SDK shares a bounded commit history across windows and does its projection reads in one account snapshot. It has no separate parsed-document or profile cache. [Aho-Corasick](https://github.com/BurntSushi/aho-corasick) [Quick Cache](https://github.com/arthurprs/quick-cache)
- `async-sqlite` 0.7.0 supports a SQLCipher feature but requires Rust 1.95 and rusqlite 0.41. The SDK keeps its rusqlite 0.43 connection and moves heavier cache work to the bounded blocking pool. `rusqlite_migration` 2.9.0 can share the pinned driver. The SDK keeps its explicit version guard and transaction because this upgrade also rewrites request fingerprints and checkpoint keys. [Async SQLite source](https://github.com/ryanfowler/async-sqlite) [Rusqlite migration source](https://github.com/cljoly/rusqlite_migration)
- The checked transport owns the special-use address policy. The transitive `ipnet` crate provides prefixes and membership. The pinned Blossom fork implements authorization, descriptor verification, streaming and redirect handling. Social supplies the destination checks and DNS pinning. [Pinned Blossom source](https://github.com/orielhaim/nostr/tree/29bc477eb5da9cb5fea597eb125da4eda5e35376/nostr-blossom) [IPNet](https://docs.rs/ipnet/2.12.2/ipnet/)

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
cargo +1.89.0 clippy --locked --all-targets --features bindgen -- -D warnings
cargo +1.89.0 test --locked
cargo tree --locked -e normal,build,dev
cargo tree --locked -i faster-hex
```

Rust tests share isolated fixtures and named cases through rstest. Deadline tests use paused Tokio time. Loopback integration tests use real time because the engine owns its runtime and uses real sockets. [rstest fixture API](https://docs.rs/rstest/0.29.0/rstest/attr.fixture.html)

The Rust fixtures use loopback relays to test commit observation, capacity failures, replacement, download-only reconciliation, reconnects and retry after a lost acknowledgement. They also cover a 1,024-contact list, an offline burst of 140 replies that arrived before their target, private-list recovery and draft publication across cache compaction. The Android instrumentation fixture loads both independent SDKs. It signs and publishes a typed draft using a real MDK identity, checks the relay acknowledgement and committed event, and retries Social cleanup after MDK removes the account. [Boop development instructions](../../DEVELOPMENT.md)

```sh
rustup target add armv7-linux-androideabi aarch64-linux-android i686-linux-android x86_64-linux-android
bun scripts/build-native.ts android armeabi-v7a,arm64-v8a,x86,x86_64
bun scripts/build-native.ts bindings
```

For standalone iOS packaging on macOS, install `aarch64-apple-ios` and `aarch64-apple-ios-sim` with `rustup target add`, then run `bun scripts/build-native.ts ios`. Follow the host repository's platform verification rules.

The native scripts use locked Cargo builds and verify artifact hashes. Android produces a separate `libboop_social.so` beside `libmarmot_uniffi.so`. CocoaPods compiles the wrappers into separate `BoopSocial` and `BoopMarmot` modules. The Apple build produces a dynamic `BoopSocialFFI` framework. Keep the generated bindings paired with their binary.

On Windows, use native Perl for host OpenSSL and MSYS2 make, Perl, pkgconf and diffutils for Android C builds. Set `BOOP_SOCIAL_TARGET_DIR` to a short build path if needed. Set `BOOP_MSYS2_BIN` when the tools live outside the default path.

For the combined Android development build, install `llvm-tools-preview` for the active Rust toolchain. MarmotKit uses its LLVM backend with the pinned Odin compiler. On Windows, set `ODIN` to the executable from Odin `dev-2026-10` (`84bc3fc`).

The hardening pass verified all four Social Android builds and matching Kotlin bindings. The x86_64 development APK passed the 16 KiB ZIP and ELF alignment checks. Its Social and MDK libraries share no dynamic exports and have no link dependency on each other. The MDK signer fixture passed on Android 15 against a controlled relay. The minified x86_64 release also reached its startup view on Android 15. Swift bindings were generated and checked from native metadata. The repository excludes iOS builds and runtime tests for this pass.
