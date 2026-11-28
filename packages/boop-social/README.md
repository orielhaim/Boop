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

NostrDB owns public event bytes and indexes. SQLCipher schema version 2 preserves the version 1 signed-event table and adds account-scoped relay, coverage and publication state. Its 16,384-page limit bounds durable state. Cache reset closes NostrDB and preserves encrypted jobs and acknowledgements. The public LMDB map is configurable from 16 to 512 MiB.

Public events must be in the supported kind set and pass envelope, tag, timestamp, ID and signature checks. Original Nostr events remain queryable by ID. Replacement selects the newest timestamp and then the lowest event ID for a tie. Addressable kinds are scoped by author, kind and identifier. The SDK validates typed references before exposing them. Expiration and authorized deletion requests produce local visibility flags. The underlying event remains in the cache. The SDK does not publish deletion requests.

The ingestion gate permits one unconfirmed NostrDB write. It subscribes by exact event ID before admitting the write. A stream notification prompts a fresh read transaction, which is the commit proof. Duplicates use the committed record. The code checks the database after attaching the stream and once at the deadline to cover a missed wake or a late duplicate. Dropping the stream releases the native subscription. If the writer fails to commit, the engine keeps the pending marker and prevents further admissions until it observes that commit or the cache is reset.

## Publish and mutate identity

Pass a caller-generated operation token to `enqueue_note` or `enqueue_public_event`. The encrypted queue binds the token to its intent and a fixed set of targets. A repeat with the same intent returns the current receipt. A different intent with the same token fails. The worker signs once, persists the signed event before sending, and records per-relay acknowledgements and retry state. A retry sends the same bytes with the same event ID. Backoff and relay cooldown survive a restart.

A lost acknowledgement leaves a possibly published result. A later verified acknowledgement can resolve that uncertainty. If the enqueue committed before a caller was cancelled, use `cancel_publication` with the same token to prevent future dispatch. Cancellation cannot retract a frame already sent to a relay. Acknowledgement describes the relay's response and does not guarantee permanent access or remote removal.

For profile, follow, relay and mute changes, supply the expected event ID or explicitly request first-time initialization. Standalone writes require complete reads of the selected authority set, preserve unrecognized tags and profile fields, and serialize local replacements. A cached head absent from those responses prevents a write. Boop delegates protected identity changes to MDK. MDK checks the current native head independently before writing profile, follow and relay declarations. It also owns the encrypted mute/block list. Concurrent writers on other devices can still publish replacements.

## Dependencies

Rust 1.89 is the minimum supported toolchain. Social uses the published Nostr crates and shares their `faster-hex` 0.10 dependency. Cargo pins the [Boop NostrDB fork](https://github.com/orielhaim/nostrdb-rs/tree/edb2835eb6f2ab3a609000007b730f4cbfee7983), which includes the upstream stream and empty-filter fixes, target-aware native builds, and a C submodule with fixes for subscription setup and initialization cleanup.

| Dependency                                  | Version                | Use                                                                                                                            |
| ------------------------------------------- | ---------------------- | ------------------------------------------------------------------------------------------------------------------------------ |
| `nostr`, `nostr-sdk`, `nostr-gossip-memory` | 0.45.8, 0.45.7, 0.45.1 | Nostr protocol types and signatures, relay connection lifecycle, subscription requests, Gossip role selection and test relays. |
| `negentropy`, `faster-hex`                  | 0.5.3, 0.10.1          | NIP-77 set reconciliation and its hexadecimal wire encoding.                                                                   |
| `nostrdb`, `libsodium-sys-stable`           | 0.10.0, 1.24.6         | Indexed public event cache, native commit notifications and transaction-scoped reads.                                          |
| `rusqlite`, SQLCipher, OpenSSL              | 0.43.0, 4.20.0, 3.6.3  | Encrypted durable state and local account transactions.                                                                        |
| `uniffi`                                    | 0.33.0                 | Generated asynchronous Kotlin and Swift interfaces.                                                                            |

Social uses NostrDB directly because `nostr-ndb` 0.45.2 reports success at queue admission and uses its general query path for reconciliation. Social requires a confirmed transaction read and detects when a reconciliation query would exceed its local bound. [Adapter source](https://docs.rs/crate/nostr-ndb/0.45.2/source/src/lib.rs)

## Verify and build

From this directory, run the standalone checks.

```sh
cargo +1.89.0 fmt --check
cargo +1.89.0 clippy --locked --all-targets -- -D warnings
cargo +1.89.0 test --locked
cargo tree --locked -e normal,build,dev
cargo tree --locked -i faster-hex
```

The Rust fixtures use local loopback relays to verify invalid signatures, commit notification and cleanup, capacity failures, replacement, duplicate history, download-only reconciliation, reconnects and the loss of an acknowledgement across restart. The Android instrumentation fixture loads generated bindings and signs with a generated MDK identity. It also exercises delivery when supplied a controlled relay. [Boop development instructions](../../DEVELOPMENT.md)

```sh
bun scripts/build-native.ts android armeabi-v7a,arm64-v8a,x86,x86_64
bun scripts/build-native.ts bindings
bun scripts/build-native.ts ios
```

The native scripts use locked Cargo builds and verify artifact hashes. Android produces a separate `libboop_social.so` beside `libmarmot_uniffi.so`. CocoaPods compiles the wrappers into separate `BoopSocial` and `BoopMarmot` modules. The Apple build produces a dynamic `BoopSocialFFI` framework. Keep the generated bindings paired with their binary.

On Windows, use native Perl for host OpenSSL and MSYS2 make, Perl, pkgconf and diffutils for Android C builds. Set `BOOP_SOCIAL_TARGET_DIR` to a short build path if needed. Set `BOOP_MSYS2_BIN` when the tools live outside the default path.
