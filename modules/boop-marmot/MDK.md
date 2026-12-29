# MarmotKit in Boop

[mdk.json](mdk.json) pins MDK 0.25.0 and the Git tree produced by [Boop's patch](mdk-0.25.0.patch). Kotlin, Swift and the native libraries must use that same tree. The [0.24 guide](https://github.com/marmot-protocol/mdk/blob/v0.25.0/docs/integration/0.24.0.md), [0.25 guide](https://github.com/marmot-protocol/mdk/blob/v0.25.0/docs/integration/0.25.0.md), [0.24 changes](https://github.com/marmot-protocol/mdk/blob/v0.25.0/docs/release/0.24.0.md), [0.25 changes](https://github.com/marmot-protocol/mdk/blob/v0.25.0/docs/release/0.25.0.md) and [UniFFI contract](https://github.com/marmot-protocol/mdk/blob/v0.25.0/crates/marmot-uniffi/README.md) describe the upgrade.

## Storage and account lifetime

Upgrade all processes opening the account together. Stop the old runtime and release native handles before reopening the same account root with the same platform keyring. MDK migrates the SQLite account schema from 0247 through 0264 and then 0269. Never downgrade a migrated store. Keep protocol tables in MDK. Boop keeps its own account database and device-sealed records. Cache version 8 forces the chat list to rebuild because the previous Boop projection and upstream both used version 7.

The protected session binds its clients to one account. Native admission checks the signer, session and handle generation. The device controller subscribes before reading projections and keeps watching for unlink during App Lock. Catch-up registers a local completion subscription before starting the identified pass. Completion means the matching pass drained through the notification stream. It cannot prove universal relay coverage or delivery to another device. There is no FCM or APNs registration.

Keep the platform signer and the reviewed, one-use native import handle. MDK checkpoints onboarding and stores the key. Authenticate raw exports. Bound NIP-49 import costs before decryption. Recovery words belong to a separate history backup ceremony. Clear them before requesting the two positions and cancel setup on blur, background or lock. Keep background backup admission closed until current Wi-Fi and charging conditions are available.

## Post-quantum groups and device trust

- Use the runtime's default operated suites and all automatic ReInit tiers. MDK decides whether each member and group qualifies. Display the projected encryption status. A classical chat can remain classical while a peer cannot upgrade. A new linked device group starts at 0x0020.
- MDK authenticates and stitches successors, carries history and draft state, and resolves the original media secrets. The small `conversationSuccessors` binding exposes its persisted chat links. Never infer continuity from a title or member set and never stitch a device group in Boop.
- Load the links before exposing a ready session and refresh on group, history, subscription and catch-up changes. Keep the earliest linked ID for local preferences, call history, sealed downloads, transcripts, cached text and queue ordering. Keep ReInit notices in the timeline without moving the inbox row, replacing the last message or adding unread activity. Read existing records under every authenticated alias without changing their associated data. Resolve the current ID when sending or signaling. Merge local hides, listens and pins in one transaction.
- A pending successor suspends sending. Dismissing a missing successor can discard the pending resumption secret. Require explicit acknowledgement and recheck the same group and status. Only MDK may confirm a replacement peer key. Compare both fingerprints through a separate trusted channel. Re-read the alert before confirming the exact observed value. A missing replacement cannot clear a pin.
- Show link activity, security status, mismatch reports, sign-in decisions and typed refusals from MDK. Keep the account and group recovery notices separate. Acknowledge only the displayed occurrence and refresh after a stale decision. Keep restored messages labelled with their source.

## Messaging and lifecycle

Boop seals offline and scheduled work until MDK can durably admit it. Use native tagged text and replies, `submitTaggedPoll` and `sendCustomEventToMembersWithClientToken`. Preserve the token and record admission before another bridge call. A missing receipt after admission cannot create a fresh submission. Reconcile the timeline echo separately from relay and recipient acknowledgements. Capture the permitted accounts for Open Later and location at composition. A membership refusal requires a new action. Keep expiring call announcements on their own subscription.

MDK owns message windows, invitation execution, per-recipient delivery, retention deadlines and unread deferrals. The active account schedules one sweep timer and replans after changes. Hide expired content immediately. Show mention-only notifications independently of a temporary mute. Review an external ratchet tree's unverified hosts, size and expiry in Requests. Check inbox privacy and the current offer again before accepting. Declining makes no download request.

Use native reference decoding in the appropriate context. Treat relay hints as untrusted. Render only Markdown actions MDK marked safe and keep inert spans inert, including their children. Preserve original message bytes. Keep profile refreshes batched and image access subject to avatar privacy. Only visible, eligible content in a foreground, unlocked chat can drive automatic previews or translation.

## Relays and networking

Use the neutral deployment with the user's general, discovery, inbox and media choices. Before starting setup, show `accountSetupDestinations` for the exact declarations and bootstrap or discovery list. The preview is local. For a reviewed import, include the saved account's restrictions and explain that its own published lists can add relays. Store the account's selected-relays-only preference in MDK. It controls additional public indexes and setup fallback. A restricted lookup can miss a signed list and must not overwrite it. It does not grant permission to read a published inbox.

Intersect local subscriptions and recovery with the selected account's permitted chat reads. A missing declaration may use approved local routes. An empty published list, a disjoint list, an empty grant or no selected account yields no reads. Filter authenticated health probes before the probe limit. Keep NIP-65 and pairing publication routes separate. Use native NIP-11 capabilities, persisted observations, warnings and dismissal rules. Inspect the exact proposal before signing. Probe a new inbox first, retain the temporary call handoff, and check both publication outcomes. A partial result requires another review. Never turn a proposed relay into a local permission.

The builder disables analytics and telemetry exporters. Boop does not configure a push service. MDK's installation-wide required SOCKS5 policy can fail closed for MDK connections and use Tor resolution. Social, WebRTC, call signaling, public downloads and independent HTTP clients have separate paths. Boop offers no global proxy switch. See [MDK network policy](https://github.com/marmot-protocol/mdk/blob/v0.25.0/crates/marmot-uniffi/src/network.rs).

[NIP-46 onboarding](https://github.com/marmot-protocol/mdk/blob/v0.25.0/crates/marmot-uniffi/README.md#nip-46-accounts) now includes versioned permission review and a listening pairing offer. Boop still requires a local signer for its identity lifecycle. Adding remote accounts needs permission review, cancellation and credential revocation across Social and calling, and separate export, replacement and recovery behavior. Do not silently request remote grants.

## Social identity

Use [the Social host callbacks](../../packages/boop-social/docs.md) for kind 0, kind 3, kind 10002 and kind 10000. Social validates a lossless edit and records its request. MDK reads a verified head, applies the expected-base check under the writer lock, orders replaceable events, allocates timestamps, signs, publishes and updates its directory. Reuse the onboarding profile merge and native publication paths. Preserve unknown fields, foreign tags and directional relay roles. Treat incomplete reads and older heads as unavailable. Keep private mute tags encrypted and Social muting independent of chat blocking.

## Media

Follow [attachment access and acquisition](https://github.com/marmot-protocol/mdk/blob/v0.25.0/crates/marmot-uniffi/ATTACHMENT-ACCESS.md). Host-managed demand and Never for every automatic attachment class preserve explicit Download on a live accepted message. Remote avatars have an independent policy. Use MDK transfer state, verification and safe handoff filenames. Display a sender's sanitized display name. Decode inline only when the verified class and kind permit it. Warn before opening a mismatch, an unrecognized file or runnable content. Release leases on removal or retirement.

The sealed offline source authenticates the account, operation and slot and streams into MDK. Supply only permitted Blossom servers in preference order and apply the configured mirror budget. MDK owns retry pacing, timeout, failover, encryption, upload and mirroring. Cancellation must settle before cleanup. Never stage plaintext in the offline queue.

Use the attachment index in the encrypted message's `boop-media` tag. The final field can be `spoiler` for an image. Preserve it when forwarding that image, including from an album. Chat polls stay with the original message and cannot be forwarded.

Render an opaque cover in place of the thumbnail. A remote image needs an explicit Download action on the live, accepted attachment. Show normal transfer progress above the cover through verification. A local preview can decode under the cover after file review. Reveal only on a separate tap, once the decoder has displayed that exact file. Removing the local copy restores the download step.

## Sharing a contact

Send a kind 9 chat with the exact body `👤 nostr:<npub>`, using the existing tagged text or tagged reply submission. Include `["boop-contact","1"]` and the usual submission nonce. The address is a [NIP-21 URI](https://github.com/nostr-protocol/nips/blob/master/21.md). Other clients can display the address. No relay hints, local names, photos or contact preferences belong in the event.

The pinned SDK's prepared timeline, reply previews, search results and inbox do not all expose application tags. Recognize only the complete marked body with a validated public key. A standalone URI and an ordinary mention stay text. The original bytes remain available for search and history. A forward constructs a new share from the public key.

Resolve names and avatars in the viewing account. Only a visible, accepted, live message in a focused, unlocked conversation can start a refresh for its shared identity. Recheck both the author and the shared identity before work starts. A manual image request authorizes one photo URL for that card. It never requests a banner or persists profile-wide consent. Local contact creation is independent of follows, invitations and calls.

Run `MarmotRelayTest#contactShareSurvivesPreparedHistoryReplySearchAndDeletion` with the local relay to exercise tagged submissions, prepared projections, restart, replies, reactions, search and deletion.

## What the patch supplies

- The reviewed import handle, bounded backup decoding and native account signing and NIP-04/44 operations.
- Signed identity head and edit adapters, sparse profile clearing, and shared mute and block publication with durable retry.
- Active-account worker isolation, local inbox permissions and the read-only projection of authenticated conversation successors.
- Authenticated sealed file input, configured upload destinations and explicit transfer capacity checks. Boop metadata stays inside the encrypted event.
- Authenticated system activity, custom kinds 24881 and 24883, and single-attachment voice and round-video annotations. Exclude the short-lived call kind 24884.
- Regression tests for these integration boundaries.

Poll and member-restricted submission bindings come from upstream. The Android builder uses the upstream [marmot-uniffi-bindgen package](https://github.com/marmot-protocol/mdk/tree/v0.25.0/crates/marmot-uniffi/bindgen). Generated artifacts live in ignored build directories. On Windows generate Kotlin from each unstripped target, compare the results and then strip and validate the libraries. The Apple packaging script combines generated Swift with the upstream cancellation support.

## Reproduce the dependency

1. In a clean MDK checkout, detach at the commit in `mdk.json`. Use LF line endings and run `git apply --index --whitespace=error <absolute-patch-path>`. Check that `git write-tree` equals the pinned tree.
2. Edit and test the MDK source in that checkout. Stage the reviewed paths there. Run `git diff --cached --check`, then regenerate the single patch with `git -c diff.suppressBlankEmpty=true diff --cached --binary --output=<absolute-patch-path> HEAD`. Record the new tree from `git write-tree`.
3. From Boop run `bun scripts/fetch-marmotkit.ts android x86_64` for an emulator or select the release ABIs. [The builder](../../scripts/fetch-marmotkit.ts) checks the source, verifies required outputs, and hashes the native libraries and generated bindings together. The first build needs network access. Rebuild the [native development client and fixtures](../../DEVELOPMENT.md#android-relay-and-media-fixtures) after changing the pin.

## Verify the integration

Run the following in a disposable checkout of the patched MDK tree. MDK's [CI configuration](https://github.com/marmot-protocol/mdk/blob/v0.25.0/.github/workflows/ci.yml) uses `test-policy-overrides` so tests can advance convergence and maintenance without waiting for production delays. Never compile that feature into Boop.

```sh
cargo test --locked -p storage-sqlite --lib
cargo test --locked -p marmot-uniffi --lib
cargo test --locked -p marmot-app --lib --features test-policy-overrides
cargo test --locked -p marmot-app-tests --features test-policy-overrides --test app --test relay_runtime -- --test-threads=1
cargo test --locked -p cgka-conformance-simulator --features test-policy-overrides --test app_runtime_journeys -- public_app_reinit_auto_upgrade_moves_a_direct_message_and_a_group_to_one_post_quantum_successor pq_md_02_staggered_reinit_upgrade_across_devices_and_restart pq_md_05_push_v2_kem_hold_and_reinit_unblock --test-threads=1
```

For migration testing, create a disposable encrypted 0.23 account with a message history, pin, mute, draft, durable send receipt and sealed offline file. Stop that runtime, duplicate its storage and supply the same test key store to the upgraded runtime. Reopen twice. Check that replaying the same client token returns the original ID, the offline file works without the picker source, and the inbox still shows the last message after ReInit. Test downgrade refusal on a separate copy. Keep the original and all user accounts out of the test.

Run the [Android fixtures](../../DEVELOPMENT.md#android-relay-and-media-fixtures) with both local relays and both local Blossom servers. Verify that the APK packages the same native library as the tested bindings.
