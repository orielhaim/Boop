# Boop Social architecture

Boop Social is an offline-first, standalone Rust SDK for public Nostr activity. Its Rust and UniFFI APIs provide feeds, threads, profiles, search, publication, lists, moderation, and notifications. Applications supply an identity and lifecycle policy. They do not need a separate backend or protocol implementation.

## Native ownership and security

Social and MarmotKit are independently compiled native libraries. Each owns its runtime, networking, databases, and bindings. Kotlin and Swift compose them using typed UniFFI calls. Social has no MDK dependency and never receives or stores the Nostr secret key.

A `SocialEngine` locks its application-private storage root. The active session is bound to one account, one generation, and an asynchronous host signer. The host receives purpose-specific unsigned events and returns signatures. Social verifies each signature against the exact event and rechecks authorization at the point of use. The SDK does not hold a database transaction across a host call.

The session admits network and presentation work while enabled, foreground, and unlocked. Revocation cancels work and invalidates native handles. Retirement drains outstanding operations before closing the store. Shutdown continues after a waiting caller is cancelled. Boop serializes Social activation with account transitions in the native host. A pending cleanup record survives an interrupted account removal and allows deletion of the Social store and wrapped storage key after MDK has removed the account. Cleanup can be repeated after its marker is cleared because the host checks that the account is absent before removing anything. A session can retire without stopping the independent messaging runtime. Native authorization binds each callback to its Social generation and policy revision, including the final dispatch of notifications and delegated identity work.

MDK owns the profile, follow, relay, and mute state it writes. The host exposes the authoritative head and decrypted mute entries from one revision. Standalone hosts can let Social publish its own replaceable state. Public Social mutes and MDK messaging blocks are distinct policies.

## Storage and committed observation

NostrDB indexes events after Rust checks their public kind, envelope, signature and kind-specific payload. Storage owns the native note decoder. Transaction-scoped reads reject rumors and unsupported kinds without revalidating encrypted list payloads on each projection. Durable event JSON is validated again when reloaded from SQLCipher. A separate random device storage key protects drafts, publication and identity receipts, retained list heads, withdrawal evidence, notification read state, and synchronization checkpoints.

The SDK creates its current encrypted schema in one transaction. Intermediate development schemas are unsupported. An incompatible store fails to open and remains on disk. This version check does not touch the Marmot data directory. Account removal is the explicit way to erase a Social store.

NostrDB enqueue success establishes admission only. Ingestion installs an exact-ID subscription and confirms the event in a fresh read transaction. A deadline after enqueue leaves an unconfirmed commit. A later attempt checks for the event before re-enqueueing. Verified account list heads and withdrawals enter SQLCipher before enqueue so they survive a pending write or cache reset. Relay coverage advances only after verifying the corresponding committed records and provenance.

The pinned NostrDB writer notifies subscriptions about new notes after commit. Its separate relay metadata write has no subscription notification. Duplicate events that add relay provenance still need bounded transaction reads before synchronization can advance coverage. A native metadata commit signal would allow this path to wait on the writer directly.

A native subscription wakes observers for both immediate and late commits. Windows share a bounded commit cursor and reproject when relevant events change. A saturated cursor or a cache replacement invalidates incremental reads. Graph changes also wake notification consumers even when they create no inbox row.

The native pruning path keeps account-authored events, current relationship heads, and the recent notification horizon. It verifies retained event IDs before switching directories, and keeps the previous database for crash recovery. Restoring an older database clears relay coverage. Cache generations prevent work against a replaced database from claiming current coverage. Private storage exhaustion leaves existing work intact. Callers can free terminal receipts and discard drafts to reuse space.

## Relay routing and synchronization

Read and write roles belong to public Social relays. Discovery resolves NIP-65 declarations using bounded author batches and cooldowns. Gossip selects each author's outbox from the verified declaration heads in NostrDB. SQLCipher holds relay preferences and discovery cooldowns. Checked relay hints and configured relays supply fallback routes. Discovery uses the primary operation's route selection to reserve time for cached outboxes, relay hints, configured routes and publication recipients. It checks routes again after discovery. Wide follow lists are grouped into scheduled relay scopes. Concurrency limits apply to active connections and subscriptions.

The transport accepts validated public endpoints over TLS. DNS results are checked and the connection uses an admitted address with the original TLS server name. The preferred address retains its handshake deadline while other slots stagger and rotate through the remaining validated addresses. Relay redirects are disabled. Development loopback requires explicit opt-in. Social opens anonymous connections and does not answer NIP-42 challenges.

Historical synchronization uses download-only NIP-77 where available and bounded REQs otherwise. Results distinguish confirmed coverage, partial ranges, relay failure, and unconfirmed local writes. EOSE describes one request on one relay. Each relay and normalized filter has an independent checkpoint. A saturated second can remain a gap while later ranges are read. Live work uses bounded leases and resumes from verified progress. Historical catch-up handles live interruptions. A missing or unattempted range is incomplete.

Poll windows schedule NIP-88 vote reads on the poll's declared relays. Vote scopes use the same historical scheduler and committed coverage as the feed, with their own poll ID and time range. Local projections apply that time range before selecting vote candidates. An unavailable declared route keeps window synchronization incomplete. New votes require at least one admitted declared relay. Vote totals describe the latest valid locally observed response for each author.

## Publication and identity

Typed composition builds posts, replies, quotes, reposts, reactions, and polls. Encrypted drafts use the same composition and publication pipeline. Publication binds an operation token to a fingerprint, signs once, and saves the exact event before attempting network delivery. Each relay has its own durable acknowledgement and retry state. Missing acknowledgements can leave publication uncertain. An accepted relay acknowledgement remains accepted if local cache insertion fails. The worker retries insertion using the saved signed event.

Identity and list edits take an expected head or explicit initialization. A standalone edit requires an authoritative relay read before replacing a head. A host-owned edit takes its base evidence from the host and delegates the write. After uncertain dispatch, recovery compares one authoritative snapshot with the saved base and intended edit. A verified empty base can be followed by a first head. MDK retains the timestamp and ID of verified identity heads. An inconclusive read preserves the receipt. MDK can resume the exact signed mute event when it still ranks ahead of the authoritative head. A messaging block can carry an unresolved Social edit forward into its own successor under the same account lock. Completion, no change, and queued publication have distinct typed outcomes.

Local removal, withdrawal, and remote publication have separate meanings. Social checks the signer for NIP-09 requests. An exact event ID applies regardless of the target timestamp. A coordinate applies through the request's timestamp. Compaction keeps withdrawal evidence, and the account's own evidence also survives an explicit cache reset. Social only changes local visibility.

## Windows, graph, moderation, and inbox

Feed and thread windows project a cache snapshot and expose ordered revisions. Clients can resume from their last applied revision. The SDK returns a snapshot when a delta is unavailable. Pagination resolves timestamp ties using event IDs and keeps the visible anchor when late events arrive. Reply context uses typed references and distinguishes missing ancestry from detached branches.

Following queries the full verified contact list in batches. Discover rotates the authors it refreshes on relays. Local graph knowledge comes from cached follow heads independently of this sampling. Discover excludes blocked and muted authors before filling its ranked result limit. Search ranks against the same graph and can query a small set of explicitly selected NIP-50 relays. Relationship distance and coverage describe observed edges. A distance restriction with insufficient evidence fails closed and has its own visibility state.

Search records which candidates matched the initial local query before issuing relay requests. Each result exposes that observation and its verified relay sources. Search releases its local read transaction before starting network work. If the cache changes during the search, the final projection reads the new cache and marks affected relay coverage interrupted.

Moderation combines shared block snapshots, public and encrypted mutes, and local policy. It applies a complete policy before exposing a projection. The public archive can retain suppressed events. Private bookmark and own follow-set projections bind decrypted entries to the retained head and revoke previous projections when it changes. Encrypted bookmark references and encrypted follow-set authors only query the local cache. A mixed follow-set window synchronizes its public author filters and keeps derived requests local.

The notification inbox consumes native commits. Startup, commit gaps and cache replacement use the same bounded local recovery, including mentions encoded in post content. Recovery classifies events through the same path as live commits. It resolves missing sources and targets separately from relay coverage. Missing cache records and unavailable graph evidence remain retryable. Delivery checks current eligibility, read state, and authorization. Durable delivery state distinguishes success, unavailable permissions, and temporary failure.

## Content and public media

The SDK returns typed document nodes, profiles, engagement, relationships, and visibility. Plain notes and long-form Markdown preserve their respective text rules. Composition, parsing, search and moderation use the same hashtag syntax and Unicode folding. Presentation resolves public Nostr references and keeps encoded secret identifiers out of the view.

NIP-92 composition and presentation use canonical URLs and assign each inline occurrence to one attachment. When a URL includes punctuation trimmed by Linkify, the longest matching signed URL claims the occurrence. If its integrity metadata is invalid, the SDK omits that attachment. Hashless downloads use the original URL. A fallback or mirror requires a known SHA-256 digest and successful verification.

The pinned `nostr-blossom` dependency owns public transfers and authorization. Social owns HTTPS admission, DNS pinning, deadlines, staging files, and leases. Upload authorization binds one hash to one server. Staging is bounded and account-scoped. An append can commit before cancellation is observed, so the current staged length determines where to resume. An uncertain upload can have reached the server. Public media handles cannot access private Marmot attachments.

## Build and verification

The standalone crate builds without Boop or an MDK checkout. The native build scripts pair generated bindings with audited binaries, record effective build inputs and exact artifact hashes, and verify each requested Android ABI. Boop packages Social and MDK as separate shared libraries with isolated native symbols. The [SDK README](README.md) provides the host API, resource limits, build commands, and supported protocol details. The [Boop development guide](../../DEVELOPMENT.md) provides the Android coexistence fixture and platform verification rules.
