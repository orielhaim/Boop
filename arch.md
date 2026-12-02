# Boop Social & Modular Application Architecture

## Objective

Evolve Boop into a modular, decentralized communication and social application built around a single Nostr identity.

Boop will provide three independently configurable core features:

- Chats: private, end-to-end encrypted communication using Marmot and MLS.
- Calls: authenticated peer-to-peer voice and video communication.
- Social: a public, interoperable Nostr social experience inspired by X.

Users must be able to enable, disable, and arrange these features according to their preferences.

Boop must work naturally as a standalone messenger, a calling application, a Nostr social client, or any combination of these.

The introduction of Social must not compromise the existing messaging experience, security model, performance, visual quality, or decentralization principles.

## Architectural principles

- One identity and one authoritative native signer per account.
- Independent messaging, calling, and social runtimes.
- No mandatory Boop-operated backend.
- No centralized recommendation or analytics infrastructure.
- Local-first storage and presentation.
- Standard Nostr interoperability.
- Explicit security and authorization boundaries.
- Native-first performance.
- No duplicate implementations of existing SDK functionality.
- No misleading guarantees about decentralized network behavior.
- Complete feature deactivation rather than cosmetic hiding.
- Shared design components without unnecessary coupling between features.

Read `AGENTS.md`, `DEVELOPMENT.md`, `DESIGN-SYSTEM.md`, and `packages/boop-social/docs.md` before implementation.

The existing implementation is the starting point. Inspect the actual code and installed dependencies before making architectural changes.

## Target architecture

```text
Boop Application
│
├── Shared application shell
│   ├── Navigation
│   ├── Features & Layout
│   ├── Settings
│   ├── People
│   ├── Identity
│   ├── Security
│   └── Shared media infrastructure
│
├── Chats
│   └── MarmotKit / MDK
│
├── Calls
│   └── Nostr signaling / WebRTC
│
└── Social
    └── boop-social
        ├── SocialEngine
        ├── SocialSession
        ├── SocialWindow
        ├── NostrDB
        ├── Encrypted private storage
        └── Relay networking

All features share the protected account lifecycle
and the authoritative MDK-backed identity.
```

The Social SDK is already implemented in `packages/boop-social`.

Treat it as the authoritative implementation of public social protocol behavior, event storage, feed projections, social graphs, publication, moderation, and synchronization.

React Native must consume the SDK rather than create another social engine.

---

# Phase 1: Modular application foundation

## 1.1 Unified feature configuration

Introduce a single account-scoped feature configuration service.

Support the following stable feature identifiers:

```typescript
type FeatureId = "chats" | "calls" | "social";
```

The configuration must describe:

- Enabled state of every feature.
- Preferred feature order.
- Dock section arrangement.
- Whether Calls appears within People or as a separate primary tab.
- Preferred launch destination.

Use the existing account database and preference infrastructure.

Do not introduce another persistent storage mechanism.

Configuration must be validated, reactive, durable, and isolated per account. Keep persisted preferences as the source of truth.

Expose feature selectors and hooks through the existing protected account context.

Feature consumers must not maintain independent copies of enabled state.

### Migration

Migrate existing preferences, including:

- `chat.enabled`
- `calls.separate-tab`
- `calls.default-screen`

Preserve the existing effective Chats enabled state and launch preference.

Calls remain enabled by default because existing installations already support calling, regardless of whether they previously displayed a separate Calls tab.

Social remains disabled by default until deliberately enabled.

Migrate the existing separate Calls tab choice into the new layout model. Remove the legacy keys after migration so only the new configuration drives navigation.

Preserve unrelated chat presentation and privacy preferences.

## 1.2 Features & Layout settings

Introduce a new top-level Settings category:

**Features & Layout**

Hebrew localization:

**תכונות ופריסה**

The screen contains three areas.

### Features

Provide independent switches for:

- Chats
- Calls
- Social

Explain the purpose of each feature and what disabling it means.

Move the existing Chats enable/disable control out of Privacy.

Move navigation-related preferences out of Calls settings.

Keep actual calling preferences, chat appearance, and privacy policies in their appropriate existing categories.

### Layout

Provide a native-feeling, interactive arrangement editor for enabled features.

Support:

- Reordering visible destinations within the primary navigation section.
- Showing Calls within People or as a separate primary tab when Calls is enabled.
- Moving the dedicated Social section before or after the primary navigation section.
- Selecting the preferred launch destination independently of visual order.
- Restoring the default arrangement.
- Preserving feature positions when features are temporarily disabled.

Use existing gestures, animations, haptics, design tokens, and accessibility conventions.

Provide accessible alternatives to drag-and-drop.

The layout editor must accurately represent the real application dock. Its preview and the actual dock must derive from the same layout configuration.

Do not implement arbitrary interleaving that would split the primary navigation section into additional disconnected capsules.

### Feature behavior

Changes must take effect immediately without restarting the application.

Disabling a feature does not:

- Delete account data.
- Delete messages or drafts.
- Unfollow people.
- Remove published posts.
- Revoke the user's identity.
- Change another feature's enabled state.

Re-enabling a feature restores its existing local state and resumes authorized synchronization.

## 1.3 Bottom dock redesign

Extend the existing Liquid Glass bottom dock from two sections to three sections when Social is enabled.

Default logical arrangement:

```text
┌────────────────────────┐  ┌────────┐  ┌─────────┐
│ Chats   People  Calls¹ │  │ Social │  │ Profile │
└────────────────────────┘  └────────┘  └─────────┘

¹ Calls appears here only when configured as a separate tab.
```

### Primary navigation section

Contains:

- Chats, when enabled, with its existing inbox, unread, and attention indicators.
- Calls, when enabled and configured as a separate tab.
- People, as a shared application destination.

When Calls is enabled and integrated into People, show its call history in People's Calls section. Allow the preferred launch destination to open that section.

When Calls has its own tab, remove the duplicate Calls section from People. Preserve relevant contact calling actions whenever Calls is enabled.

### Social section

Social must occupy its own independent glass capsule.

It must have:

- Its own selected state.
- Access to the Social Following destination.
- Proper transitions to and from other destinations.
- Independent layout positioning.

Keep Social outside the primary navigation strip.

When inactive, Social is a compact, icon-only capsule. Selecting Social collapses the primary section and centers the larger Social icon and label together in the expanded capsule. The collapsed primary section returns to the most recently selected available primary destination.

Use the same glass morphing, reflections, refraction, and spring motion as Profile. Only one section owns the expanded space at a time. Opening Profile takes the expanded space, and closing it restores the selected destination's layout. Tapping Social while Profile is expanded closes Profile and opens Social in the same interaction.

When Social is disabled, remove its section completely and redistribute the available space.

### Profile section

Preserve the existing profile and account section, including:

- Account avatar.
- Expandable account actions.
- Settings access.
- QR access.
- Existing morphing behavior.

The account section remains available regardless of feature configuration.

### Geometry and rendering

Refactor the existing dock architecture to support dynamic sections.

Inspect and reuse:

- `expandable-dock.tsx`
- `dock-geometry.ts`
- `dock-motion.tsx`
- `dock-morph.tsx`
- `directional-tabs.tsx`
- `tab-travel.ts`
- `react-native-liquid-engine`
- Existing GlassyUI infrastructure

Replace assumptions that every navigation item occupies an equally sized slot in one continuous strip.

Derive geometry, hit testing, selection movement, drag interaction, and navigation transitions from a shared section layout model.

Use the same physical slot center for the primary selection highlight and its icon, including during pressure and drag. Resolve a touch against the visible sections at touch-down and keep its destination stable while the glass morphs. Start visual navigation feedback independently of Social feed synchronization.

Use stable route and feature identifiers instead of treating numeric indices as permanent identities.

Preserve all existing visual and interactive behavior:

- Liquid Glass refraction.
- Chromatic aberration.
- Lighting and reflections.
- Lens distortion.
- Shape fusion and morphing.
- Selection movement.
- Spring animations.
- Scroll-driven minimization.
- Expanded profile behavior.
- Gesture responsiveness.
- Haptic feedback.
- Keyboard avoidance.
- Reduced-motion behavior.
- Protected-content rendering restrictions.

Do not replace the existing dock with a conventional tab bar.

Use the existing reference implementation and current glass engine capabilities.

Reference:

https://github.com/rit3zh/expandable-bottom-tabs

The new section must look and behave as a natural extension of the existing dock, not an independently styled button placed beside it.

Coordinate with any concurrent Liquid Glass Engine or dock refactoring work. Do not overwrite or regress unrelated changes.

### Responsive layout

Support:

- Small phones.
- Large phones.
- Tablets.
- Different safe areas.
- Light and dark themes.
- LTR and RTL.
- Every enabled feature combination.
- Account expansion.
- Scroll minimization.
- Rapid feature and layout changes.

Remove disabled sections instead of leaving empty capsules or gaps.

Do not shrink touch targets below accessible sizes.

## 1.4 Navigation architecture

Introduce a shared feature-aware navigation model.

The following must derive from the same active layout:

- Registered or accessible destinations.
- Dock items and sections.
- Tab transition order.
- Screen preloading.
- Launch destination.
- Contextual floating action buttons.
- Deep-link admission.
- Accessibility navigation.

Keep existing Expo Router and screen-transition infrastructure.

Do not create another root navigator for Social.

Disabled routes must not be accessible through stale navigation state, deep links, notification actions, preloaded screens, or shared shortcuts.

When a feature is disabled while its route is active, transition to an available destination and remove inaccessible history entries.

Keep the current route and mounted screen stable during layout reordering whenever possible.

Reset stale animation intent when route order changes.

The existing root Chats route must not force the application to open a disabled feature. Resolve startup through the feature configuration.

If the preferred launch destination is disabled, use the next available configured feature. Fall back to People when no core feature is enabled.

All eight feature combinations must work, including all features disabled.

## 1.5 Runtime feature lifecycle

Feature activation must be enforced below the UI layer.

Integrate feature configuration into `src/services/local.ts` and the existing protected account lifecycle.

### Chats

When disabled:

- Stop authorized chat synchronization.
- Retire conversation windows and observers.
- Remove chat-specific attention indicators.
- Suspend chat-specific automatic media processing.
- Revoke chat-specific admission.
- Prevent chat creation and message dispatch.

Preserve MDK identity custody, account security, and native unlink handling.

Disabling Chats must not disable direct Calls or Social.

### Calls

When disabled:

- Stop call-specific signaling subscriptions.
- Reject new incoming and outgoing calls.
- Cancel pending call preparation.
- Stop ringtone and call-specific notifications.
- Release call-specific native resources.
- Remove calling shortcuts and actions.
- Prevent microphone and camera activation through call admission.

If a call is active, provide a clear confirmation before disabling Calls and perform an orderly termination.

Preserve unrelated audio and media playback.

Direct calls must remain available when Chats is disabled. Group calls that require active MLS conversation context must require Chats as well.

### Social

When disabled:

- Revoke native Social authorization.
- Retire Social windows and observers.
- Stop social relay subscriptions.
- Suspend publication workers and synchronization.
- Stop social notification delivery.
- Cancel or suspend feature-specific media work according to the transfer contract.
- Release active Social session resources.

Retain encrypted drafts, pending publication receipts, preferences, and local cache.

Do not silently cancel or discard uncertain publications.

### Shared services

Shared identity, profile, account security, and required relay infrastructure must remain available when needed by another feature.

Do not indiscriminately stop shared services when one feature is disabled.

Feature activation must respect:

- Account generation.
- App Lock.
- Foreground policy.
- Device trust.
- Account retirement.
- Native unlink.
- Account removal.

Revoke authorization before releasing resources.

Discard callbacks and asynchronous results from retired account or feature generations.

## 1.6 Social native integration

Complete the foundation for consuming `boop-social` from React Native.

The SDK already provides native Kotlin and Swift bindings, an MDK-backed host signer, and native account ownership.

Relevant existing implementation:

- `packages/boop-social`
- `SocialNativeOwner.kt`
- `SocialHostSigner.kt`
- `SocialHostSigner.swift`
- `BoopMarmotModule.kt`
- `BoopMarmotModule.swift`

Extend the existing native integration. Do not compile Social and MDK into one Rust runtime or expose private keys to JavaScript.

Introduce a typed Social bridge and a TypeScript consumption layer following the existing Marmot bridge conventions.

The Phase 1 bridge must support:

- Session activation and retirement.
- Feature authorization.
- Relay configuration.
- Cancellation.
- Opening and closing feed windows.
- Opening and closing thread windows.
- Typed snapshots and ordered deltas.
- Window activity reporting.
- Pagination and refresh.
- Pending-content navigation.
- Typed errors and synchronization states.

Use native-owned session handles rather than passing native object ownership into JavaScript.

Do not expose unrestricted raw event signing, arbitrary relay requests, or secret-key APIs.

Preserve one authoritative writer for identity records.

The bridge must validate incoming data and reject stale session generations.

Keep native work off the UI thread.

Use the SDK's existing `SocialCancellation`, `WindowRevision`, `WindowSnapshot`, and `WindowDelta` contracts.

Complete the corresponding Kotlin and Swift implementations. Follow repository rules for Android validation and the exclusion of iOS runtime validation.

## 1.7 Initial Social destination

Register a real Social destination that participates in the new navigation and lifecycle architecture.

Provide a minimal functional Following view that demonstrates:

- Authorized Social activation.
- Opening a real SDK feed window.
- Cached post rendering.
- Synchronization and empty states.
- Window cancellation and cleanup.
- Correct feature deactivation.

Do not implement the complete Social product in this phase.

Do not expose unfinished controls or fabricate content. Public release remains gated until Phase 5.

## 1.8 Phase 1 completion criteria

Phase 1 is complete only when:

- Features & Layout is fully implemented.
- Chats, Calls, and Social can be independently enabled and disabled.
- Feature preferences persist and migrate correctly.
- The dock has three sections when Social is enabled.
- Social occupies its own glass section.
- Social stays icon-only while inactive and expands its label when selected. The primary section collapses, and opening Profile takes over the expanded space.
- Chats remains in the primary section, and Calls can appear there as a separate tab or inside People.
- Layout customization works.
- Existing dock quality and animations are preserved.
- All eight feature combinations work.
- Disabled features cannot be accessed through alternate routes.
- Disabled feature runtimes stop their own work.
- Account security remains functional.
- The Social native bridge supports the foundational window lifecycle.
- The initial Social destination consumes real SDK data.
- Existing messaging and calling behavior remains intact.
- Android native integration is validated.
- Relevant automated checks pass.

Do not leave temporary architecture, duplicate settings, placeholder services, or unfinished Phase 1 work for later phases.

---

# Phase 2: Social presentation and feed experience

## Objective

Build the complete reading and navigation experience for public Nostr content.

The experience should be comparable to a modern social application such as X while retaining Boop's existing visual language.

## 2.1 Social navigation

Implement a coherent Social navigation hierarchy containing:

- Following.
- Discover.
- Search.
- Notifications.
- Profiles.
- Bookmarks.
- Custom feeds and lists.

Avoid adding every Social destination to the global bottom dock.

Use local navigation, headers, gestures, and contextual actions inside Social.

Use the same Glass segmented control and interaction patterns as People's
Contacts and Calls tabs for Following and Discover.
Select Discover by default and prepare its cached feed first.
Keep Social tabs in the Social screen and preserve each tab's scroll position
and presentation state when switching.

Open Bookmarks from the Social header. Keep private bookmarks and the feeds
and lists directory accessible from that screen.
Use themed illustrations and contextual copy when a Social destination is empty.

Open public profiles through the shared person route. That route also owns contact, chat, and call actions.

The global dock represents the application's main features, not every subsection of a feature.

Preserve native screen transitions, back behavior, scroll position, and navigation history.

## 2.2 Shared post presentation

Create reusable post presentation components backed by typed SDK models.

Support:

- Text.
- Images and galleries.
- Video.
- Articles.
- Polls.
- Reposts.
- Quoted posts.
- Mentions.
- Hashtags.
- Content warnings.
- Profile references.
- Links.
- Custom reactions.

Render posts consistently across feeds, threads, profiles, search results, bookmarks, and shared previews.

Use `PostView`, `ContentDocument`, `ContentReference`, and related SDK models.

Do not independently parse raw Nostr events in UI components.

Support malformed, incomplete, unavailable, sensitive, expired, and withdrawn content safely.

## 2.3 Feed windows

Use `SocialWindow` as the authoritative feed presentation model.

Use the existing route preloading to prepare the initial Social feed and a
bounded number of adjacent feed windows before selection. Preloaded windows
render the local cache and start suspended. An empty home feed can briefly
prepare with bounded relay history queries before focus. Only the active, visible
window subscribes to live relay data. Opening Social and switching feeds must present the
prepared content immediately while synchronization runs asynchronously, without
blocking loading screens or indicators during normal navigation.

Preloading requires the same enabled, foreground, unlocked and authorized account
generation as interactive Social. Retire preloaded windows and discard their
presentation state when that authorization ends.

Implement:

- Immediate cached rendering.
- Revision-aware delta application.
- Stable item identities.
- Historical pagination.
- Pull-to-refresh.
- Scroll anchoring.
- Offline presentation.
- Explicit partial-coverage states.
- Recovery after reconnect.
- Bounded window retention.

If a revision chain breaks, obtain a fresh snapshot.

Do not rebuild entire lists for ordinary engagement or profile updates.

Do not create a second persistent event cache in JavaScript.

### Live updates

Never insert new content above the user's current reading position automatically.

Use the SDK's pending-content mechanism.

When new posts arrive:

- Accumulate eligible content in the pending state.
- Display a new-posts indicator.
- Preserve the current viewport.
- Reveal the accumulated content only through explicit navigation or an appropriate refresh action.

Use `jump_to_start` rather than creating a competing pending-content implementation.

Historical pagination must remain independent from new-content delivery.

## 2.4 Threads

Build complete thread screens with:

- Parent and ancestor context.
- Focused post.
- Nested replies.
- Conversation continuation.
- Missing ancestry states.
- Progressive historical loading.
- Direct navigation to a referenced reply.

When a thread is open, observe its live replies through the SDK.

New replies must not unexpectedly move the reader.

Do not subscribe to every thread represented by a post in an ordinary feed.

Use window activity and visible-post reporting to let the SDK prioritize engagement and related data.

Hidden windows must suspend network demand. Closed windows must release it.

## 2.5 Discovery and search

Following is the predictable chronological experience based on the user's chosen follows.

Discover uses the Rust SDK's account-local ranking and public candidate sampling.

Do not create an opaque engagement-maximizing recommendation system.

Provide discovery through:

- Social distance.
- Mutual connections.
- Suggested profiles.
- Hashtags.
- Public lists.
- Search.
- Configured relay sources.

Support cancellation and rapid query changes.

Distinguish incomplete search coverage from a definitive absence of results.

For new identities without follows, provide a clear discovery entry point rather than an unexplained empty feed.

Do not automatically follow users.

## Phase 2 completion criteria

- Following and Discover work with real SDK windows.
- Posts render consistently across all reading destinations.
- Scroll position survives live updates and navigation.
- Social uses People's top tab control. The initial and adjacent feeds open from
  prepared cached views, keep independent scroll positions, and suspend hidden
  live demand.
- Threads synchronize correctly when opened.
- Search and profiles support partial and offline data.
- The UI does not duplicate protocol logic.
- Navigation and scrolling remain smooth under realistic workloads.

---

# Phase 3: Publishing and social interaction

## Objective

Allow users to participate fully in the public Nostr network.

## 3.1 Composer

Implement a shared composer for:

- New posts.
- Replies.
- Quote posts.
- Supported media attachments.
- Polls.
- Supported extended content.

Use existing Boop input components, media pickers, keyboard integration, and visual conventions.

Open the composer from the shared floating plus button above the dock on Following
and Discover. The tab navigator keeps the button stationary and updates its action
between tabs that share it. When only one page has the button, it fades with that
page's transition. Keep Drafts and Publish in the header. Keep the
public audience indicator and composition tools above the system keyboard.

The composer must clearly distinguish a public post from a private message.

Never reuse a private chat draft as a public post implicitly.

## 3.2 Drafts

Use the SDK's encrypted draft storage.

Support:

- Automatic draft persistence.
- Draft restoration.
- Multiple independent drafts.
- Revision-aware updates.
- Explicit discard.
- Recovery after application restart.

Do not store a parallel copy in the application database.

## 3.3 Publication

Use the SDK publication pipeline and stable operation tokens.

Represent publication state accurately.

Handle:

- Queued.
- Signing.
- Publishing.
- Acknowledged.
- Partially replicated.
- Replicated.
- Retry pending.
- Rejected.
- Possibly published.
- Cancelled.

The user-facing presentation may simplify these states, but it must not misrepresent uncertain outcomes.

Retry an existing operation using its original token.

Use the encrypted draft ID and revision to identify a composer submission. An unchanged
save preserves the revision, so a repeated submit after an interrupted response opens
the same receipt. The publication outbox reads its status and per-relay evidence from
the SDK.

Never create a duplicate signed event merely because the first publication acknowledgment was lost.

Do not claim global delivery or replication across the entire Nostr network.

## 3.4 Social interactions

Implement:

- Follow and unfollow.
- Like and supported reactions.
- Reply.
- Repost.
- Quote.
- Bookmark.
- Lists.
- Poll participation.
- Engagement details.

Use SDK APIs and the authoritative identity mutation path.

Prevent concurrent profile, follow-list, or relay-list writers from overwriting valid state.

Use optimistic presentation where appropriate, but reconcile it with SDK results.

Engagement counts represent observed events, not guaranteed global totals.

## 3.5 Media

Use the SDK's Blossom functionality and public media contracts.

Reuse existing Boop components for media selection, presentation, playback, and verified local acquisition where appropriate.

Maintain strict separation between public and encrypted media authorization.

Do not expose private attachment metadata, decryption keys, private URLs, or decrypted chat files to public upload paths.

Require deliberate user action before publishing private local media publicly.

Respect profile-image privacy, sensitive-media policies, bandwidth constraints, and foreground authorization.

Do not bypass the SDK's destination validation or checked media transport.

Public upload accepts explicit selections from the system picker's cache. The native
bridge streams the selected bytes through account-scoped SDK staging. Successful
public descriptors can be saved with an encrypted draft.

## Phase 3 completion criteria

- Users can compose, publish, reply, quote, and repost.
- Drafts survive application restarts.
- Publication recovery does not create duplicates.
- Follow and other identity mutations remain consistent.
- Media uploads and downloads respect authorization.
- All supported interactions reconcile with SDK state.

---

# Before Phase 4: Social graph and Discover

Discover opens from the verified public cache. When the cache is empty or stale, the SDK samples a bounded number of configured read relays using ordinary Nostr filters. NIP-65 declaration relays keep their separate routing role. The public sample works with zero follows. Signing, event validation, withdrawals, moderation and relay authorization stay in the existing SDK.

The public graph stores edges from verified contact lists. Mutes apply through moderation. The separate personalization model stores bounded interest weights in the account's encrypted database. It learns from Social interactions and deliberate foreground reading and exploration. Explicit hide decisions apply to Discover. Turning personalization off suspends learning and removes inferred boosts. Explicit follows and public graph relationships remain available. Reset clears the learned weights and Discover hide decisions. Neither control changes follows, published events or the public cache.

Discover requires verified engagement from distinct people for posts by anyone the viewer does not follow directly. The account's engagement preference sets the minimum at 4 likes or 2 direct replies (Low, the default), 8 or 4 (Medium), or 16 or 8 (High). The viewer's own posts are exempt. The viewer's own activity and the post author's activity do not satisfy the threshold. The SDK applies the threshold even when personalization is disabled. Incomplete relay coverage can leave fewer qualifying posts. Discover gives engagement and content quality more weight than freshness, with graph distance and interest confidence as additional signals. Diversity reranking limits repeated authors and near-identical recommendations and reserves opportunities for unfamiliar authors. Suggestions come from ranked public posts and known public community definitions. Following remains chronological.

Discover loads cached posts immediately and distinguishes a completed empty sample from partial or failed reads. Bounded engagement lookups use posts from the public relay sample and older public history. Personalized candidates, visible post identifiers and private signals do not shape automatic Discover relay requests. Explicit navigation can use the destination's normal public lookup. Discover ranks unseen batches independently of historical retrieval cursors and retains the order already shown. The pending-content action accepts a new ranking. Following remains reverse chronological.

See the SDK guide for the host contract. [Social SDK developer guide](packages/boop-social/docs.md)

---

# Phase 4: Cross-feature integration, privacy and moderation

## Objective

Make Chats, Calls, and Social feel like parts of the same application without weakening their independent privacy boundaries.

## 4.1 Unified profiles

Extend the existing shared person profile rather than creating a competing Social profile system.

Depending on enabled features and protocol compatibility, support:

- Public profile information.
- Posts and public social activity.
- Follow and unfollow.
- Followers and following.
- Shared connections.
- Message.
- Call.
- Block.
- Mute.
- Identity QR and standard Nostr links.

Keep local contact overrides separate from public identity metadata.

Do not present unverified NIP-05 claims as independently verified identities.

Show Posts by default when Social is enabled. The chat shortcut opens Media.
When Social is disabled, preserve the existing profile presentation.
The Media and Groups tabs read Social relationship details from the local cache.
Posts can refresh public profile and follower data. A private profile visit does
not count as an interest signal. Public profile dwell requires an explicit
Social entry or selection of Posts.

## 4.2 Communication between features

Support natural transitions between public and private communication.

Examples:

- Open a compatible encrypted conversation from a public profile.
- Start an authenticated direct call from a profile.
- Share a public post into an encrypted conversation.
- Open a public Nostr reference received in a private message.

Respect disabled features at every entry point.

Do not silently enable another feature.

Do not claim that every Nostr identity supports Marmot or Boop's calling protocol.

Never convert private contacts, MLS membership, conversations, or call history into public social relationships automatically.

Never follow an identity merely because the user contacted it.

Send a standard Nostr reference through Marmot for each selected conversation.
Never put recipient or conversation data in a public event. Resolve automatic
chat previews from the moderated local cache. Opening a post is an explicit
public lookup. Keep public attachment handles separate from private media.

## 4.3 Moderation

Use the SDK moderation model.

Provide appropriate controls for:

- Muted authors.
- Muted words.
- Muted hashtags.
- Hidden events.
- Sensitive content.
- Spam.
- Social-distance filtering.
- User blocking.
- Reporting.

Post and profile reports use only standard [NIP-56](https://github.com/nostr-protocol/nips/blob/master/56.md) public events (kind 1984). Before submission, tell the user that the report will expose their Nostr identity, the target, and the selected reason. Require explicit confirmation. The protected account signer signs the event, and the existing public publication pipeline sends it to the account's write relays.

Boop's moderation controls operate locally. Independent relays and clients decide how to handle the public reports they observe.

Keep Social mute semantics separate from messaging block semantics.

Integrate authoritative blocks through the existing protected account infrastructure.

Apply moderation consistently to feeds, profiles, threads, search, quoted posts, media, notifications, and cached content.

Do not leak hidden content through secondary previews.

Provide suitable behavior when moderation state cannot be established.

## 4.4 Notifications

Introduce a dedicated Social notification experience backed by the SDK.

Support:

- Mentions.
- Replies.
- Reactions.
- Reposts.
- Quotes.
- Follows.
- Poll interactions.

Use separate notification channels and feature-specific preferences.

Keep message, call, and Social notifications independently controllable.

Use generic or protected notification content where appropriate.

Do not invent a centralized push infrastructure or bypass native authorization to achieve background delivery.

The existing Social session requires enabled, foreground, and unlocked state. Preserve this policy unless a separately reviewed architecture explicitly permits narrower background operations.

Reconcile missed events upon authorized foreground resumption.

The app configures up to two public read relays for the Social inbox. It keeps
the inbox enabled during authorized Social sessions independently of the
account's opt-in device alerts. Device alerts carry generic text.

Do not promise continuous background notification delivery without a working implementation.

## 4.5 Decentralized product guarantees

Boop must remain honest about Nostr's capabilities.

- Do not promise global post deletion.
- Do not offer disappearing public posts.
- Honor valid withdrawal and expiration events from other compatible clients.
- Do not claim globally complete follower, reaction, or reply counts.
- Do not claim anonymity simply because communication is encrypted.
- Clearly distinguish public actions from private actions.
- Keep private list references and private relationships out of public network queries.

## 4.6 Distribution and moderation compliance

Review the public Social experience against current Google Play user-generated content requirements before release.

Evaluate public NIP-56 reporting, local moderation, and application-wide blocking against the applicable distribution requirements. Public rollout requires a separate compliance review.

Review the Social SDK's dependency licensing obligations before distributing native artifacts.

Social requires account-local acceptance of the versioned [community rules](website/content/docs/social-policy.mdx) before enabling its native session. Use the [distribution procedure](DEVELOPMENT.md#social-moderation-and-distribution) for public reporting verification and native artifact licensing.

## Phase 4 completion criteria

- Profiles and identity remain unified.
- Cross-feature navigation works without bypassing feature policies.
- Private relationships never become public implicitly.
- Moderation applies across all Social destinations.
- Notifications obey account and feature authorization.
- Public and private media boundaries remain intact.
- Distribution and licensing requirements are documented and addressed.

---

# Before Phase 5: Unified Social settings

Settings → Social owns the Discover, content, moderation, notification, and search preferences. The category and its routes require the Social feature. Feature activation and dock customization remain under Features & Layout. Blocked users continue to use the shared Privacy screen.

The Social SDK stores Discover, moderation, and device alert preferences in protected account storage. The Settings UI reads a native snapshot and refreshes it after mutations. Discover eligibility changes invalidate open windows in place. Stricter settings remove ineligible rows, while newly eligible rows appear through the pending-content action. The setting does not apply to Following, profiles, threads, or explicit search.

Search uses the local cache by default. The account-local relay search preference exposes a separate action to send the current query to configured public read relays. Each remote search requires that action.

## Feature relay routing

Connections stores local, account-scoped relay assignments for Chats, Calls, and Social. Each relay can have multiple purposes and independent read, write, and discovery flags. Migration imports existing account routes and discovery preferences once. Refreshing signed relay lists does not reassign local purposes. Editing local purposes does not publish a Nostr declaration.

Social opens sockets only to its eligible configured relays for their selected roles. Calls resolves peers using its own read and discovery pool. Its incoming subscription uses the intersection of published inbox relays and the Calls read pool. Inbox handoff remains available on relays still assigned to Calls.

Marmot uses Chats read routes for the local inbox and relays with both read and write for new shared group routes. Existing group routes, verified peer inboxes, authenticated call reply hints, and shared identity declarations continue to follow their protocol rules. Change published inbox and NIP-65 settings explicitly under Advanced. An address published for the account can still be used for shared identity operations independently of its local purpose. Social content remains public on Nostr.

Calls retains its existing inbox authentication and verification. The Social transport does not automatically sign NIP-42 challenges, so a Social relay that requires authentication can refuse reads or writes.

---

# Phase 5: Performance, reliability and production readiness

## Objective

Deliver a production-quality Social experience without regressing Boop's existing features.

## 5.1 Performance

Profile the complete application on real Android devices.

Measure:

- Cold startup.
- Account initialization.
- Social activation.
- Time to first cached feed.
- Time to open a thread.
- Feed scroll performance.
- Frame stability.
- JavaScript and native memory.
- Native bridge overhead.
- Relay connections and subscriptions.
- CPU usage.
- Battery usage.
- Storage growth.

Establish baselines before making optimizations.

Use representative feeds, large follow graphs, long threads, multiple media types, and limited network conditions.

Fix measured bottlenecks rather than introducing speculative caching layers.

## 5.2 Resource management

Validate that:

- Disabled features do not maintain feature-specific subscriptions.
- Background and hidden windows suspend demand.
- Closed windows release native resources.
- Repeated account switching does not leak sessions.
- Large feeds do not create unbounded JavaScript state.
- Media caches remain bounded.
- Publication workers recover safely.
- Social activity does not unnecessarily delay chat or call processing.

Use the SDK's existing concurrency, cache, cancellation, and network budgets.

Do not run independent polling loops where native observation is already available.

## 5.3 Reliability

Exercise:

- Offline startup.
- Relay failures.
- Partial relay coverage.
- Interrupted publication.
- Uncertain acknowledgments.
- Account switching.
- App Lock.
- Native device unlink.
- Account removal.
- Feature toggling during active work.
- Application restart during publication.
- Rapid navigation.
- Background and foreground transitions.
- Corrupted or outdated preferences.
- Exhausted cache and storage budgets.

Verify that stale callbacks cannot mutate an active replacement session.

Preserve pending work and encrypted drafts during routine recovery.

## 5.4 Visual quality

Review the entire application, not only Social screens.

Verify:

- Dock refraction and glass rendering.
- All three dock sections.
- Every feature combination.
- Custom layouts.
- Expanded account actions.
- Screen transitions.
- Gesture interactions.
- Scroll minimization.
- Keyboard integration.
- Floating action buttons.
- Media playback.
- Light and dark themes.
- Hebrew and English.
- RTL and LTR.
- Accessibility.
- Reduced motion.

Compare existing messaging and calling behavior against the pre-Social baseline.

Do not accept regressions simply because the new feature works.

## 5.5 Final cleanup

Remove:

- Obsolete settings and migration-only implementation code that is no longer required.
- Duplicate abstractions.
- Dead routes.
- Unused dependencies.
- Temporary debug UI.
- Redundant caches.
- Unnecessary compatibility layers.

Keep durable migrations required by supported installations.

Update public documentation, development documentation, privacy information, and feature descriptions to match the actual implementation.

Do not advertise unsupported capabilities.

## 5.6 Release validation

Follow existing repository instructions.

Run applicable checks:

```sh
bun install --frozen-lockfile
bun fmt .
bun run lint
bun run typecheck
bun test
bunx expo-doctor
```

For Social SDK changes:

```sh
cargo fmt --check
cargo clippy --locked --all-targets --features bindgen -- -D warnings
cargo test --locked
```

Run Rust commands from the SDK directory.

Run existing Android native integration fixtures and relevant controlled-relay tests.

Validate native development and minified release builds where applicable.

Follow `AGENTS.md` regarding iOS build and runtime validation exclusions.

Report checks that could not be executed instead of claiming they passed.

Social must not be publicly released until its security, moderation, performance, native integration, and distribution requirements have been validated.

---

# Engineering requirements

These requirements apply to every phase.

## Implementation

- Fix problems at their source.
- Prefer existing SDK and framework capabilities over manual reimplementations.
- Use existing dependencies where appropriate.
- Avoid unnecessary new dependencies.
- Preserve strict typing.
- Keep native ownership explicit.
- Keep feature boundaries clear.
- Use existing account, security, and storage infrastructure.
- Do not introduce speculative abstractions.
- Do not maintain obsolete implementations alongside their replacements.
- Do not introduce breaking architectural changes without resolving their consequences.

## Code quality

Write clean, concise, production-ready code.

Avoid unnecessary comments. Add comments only where an important invariant, security boundary, or non-obvious implementation decision requires explanation.

Do not add trivial or redundant tests. Add focused tests for meaningful behavior, security boundaries, lifecycle transitions, and regressions.

Use temporary diagnostic code when useful and remove it before completing the phase.

## User interface

Follow `DESIGN-SYSTEM.md`.

Reuse Boop's existing UI components, tokens, icon system, Liquid Glass infrastructure, and motion conventions.

Do not introduce a disconnected visual system for Social.

Prioritize smooth interactions and native behavior.

Do not sacrifice visual quality to simplify implementation.

## Scope and completion

Complete phases sequentially.

Each phase must leave the repository coherent, functional, and validated within its scope.

Do not begin the next phase while the current phase contains unresolved architectural or functional requirements.

Document actual blockers and explicitly distinguish completed work from unverified behavior.

The final goal is a single coherent application whose communication and social capabilities are independently configurable, interoperable, secure, and efficient.
