# Social SDK developer guide

## Connect a host

1. Create one `SocialEngine` per absolute, application-private storage root. The engine locks that root until shutdown.
2. Call `activate` with a canonical lowercase hexadecimal Nostr public key, a `HostSigner`, and a random 32-byte account storage key. Keep the storage key in device-protected storage and reuse it when reopening that account.
3. Bind the host callbacks to the returned session generation before enabling the session. Set `SessionPolicy` from the app's enabled, foreground, and unlocked state, then call `configure_relays` with public relay roles.
4. Revoke access when the host policy changes. Serialize activation, retirement, and deletion with the host's account transitions. Use `retire` to end a generation, `remove_account` for an explicit wipe, and `shutdown` to close the engine. Shutdown drains work and releases the root lock even if its caller stops waiting.

The host authorizes each callback against the active account and generation. Keep the Nostr secret key in the host. Return the Schnorr signature for the exact event in `SignEventRequest`. The SDK verifies it before use. The host owns profile, follow, NIP-65 and mute list changes. Implement both identity callbacks on `HostSigner`. Return the verified signed head in `HostIdentityState.Document` or the public and decrypted private entries in `HostIdentityState.Mutes`. An empty document is valid only after a complete read. Return an error if the head cannot be established.

Social validates a change and preserves unrelated tags and content. The version 2 mutation carries the expected base and the reviewed edit. Boop delegates concurrency checks, timestamp allocation, signing, relay publication and recovery to MarmotKit. A changed base requires a new read. A generic signature request cannot publish these records. Other Social lists, including bookmarks, still use Social's own outbox. Social muting and messaging blocks have separate effects even when the entries travel in the same kind 10000 event.

## Observe and synchronize

- Render typed views and honor their visibility and coverage states. The diagnostic JSON APIs return raw protocol data.
- Apply window deltas in revision order. Reload the snapshot when the revision chain breaks. Use `set_activity` to report visible posts and suspend hidden windows.
- Use `jump_to_start` to accept pending content. Anchoring and historical pagination preserve the presentation boundary. Moderation, expiry, and valid withdrawals can still remove rows.
- Interpret coverage per relay, filter, and time range. A successful historical read confirms committed local results for that scope. An interrupted, truncated, or uncommitted response leaves a gap.
- Reuse the original operation token for a publication retry. A missing acknowledgment after dispatch leaves the outcome uncertain. Cancellation cannot retract an event already sent to a relay.

### Timelines, likes and media

Profile, following, list, hashtag, community and relay timelines page through top-level posts. Open the conversation window to read replies. A community root or a quote can appear as a post. Bookmarks and `FeedSource::Liked` can also contain an explicitly saved reply. The liked window uses the active account's heart reactions and their withdrawals. Its coverage depends on the local cache and configured read relays.

Poll and article drafts accept the same attachments, hashtags and sensitive flag as notes. A poll can carry a title and summary alongside its question and choices. Publishing produces one event. Set `spoiler` on an individual image to add `spoiler 1` to its `imeta` tag. This presentation hint does not make a public image private.

Keep ordinary public media requests scoped to visible, active rows. Release the handle on exit. For a spoiler, keep download and reveal separate, including in full-screen mode. Hide thumbnails and descriptions until reveal. A filename on a transcoding CDN can describe the original upload. Verify any explicit delivered digest and use mirrors only when the delivered bytes have a known digest.

### Conversation windows

Open the event the reader selected, including when the event is itself a reply. The window returns the verified ancestors in display order, followed by the selected post and its descendants. Use `ThreadContext.replies` for parent relationships and branch order. The surrounding conversation root still supplies the NIP-10 or NIP-22 context. A sibling of the selected post stays outside this window.

Use `order_replies` on the current window to select newest first, most popular, or private. Public sibling order is calculated before pagination. Popularity uses distinct public engagement from other accounts, excluding self-promotion, private events, withdrawn events and blocked authors. Private mode includes public anchors only where needed to show a private conversation.

Render `ThreadContext.outgoing_replies` directly under their public parents while signing or delivery is pending. Each item has the final event ID. A verified copy replaces it without a duplicate and without accepting other pending arrivals. Only a verified public event can be an interaction target. Missing, restricted and withdrawn references have no displayable excerpt or media.

### Private replies

For a private reply to a public post, submit `DraftContent::PrivateReply` with the exact public event ID in `target.post_id` and a null `target.parent_id`. For later replies, keep that anchor and set `parent_id` to the private row's ID. The SDK derives the other account from the verified post or the existing two-person branch. A private parent locks the audience. Only text is supported because the Social media uploader creates public files.

The unsigned [NIP-10](https://github.com/nostr-protocol/nips/blob/master/10.md) text note or [NIP-22](https://github.com/nostr-protocol/nips/blob/master/22.md) comment retains the public root and its immediate parent. Boop adds `["private", public_event_id, recipient_public_key]` **inside** the rumor to bind a specific version of the public post and the intended peer. Other clients need to understand this binding to participate. Never route on the inner thread's author tags. The host supplies [NIP-44](https://github.com/nostr-protocol/nips/blob/master/44.md) v2 through `transform_cipher` and signs only tagless kind-13 seals for `PrivateSeal`. The SDK generates two independent [NIP-59](https://github.com/nostr-protocol/nips/blob/master/59.md) envelopes and commits both with the reply in one SQLCipher transaction. Each kind-1059 envelope exposes only the destination key as a routing tag.

The account's configured Social write relays receive both copies. Delivery requires relay coverage shared with the receiving device. A relay accepting the sender copy alone never confirms delivery to the other account. Use `private_post_id` to reopen the thread from a receipt. Render `ThreadContext.private_replies` only alongside visible public posts. Use the private boundary row's ID with `page_private_replies` for older or newer results. Never use a private row as a public window target, engagement input or notification reference.

Visible threads share a protected inbox on Social read relays. When a relay requires [NIP-42](https://github.com/nostr-protocol/nips/blob/master/42.md) for addressed reads, the SDK requests a challenge signature through `PrivateInboxAuth` on a dedicated connection. The host checks the configured relay and challenge before signing. Public subscriptions and envelope writes use separate connections. It fetches addressed envelopes, overlaps catch-up by the timestamp randomization interval and verifies both signatures, the unsigned ID, authorship and audience. Encrypted local records that arrive out of order stay hidden until the verified post and matching private ancestors are available. Suspending the last thread, locking the account or leaving the foreground stops reception.

### Discover

Open `FeedSource::Discover` through the usual feed window API. The SDK samples posts and public engagement across multiple days on configured read relays. It resolves active discussions and ranks them alongside recent candidates and older cached posts. Every result must pass the same on-device eligibility policy. Relay sampling is independent of the local interest model. `Following` reads the signed follow graph in chronological order.

Use `browse_json` with `{"kind":"discover"}` for suggested authors, hashtags and public communities observed in the local cache. The graph APIs continue to describe verified edges. Community feeds show posts tagged with a public NIP-72 community coordinate. [NIP-72](https://github.com/nostr-protocol/nips/blob/master/72.md)

Use the account's `action_json` bridge to read, disable or reset personalization and to hide a recommendation. Only report deliberate foreground reading and exploration. Keep the window's existing pending-content UI so readers can choose when to accept a new ordering.

Damus documents separate personal and configured-relay feeds. Primal offers server-side discovery and caching. Boop draws its candidates directly from configured read relays and ranks them locally. [Damus](https://github.com/damus-io/damus#-global-feed-magnifying-glass-icon-in-bottom-navigation) · [Primal Server](https://github.com/PrimalHQ/primal-server)

The ranker uses separate local samples of graph authors, active discussions and strong inferred interests when replenishing the ranked buffer. The initial sample also includes public posts across several age bands. The global continuation scans at most 768 cached notes per pass and collects at most 192 candidates. Older relay reads use public time ranges and only hydrate a bounded sample from the relay response. Current contact lists, moderation, withdrawals and the selected engagement threshold still govern eligibility.

The Phase 5 ranker scores eligible events using explicit relationships, decayed local affinity, diminishing returns on unique-actor activity, separate post and discussion ages, and basic quality signals. It discounts repeated and very short discussion text in scoring. Local affinity has three-day and thirty-day components and uses a bounded, encrypted table. Selection suppresses identical post text and applies soft penalties for repeated authors and similar topics. The SDK reuses NostrDB, the Nostr graph library and Unicode segmentation. [X candidate sources and author diversity](https://github.com/xai-org/x-algorithm) · [Maximal marginal relevance](https://aclanthology.org/X98-1025/)

The ranked sequence retains up to 8,192 event keys per Discover window. Up to 120 projected posts are materialized around the current browsing position. Recently visited pages are reconstructed from their keys and rechecked against current eligibility. Prepared unseen keys and the cache scan cursor are separate from the sequence. The cursor tracks the source scan rather than the time of the last displayed post. Window snapshots distinguish ready pages, searchable history, active preparation, unavailable coverage, and exhaustion. React Native uses scroll velocity and observed command latency to request pages before the edge and queues the latest page demand behind user actions.

## Maintain the social graph

The account's public NostrDB store supplies the verified, current kind 3 head for each author. Resolve equal timestamps by the signed event ID, check deletions and expiry, and pass only validated public follow edges to [nostr-social-graph 0.2.9](https://docs.rs/nostr-social-graph/0.2.9/nostr_social_graph/). The graph is a bounded, in-memory projection. It never becomes a second durable list store.

- Subscribe to kinds 3, 5 and 10000. Capture the revision and drain commit notifications before opening the read transaction. Coalesce affected authors and resolve their latest heads in batches of 12. Use `handle_event_with_diff` and the library's list revisions to update affected edges. A cache reset, lost notifications, removal of a direct follow, missing previously observed list or elapsed expiry can require a full rebuild.
- Keep at most 8,192 direct follows, 1,024 edges per expanded list and 65,536 cumulative insertions per graph build. The last bound includes churn because the graph interns identifiers. Mark clipped lists incomplete. Consult the signed record when a list cannot answer a relationship or connection query in full.
- Distinguish observed relationships from discovery policy. Use a policy-filtered ranking snapshot and personalized PageRank for recommendations. Hidden contacts cannot pass influence to another account or feed the discovery relay query. Explicitly followed accounts still count as real relationships.
- Rotate the discovery read through at most 48 eligible contacts every ten minutes. Keep at most 96 ranked candidates and filter contacts before applying the suggestion limit. Reuse cached paths and reciprocal follows across moderation, ranking and presentation.

Run `cargo test --locked --lib graph::tests` for signed head replacement, clipping, withdrawal, expiry, moderation and cache invalidation cases.

## Protect account state

The SDK keeps the public event cache separate from encrypted drafts, receipts, list state, notification state, and checkpoints. Active network windows compact the public cache near its size limit, reclaiming space from older cached events while retaining the account's signed events and withdrawal evidence. Use the cache maintenance APIs for explicit compaction or reset. If private storage fills up, discard unused drafts or release completed receipts to reclaim space without dropping pending work.

Keep private list references local. Use Social media handles only for public activity. Social media transfers check destinations and pin validated DNS addresses. A media fallback requires a known SHA-256 digest. Relay connections use public TLS endpoints without redirects. Only the separate private inbox can authenticate. Enable plaintext loopback only for local relay fixtures.

## Verify and build

Use Rust 1.89 or newer and run these commands from the SDK directory.

```sh
cargo fmt --check
cargo clippy --locked --all-targets --features bindgen -- -D warnings
cargo test --locked
```

The signed graph replay uses 256 direct follows with 64 edges each. It alternately adds and removes the only path to a target and checks both the relationship and the mutual count on every read. It measures the first relationship query after each committed edit and a second cached read. Compare the same test profile on the same host.

```sh
cargo test --locked --test network signed_contact_update_replay -- --ignored --nocapture --test-threads=1
```

Run the cached Discover replay to compare implementations on the same host and
build profile. It reports window-open and page-command distributions using
1,200 candidate posts from 80 authors, 40 explicit follows, and verified
engagement fixtures.

```sh
cargo test --locked --test network phase5_cached_rank_replay -- --ignored --nocapture
```

Use Bun and an installed Android NDK. Set `ANDROID_NDK_HOME` to the NDK, or set `ANDROID_HOME` to an SDK containing it. On Windows, install native Perl for host OpenSSL and MSYS2 make, Perl, pkgconf, and diffutils for Android builds. Set `BOOP_MSYS2_BIN` to the MSYS2 `usr/bin` directory if needed.

```sh
rustup target add armv7-linux-androideabi aarch64-linux-android i686-linux-android x86_64-linux-android
bun scripts/build-native.ts android armeabi-v7a,arm64-v8a,x86,x86_64
```

For standalone iOS packaging, use macOS with Xcode. Follow the consuming project's platform verification rules.

```sh
rustup target add aarch64-apple-ios aarch64-apple-ios-sim
bun scripts/build-native.ts ios
```

Use each build's generated bindings with its matching binary. Android outputs Kotlin bindings and `libboop_social.so` for each requested ABI. The iOS build outputs Swift bindings and `BoopSocialFFI.xcframework`. Keep the SDK's native library and symbols separate from other native SDKs in the app.

## Redistribution

The SDK source is Apache-2.0. Apache-2.0 source can be included in a GPL-3.0 application. [Apache Software Foundation compatibility guidance](https://www.apache.org/licenses/GPL-compatibility.html)

The pinned NostrDB repository carries an MIT license file, and its Rust crate manifest declares GPL-3.0-or-later. Until that discrepancy is clarified upstream, treat linked artifacts as GPL-covered. When redistributing native binaries, comply with GPLv3's corresponding-source requirements and include the applicable third-party licenses and notices. [Pinned crate manifest](https://github.com/orielhaim/nostrdb-rs/blob/edb2835eb6f2ab3a609000007b730f4cbfee7983/nostrdb_rs/Cargo.toml) · [Repository license](https://github.com/orielhaim/nostrdb-rs/blob/edb2835eb6f2ab3a609000007b730f4cbfee7983/LICENSE)
