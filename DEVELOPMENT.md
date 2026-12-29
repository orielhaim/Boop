# Development

Use Bun and a native Expo development build. Android requires API 34 or later. Build with JDK 17, the Android SDK and NDK, rustup, `cargo-ndk` 4.1.2, and Rust targets for the selected ABIs. The standalone Social SDK requires Rust 1.89 or later.

```sh
bun install --frozen-lockfile
bun run android
bun start
```

Select the active Metro server in the development launcher. Stop Metro before changing dependencies, then restart it with `bun start --clear` and relaunch the client. Fast Refresh can mix old and new modules when dependencies change in a running session.

Rebuild after native dependency or configuration changes. If the Android linker references a symbol from the previous version of a dependency, run that library's Gradle `clean` task before rebuilding. Use `app.json` and Expo config plugins for changes that must survive prebuild.

## Validate changes

```sh
bun fmt .
bun run lint
bun run typecheck
bun test
bunx expo-doctor
```

For call signaling, run `bun scripts/test-call-relay.ts` with OpenSSL on PATH. For an Android account or native bridge change, also verify first launch in a minified release. MarmotKit needs the UniFFI API and checksum interfaces preserved by `marmot.pro`.

### MarmotKit source and upgrades

The [MDK integration guide](modules/boop-marmot/MDK.md) records the pinned source, ownership of durable sends, account permissions, backup handling, each remaining patch area and its regeneration procedure. The 0.25 account store is forward-only. Upgrade every process that opens the store together. Rebuild the native client and generated bindings whenever the pin changes. Keep an unopened backup of any test account needed for a comparison. Use disposable copies for migration tests and never point an older binary at the upgraded account.

### Android relay and media fixtures

Start two instances each of `bun scripts/marmot-test-relay.ts` and `bun scripts/marmot-test-blossom.ts`. Even a direct conversation can need an external ratchet tree for a post-quantum Welcome. Forward the printed ports and run the tests from `android`. Replace the example ports and ABI with your fixture and device values.

```sh
adb reverse tcp:19310 tcp:19310
adb reverse tcp:19311 tcp:19311
adb reverse tcp:19312 tcp:19312
adb reverse tcp:19313 tcp:19313
./gradlew :boop-marmot:connectedDebugAndroidTest -PreactNativeArchitectures=x86_64 -Pandroid.testInstrumentationRunnerArguments.relay=ws://127.0.0.1:19310 -Pandroid.testInstrumentationRunnerArguments.secondRelay=ws://127.0.0.1:19311 -Pandroid.testInstrumentationRunnerArguments.blossom=http://127.0.0.1:19312 -Pandroid.testInstrumentationRunnerArguments.secondBlossom=http://127.0.0.1:19313
```

The fixtures check explicit download, cancellation, retry, verified handoff, same-ciphertext mirroring and failover on HTTP 503. Quote each instrumentation argument in PowerShell.

### Social SDK native integration

The [Social SDK developer guide](packages/boop-social/docs.md) covers standalone builds. The Marmot Expo library packages both native SDKs and links the Kotlin and Swift adapters against each SDK's own generated bindings.

From the `android` directory, build the development APK and native test APK for the intended ABI.

```sh
./gradlew :app:assembleDebug :boop-marmot:assembleDebugAndroidTest -PreactNativeArchitectures=x86_64
```

The `MarmotRelayTest#socialBindingsSignAndVerifyThroughTheMdkHostWithoutSharingRuntime` fixture uses a generated MDK account. It exercises Social policy transitions and MDK signing after Social retirement. Set the `relay` runner argument to a literal loopback WebSocket URL to exercise the generated Kotlin signing callback, publication receipts, verified cache reads and explicit acceptance of pending feed content.

### Social moderation and distribution

Review the current [Google Play UGC policy](https://support.google.com/googleplay/android-developer/answer/9876937) and applicable [child safety standards](https://support.google.com/googleplay/android-developer/answer/14747720) before distributing Social. Publish the [community rules](website/content/docs/social-policy.mdx) and privacy policy before enabling a public rollout.

Verify with a controlled relay that confirming the post and profile report actions publishes signed NIP-56 events targeting the intended post or profile. Boop uses the normal Nostr publication pipeline. Independent relays decide how to handle those events. Assess public Nostr reports, local content controls, and application-wide blocking against the applicable store policies before public rollout.

Use `cargo metadata --locked --format-version 1` in `packages/boop-social` to inventory the exact native build's dependency graph. Include notices and the corresponding buildable source for distributed binaries. The [SDK redistribution notes](packages/boop-social/docs.md#redistribution) describe the pinned NostrDB license discrepancy. The locked graph also includes MPL-2.0 UniFFI components. Preserve their license notices and provide the corresponding covered files and any local modifications. Keep the licenses and source offers with the distribution they cover.

### Account devices

MDK owns device slots, the trusted group, roster, sign-in decisions, and pairing state. An account public key identifies the identity, and device slots identify individual installations. The protected account in `src/services/local.ts` owns the device controller. It subscribes before reading projections, refreshes them on native events, and discards results from retired streams and accounts. The session monitors roster, pairing, link activity, sign-ins, post-quantum key changes, compromise warnings and fresh starts. Compare changed keys with the contact through a separate trusted channel before confirming a replacement. Chats and Devices share the recovery status. Focusing Devices also admits history-import, key-health and closed-chat reads. The Devices screen shares that controller with Settings and the account-security banner. An import uses the same controller and pairing view once MDK completes account setup.

When App Lock activates, pause presentation and command admission while continuing to observe native unlink. When Chats is disconnected, keep Devices and local account actions available and pause reads that would restart the MDK chat worker. Those reads and remote device actions resume when Chats reconnects. `checkSignIns` reports relay failure separately from an empty result.

Treat a native unlink as an account retirement. Deny new admitted work, stop account-bound services, retire media leases and windows, and reopen the startup flow using the durable native account summary. Reversible sign-out retains local data. A wipe first lets MDK coordinate departure and delete native data, then removes Boop-owned per-account data after native removal succeeds. Display incomplete remote cleanup separately.

Run the controller and wire tests with `bun test ./tests/mdk-device-controller.test.ts ./tests/mdk-device-contract.test.ts`. For a controlled-relay pairing and unlink round trip, select `app.boop.marmot.MarmotRelayTest#linkedDeviceRemovalStopsReopenedDeviceAndWipesNativeAccount` using `android.testInstrumentationRunnerArguments.class`. The test creates new local stores and its own identity.

### Optional plugins

Register each first-party plugin once in [the catalog](src/plugins/catalog.ts). The [plugin contracts](src/core/plugins/contracts.ts) separate the descriptor, which remains available for download recovery and account erasure, from the capabilities bound to a live account. Keep IDs and source versions stable. Give each mechanism a toggle and group its dependent settings with `requires`. The same descriptor drives Settings, search and validated per-account preferences. Set the English and Hebrew labels together.

A message provider matches bounded local text and renders its own card. Use `authorize` for work tied to the current accepted message and `renderFiles(sources)` to offer files. Boop handles selection, transfer, verification and opening. Implement a versioned download transport only when a new source needs one. A file assessor sees the filename, declared MIME type and, when available, a short-lived verified local path. It receives no transport payload or peer identity. Register existing media leases with `files.present` and use `files.mayPreview` for automatic consumers such as subtitle and speech processing. Never start a transfer to perform a check.

Each link or file hook returns an assessment with localized reasons. The host combines independent providers and revokes stale results on policy or access changes. With file checks enabled, a local copy and a low assessment from every enabled provider are required for automatic preview. A warning leaves Download available. Bind links through `useLinkMenu` with their original destination, visible label and permitted opener. **Privacy & security → Link security** controls tap behavior independently of web preview requests. Long press always opens the menu.

Native code is optional. For an Android feature, add its adapter and library to [the native registry](extensions/registry.json). The feature's `android/build.gradle` applies [the shared build](extensions/android-feature.gradle) to its Rust crate. The host collects that extension's `host/java`, optional manifest, resources and dependencies. Keep the native adapter small. The on-demand library loads on first use, checks its own ABI and releases work by account scope. Plugins run in the app process and share its privileges. Only ship reviewed first-party code.

Run the following from the project root. Run `:boop-plugins:connectedDebugAndroidTest` from `android` on the selected device.

```sh
bun test tests/plugin-interoperability.test.ts tests/plugins.test.ts tests/privacy.test.ts
cargo fmt --manifest-path extensions/guardian_angel/rust/Cargo.toml --check
cargo clippy --locked --manifest-path extensions/guardian_angel/rust/Cargo.toml --all-targets -- -D warnings
cargo test --locked --manifest-path extensions/guardian_angel/rust/Cargo.toml
cargo fmt --manifest-path extensions/torrents/rust/Cargo.toml --check
cargo clippy --locked --manifest-path extensions/torrents/rust/Cargo.toml -- -D warnings
cargo test --locked --manifest-path extensions/torrents/rust/Cargo.toml
cargo test --locked --manifest-path extensions/torrents/rust/Cargo.toml --lib --features torrent-test-fixture
```

The native suite covers private-file and symlink checks, JNI lifecycle, Magika prediction modes, cancellable verified reads, Media3 seeking, in-memory subtitles and Android transfer jobs. Use legal fixture media and a controlled seeder. Codec support depends on the device.

Use `cargo audit --file <path-to-Cargo.lock>` on both feature lockfiles and `packages/boop-social/Cargo.lock`. This is a development check. The app never consults RustSec. Guardian Angel packages Magika 2.0.0-rc.1 with its CPU model and native format resolvers. Rules and resolvers run before lazy model initialization. Lower thresholds may display a suggested type, but an uncertain prediction still withholds automatic previews. Identification cannot establish that a file is free of malware.

### Media

Set the Android Media3 version once in [app.json](app.json) under `with-android-media`. Prebuild writes `boop.media3Version` for Expo Audio, Expo Video and plugin dependencies. When updating the Expo patches, check `media3-inspector-frame` for local scrub thumbnails and run the playback tests above. Each managed stream registers its own opaque `boop-media` URI with the player and removes the registration when the lease closes. Only that URI and the current in-memory subtitle can serve a managed source.

Profiles and Chats → Media use the same library. Person profiles open on Posts when Social is available, including when opened from a chat. Selecting Media uses MDK's read-only direct conversation lookup. The Media tab appears for an eligible direct conversation even when its attachment history is empty.

The library combines categories and search in Boop's adaptation of Reacticx Gooey Search Tabs. The tabs divide the measured space equally and adapt to font scale. Check the first and last selections in both directions, closing search with a query, changing categories, and removing filters individually. Calendar stays in the toolbar.

Ordinary conversation browsing uses `attachmentHistoryPage`. Account browsing and sender/date queries use `accountAttachmentHistoryPage`. Each library owns an in-memory baseline and one continuation per active query. Additions refresh the loaded prefix in bounded batches. Destructive changes retire the old rows and handles before the next page appears. A filtered page can be empty while its continuation is valid.

Filename and caption search inspects bounded history pages and reports when older history remains. Discovery uses authenticated metadata and batched local availability checks. Only an explicit action can enqueue a transfer. Open, playback, export, and forwarding use the original group/message/source/attachment tuple and the existing authorization and retained-file lease paths. Retained videos open directly in Boop's video player. Round notes play through their original message. The grid uses authenticated video posters and verified local photos.

Run `MarmotRelayTest#sharedMediaUsesIndependentNativeHistoryCollections` with the relay and Blossom fixture arguments. It exercises a real encrypted album, original slot indices, independent collections, and the fixture request count during browsing.

## Build a local Android release

1. Advance `expo.android.versionCode` in `app.json` past the highest code used in Play Console. Build all configured ABIs.
2. Run `bunx expo prebuild --clean --platform android --no-install` from the root.
3. Set `BOOP_ANDROID_UPLOAD_STORE_FILE`, `BOOP_ANDROID_UPLOAD_KEY_ALIAS`, and `BOOP_ANDROID_UPLOAD_STORE_PASSWORD` in the build shell. Use the existing Play upload PKCS#12 key and load the password privately. All three variables are required for upload signing. With them unset, Gradle uses the debug key.
4. From `android`, run `./gradlew :app:bundleRelease`. The output is `app/build/outputs/bundle/release/app-release.aab`.
5. Run `jarsigner -verify` and compare `keytool -printcert -jarfile <bundle>` with the Play upload certificate. Run `bundletool validate` and inspect the package, version, SDKs, and on-demand feature manifest. Check `PAGE_ALIGNMENT_16K` in `bundletool dump config`, ELF load alignment with `llvm-readelf -lW`, and split APK alignment with `zipalign -c -P 16 -v 4`. Verify the JNI methods of every feature in [the registry](extensions/registry.json) survive R8.

[Android app signing](https://developer.android.com/studio/publish/app-signing) · [16 KiB page sizes](https://developer.android.com/guide/practices/page-sizes)

### Windows build troubleshooting

Use a short checkout. If Ninja or Cargo hits a path limit, shorten the app CMake staging directory and MarmotKit Cargo target path. Choose paths dedicated to the checkout and use an installed SDK CMake version.

```powershell
$env:CARGO_TARGET_DIR = 'D:\tmp\boop-mdk'
.\gradlew.bat :app:bundleRelease '-Pboop.cmakeStagingDir=D:/boop-cxx' '-Pboop.cmakeVersion=3.31.6'
```

- Install Visual Studio C++ tools, native Windows Perl, and MSYS2 `make` and `perl`. Put native Perl before MSYS2 on PATH. The Android OpenSSL build uses the Perl next to `make`. Set `_CL_=/FS` for shared MSVC program databases.
- Set `ANDROID_NDK_HOME` if SDK discovery selects the wrong NDK. Compile the SDK directly with `bun scripts/fetch-marmotkit.ts android x86_64` or omit the ABI to prepare all four. MDK 0.25 builds its own standalone UniFFI generator with Rust.
- Reuse the same short Cargo directory across attempts. Each Android ABI set gets a separate output directory. The builders verify the input fingerprint and output hashes before reuse. On Windows, MarmotKit reads the binding metadata from the Android library before stripping it. OpenSSL and Rust optimization can keep the log quiet for minutes. Check the compiler before interrupting and wait for an active Cargo build to release its lock.
- Cross-drive hard-link warnings fall back to copies. Keep SDK backups outside the SDK directory to avoid duplicate-package warnings.

### Test local feature delivery

From `android`, build `:app:bundleDebug` for the emulator ABI. Generate and install a local split set using bundletool. Substitute the JAR path and select the intended device before building the split set.

```sh
./gradlew :app:bundleDebug -PreactNativeArchitectures=x86_64
java -jar bundletool.jar build-apks --bundle=app/build/outputs/bundle/debug/app-debug.aab --output=boop-local.apks --local-testing --connected-device --ks=app/debug.keystore --ks-key-alias=androiddebugkey --ks-pass=pass:android --key-pass=pass:android
java -jar bundletool.jar install-apks --apks=boop-local.apks
```

Confirm `libboop_torrent.so` and `libboop_guardian_angel.so` live only in their respective feature ABI splits. In **Settings → Plugins**, install each independently and exercise the first native operation without restarting the app. Check a link with both settings, disable each mechanism in turn, and offer files before and after downloading. Play eligibility, confirmation and deferred removal require a Play-installed build.

## Reset a development database

Export a NIP-49 identity backup and back up conversation history separately before clearing app data. Take care on iOS, where Keychain items can survive uninstall. Use Boop's account removal if you need to retire a registered credential.

Clear the development app's storage, start at Welcome, then create an account or restore the identity. Verify the public address in **Settings → Identity**. An identity backup restores the key. Conversation recovery depends on Marmot device state and available history.

Generate schema changes with `bun run db:generate` and check them with `bunx drizzle-kit check`. The initial SQL and journal live in `src/db/migrations`. Keep `PRAGMA user_version` consistent with the baseline guard in `src/db/index.ts`.

## Account and transfer boundaries

MarmotKit owns the account keyring, MLS membership, relay declarations, timeline, encrypted drafts, and attachment retention. Build bindings and libraries from the [pinned MDK tree](modules/boop-marmot/mdk.json) with `scripts/fetch-marmotkit.ts`. Preserve MDK client tokens on send retries. Probe new inbox relays before publishing them and keep the expiring handoff for callers with cached routes.

The account SQLite database stores outgoing messages until MDK takes durable ownership. Queue payloads are sealed with a dedicated device-only key. The queue commits text before returning to the composer and commits media after native staging has synced the encrypted files. Account activation removes encrypted stages without a matching queue entry.

Use the same MDK client token across upload retries, restarts, and ambiguous acknowledgments. A durable MDK outbox handoff ends Boop's retry responsibility. MDK's timeline then provides relay delivery status. Only MDK's explicit rejection permits a new token for the same local queue item. Cancel waits for in-flight admission to settle and checks ownership before removing the queue item.

Check attachment origins with signed BUD-06 preflight. Advance to another origin after a confirmed upload-stage failure, and keep uncertain sends tied to the saved draft and token. BUD-04 mirrors hold backup ciphertext. Attachment references keep their primary locator.

The protected session owns the encrypted download queue. Marmot and public Blossom require explicit acquisition and foreground, unlocked admission. Blossom verifies a whole-file SHA-256 before publication. Its checked HTTPS transport caps files at 1 GiB. Pause preserves checkpoints, and Cancel follows the provider's cleanup policy. Remove releases retained files after playback leases retire.

Torrents uses a device-installed feature and per-identity activation. Resolve metadata only for authorized content, default to On tap, and require explicit file acquisition. The host scopes first-party providers and runs them in the app process. The [pinned rqbit fork](https://github.com/orielhaim/rqbit/tree/boop/9.1.0) handles v1 and the v1 half of hybrid torrents. Preserve its checked public network policy, metadata and path limits, and disabled payload uploads.

DownloadManager admits one file per torrent at a time. Media3's `boop-media` source uses revocable native readers on the same download. It serves verified pieces, rechecks staged data after a restart, and preserves reader positions when the verified file is published. Closing playback releases its reader and leaves the explicit transfer running. Completed files use the local path. Progressive support for Blossom or Marmot requires authenticated byte ranges before playback.

Android user-initiated data transfer jobs observe existing native work and show a generic notification. Background continuation requires explicit admission and App Lock off. User-stopped or interrupted incomplete Torrents jobs require Resume after reconciliation. Lock, account replacement, and plugin revocation retire affected readers and work. Keep call and media playback foreground services registered.

Voice transcription runs on-device against verified local voice-note leases. Store sealed text and timings per identity. Exercise English and Hebrew, playback, and the storage clear action.

Open Later verifies due Quicknet beacons when a conversation opens or pages older history. The vendored tlock archive comes from [upstream PR #52](https://github.com/drand/tlock-js/pull/52), commit `b311ee25c26dcf86f347049e37d05fed0394889e`. Its SHA-256 is `25fd6819942da96832adc8c6470e2c253783e7c6d8b1c0bd96e5082adf0b159d`. Keep the archive and beacon verification compatible.

## Website

Run `bun run types:check` and `bun run build` from `website`. Follow [website/AGENTS.md](website/AGENTS.md) for content and deployment.
