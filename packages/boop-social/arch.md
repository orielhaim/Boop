# Boop Social architecture

Boop Social is an offline-first, standalone Rust SDK for public Nostr activity. Its Rust and UniFFI APIs provide feeds, threads, profiles, search, publication, lists, moderation, and notifications. Applications supply an identity and lifecycle policy. They do not need a separate backend or protocol implementation.

## Native ownership and security

Social and MarmotKit are independently compiled native libraries. Each owns its runtime, networking, databases, and bindings. Kotlin and Swift compose them using typed UniFFI calls. Social has no MDK dependency and never receives or stores the Nostr secret key.

A `SocialEngine` locks its application-private storage root. The active session is bound to one account, one generation, and an asynchronous host signer. The host receives purpose-specific unsigned events and returns signatures. Social verifies each signature against the exact event and rechecks authorization at the point of use. The SDK does not hold a database transaction across a host call.

The session admits network and presentation work while enabled, foreground, and unlocked. Revocation cancels work and invalidates native handles. Retirement drains outstanding operations before closing the store. Shutdown continues after a waiting caller is cancelled. Boop serializes Social activation with account transitions in the native host. A pending cleanup record survives an interrupted account removal and allows deletion of the Social store and wrapped storage key after MDK has removed the account. A session can retire without stopping the independent messaging runtime.

MDK owns the profile, follow, relay, and mute state it writes. The host exposes the authoritative head and encrypted mute entries from one revision. Standalone hosts can let Social publish its own replaceable state. Public Social mutes and MDK messaging blocks are distinct policies.

## Storage and committed observation

NostrDB indexes admitted, signed public events. Rust decodes native notes through transaction-scoped reads. SQLCipher owns durable application state, including drafts, publication and identity receipts, retained list heads, withdrawal evidence, notification read state, and synchronization checkpoints. A separate random device storage key protects each account. Social never derives it from a Nostr secret.

The SDK creates its current encrypted schema in one transaction. Intermediate development schemas are unsupported. An incompatible store fails to open and remains on disk. This version check does not touch the Marmot data directory. Account removal is the explicit way to erase a Social store.

NostrDB enqueue success establishes admission only. Ingestion installs an exact-ID subscription and confirms the event in a fresh read transaction. A deadline after enqueue leaves an unconfirmed commit. A later attempt checks for the event before re-enqueueing. Verified account list heads and withdrawals enter SQLCipher before enqueue so they survive a pending write or cache reset. Relay coverage advances only after verifying the corresponding committed records and provenance.

A native subscription wakes observers for both immediate and late commits. Windows share a bounded commit cursor and reproject when relevant events change. A saturated cursor or a cache replacement invalidates incremental reads. Graph changes also wake notification consumers even when they create no inbox row.

The native pruning path keeps account-authored events, current relationship heads, and the recent notification horizon. It verifies retained event IDs before switching directories, and keeps the previous database for crash recovery. Restoring an older database clears relay coverage. Cache generations prevent work against a replaced database from claiming current coverage. Private storage exhaustion leaves existing work intact. Callers can free terminal receipts and discard drafts to reuse space.

## Relay routing and synchronization

Read and write roles belong to public Social relays. Discovery resolves NIP-65 declarations using bounded author batches and cooldowns. Gossip selects each author's outbox from the verified declaration heads in NostrDB. SQLCipher holds relay preferences and discovery cooldowns. Checked relay hints and configured relays supply fallback routes. Wide follow lists are grouped into scheduled relay scopes. Concurrency limits apply to active connections and subscriptions.

The transport accepts validated public endpoints over TLS. DNS results are checked and the connection uses an admitted address with the original TLS server name. Relay redirects are disabled. Development loopback requires explicit opt-in. Social opens anonymous connections and does not answer NIP-42 challenges.

Historical synchronization uses download-only NIP-77 where available and bounded REQs otherwise. Results distinguish confirmed coverage, partial ranges, relay failure, and unconfirmed local writes. EOSE describes one request on one relay. Each relay and normalized filter has an independent checkpoint. A saturated second can remain a gap while later ranges are read. Live work uses bounded leases and resumes from verified progress. Historical catch-up handles live interruptions. A missing or unattempted range is incomplete.

## Publication and identity

Typed composition builds posts, replies, quotes, reposts, reactions, and polls. Encrypted drafts use the same composition and publication pipeline. Publication binds an operation token to a fingerprint, signs once, and saves the exact event before attempting network delivery. Each relay has its own durable acknowledgement and retry state. Missing acknowledgements can leave publication uncertain. An accepted relay acknowledgement remains accepted if local cache insertion fails. The worker retries insertion using the saved signed event.

Identity and list edits take an expected head or explicit initialization. A standalone edit requires an authoritative relay read before replacing a head. A host-owned edit takes its base evidence from the host and delegates the write. After uncertain dispatch, recovery compares one authoritative snapshot with the saved base and intended edit. A verified empty base can be followed by a first head. An inconclusive read preserves the receipt without submitting another mutation. Completion, no change, and queued publication have distinct typed outcomes.

Local removal, withdrawal, and remote publication have separate meanings. Social accepts author-verified NIP-09 requests as local visibility changes. It does not send remote deletion requests or promise to retract events after publication. Expiration affects local visibility. It carries no remote erasure guarantee.

## Windows, graph, moderation, and inbox

Feed and thread windows project a cache snapshot and expose ordered revisions. Clients can resume from their last applied revision. The SDK returns a snapshot when a delta is unavailable. Pagination resolves timestamp ties using event IDs and keeps the visible anchor when late events arrive. Reply context uses typed references and distinguishes missing ancestry from detached branches.

Following queries the full verified contact list in batches. Discover uses bounded second-degree expansion and ranks by observed mutual connections. Search refreshes its local graph before ranking. It can query a small set of explicitly selected read relays via NIP-50, with separate relay and local coverage. Local relationships and counts describe what the SDK has observed.

Moderation combines shared block snapshots, public and encrypted mutes, and local policy. It applies a complete policy before exposing a projection. The public archive can retain suppressed events. Private bookmark projections bind decrypted entries to the active retained head, revoke previous projections when it changes, and resolve those references only from the local cache.

The notification inbox consumes native commits and recovers from a durable horizon after gaps. It resolves missing sources and targets separately from relay coverage. A missing cache record is retryable. A confirmed policy or protocol exclusion can suppress delivery. Delivery checks current eligibility, read state, and authorization. Durable delivery state distinguishes success, unavailable permissions, and temporary failure.

## Content and public media

The SDK returns typed document nodes, profiles, engagement, relationships, and visibility. Plain notes and long-form Markdown preserve their respective text rules. Presentation resolves public Nostr references and keeps encoded secret identifiers out of the view.

NIP-92 composition and presentation use canonical URLs and assign each inline occurrence to one attachment. When a URL includes punctuation trimmed by Linkify, the longest matching signed URL claims the occurrence. If its integrity metadata is invalid, the SDK omits that attachment. Hashless downloads use the original URL. A fallback or mirror requires a known SHA-256 digest and successful verification.

The pinned `nostr-blossom` dependency owns public transfers and authorization. Social owns HTTPS admission, DNS pinning, deadlines, staging files, and leases. Upload authorization binds one hash to one server. Staging is bounded and account-scoped. An append can commit before cancellation is observed, so the current staged length determines where to resume. An uncertain upload can have reached the server. Public media handles cannot access private Marmot attachments.

## Build and verification

The standalone crate builds without Boop or an MDK checkout. The native build scripts pair generated bindings with audited binaries, record effective build inputs and exact artifact hashes, and verify each requested Android ABI. Boop packages Social and MDK as separate shared libraries with isolated native symbols. The [SDK README](README.md) provides the host API, resource limits, build commands, and supported protocol details. The [Boop development guide](../../DEVELOPMENT.md) provides the Android coexistence fixture and platform verification rules.
