# Development

[Run on Android](#run-on-android) · [Website](#website) · [Checks](#validate-changes) · [Native fixtures](#android-relay-and-media-fixtures) · [Release](#build-a-local-android-release)

## Run on Android

Use a test device or emulator running Android 14 (API 34) or newer. Boop needs a native development build. Expo Go doesn’t include the messaging, calling or storage modules.

Install Bun, Node.js, JDK 17, the Android SDK and NDK, CMake, Rust via rustup, and `cargo-ndk` 4.1.2. See [Windows setup](#windows-build-troubleshooting) before the first build on Windows. From the repository root, for an x86-64 emulator, run

```sh
bun install --frozen-lockfile
rustup target add x86_64-linux-android
bun run android
```

For a 64-bit ARM phone, use `aarch64-linux-android`. Install the targets for every ABI you build. Gradle builds [MarmotKit](modules/boop-marmot/MDK.md) and the [Social SDK](packages/boop-social/docs.md#verify-and-build) from pinned sources. The first build needs network access and can spend several minutes compiling Rust.

Open Boop in the development launcher and select the current Metro server. On a fresh install you should see **Create Account** and **Sign In**. Use a test identity. Published profiles and relay lists are public.

For subsequent JavaScript edits, run `bun start`. Stop Metro before dependency changes, then use `bun start --clear` and relaunch. Rebuild the client after native changes. Put lasting native configuration in [app.json](app.json) and [plugins](plugins/). If the linker refers to an old symbol, clean that library’s Gradle target and rebuild.

## Website

From [website](website/), install its own dependencies and start Astro. The site reads the [Android captures](screenshots/README.md) from the checkout.

```sh
cd website
bun install --frozen-lockfile
bun run dev
```

Run `bun run types:check` and `bun run build` there before submitting. The build [checks links, images and older privacy bookmarks](website/scripts/check-site.ts). Use `bun run preview` to check the homepage, beta guide and both policies on phone and desktop in light and dark mode. The app links directly to `/privacy` and `/social-policy`. Keep both paths working. [Website instructions](website/AGENTS.md)

## Validate changes

From the repository root, run

```sh
bun fmt .
bun run lint
bun run typecheck
bun test
```

Use `bunx expo-doctor` for dependency or native configuration changes. For call signaling, run `bun scripts/test-call-relay.ts` with OpenSSL on PATH. Check the [design system](DESIGN-SYSTEM.md#verify-ui-changes) for visual changes.

## Android relay and media fixtures

Run `bun scripts/marmot-test-relay.ts` in two terminals and `bun scripts/marmot-test-blossom.ts` in two more. Even a direct invitation can need a media server for its membership data. Use only loopback endpoints and generated identities.

From `android`, replace the ports below with those printed by the four processes. Match the ABI to your emulator. In PowerShell, quote each `-P` argument.

```sh
adb reverse tcp:19310 tcp:19310
adb reverse tcp:19311 tcp:19311
adb reverse tcp:19312 tcp:19312
adb reverse tcp:19313 tcp:19313
./gradlew :boop-marmot:connectedDebugAndroidTest -PreactNativeArchitectures=x86_64 -Pandroid.testInstrumentationRunnerArguments.relay=ws://127.0.0.1:19310 -Pandroid.testInstrumentationRunnerArguments.secondRelay=ws://127.0.0.1:19311 -Pandroid.testInstrumentationRunnerArguments.blossom=http://127.0.0.1:19312 -Pandroid.testInstrumentationRunnerArguments.secondBlossom=http://127.0.0.1:19313
```

The [native suite](modules/boop-marmot/android/src/androidTest/java/app/boop/marmot/MarmotRelayTest.kt) covers download consent, cancellation, retry, verified handoff, mirroring and failover. To run one case, add `-Pandroid.testInstrumentationRunnerArguments.class=app.boop.marmot.MarmotRelayTest#methodName` with a method below.

| Area                          | Method                                                              |
| ----------------------------- | ------------------------------------------------------------------- |
| Linked devices                | `linkedDeviceRemovalStopsReopenedDeviceAndWipesNativeAccount`       |
| Shared media                  | `sharedMediaUsesIndependentNativeHistoryCollections`                |
| Social signing and retirement | `socialBindingsSignAndVerifyThroughTheMdkHostWithoutSharingRuntime` |

### Account devices

In **Settings → Devices**, compare the pairing code on both test installations before approving. Exercise rejection, interrupted sign-in and unlink while App Lock is active. **Sign out on this device** retains the account. **Remove account from this device** removes local data. Check incomplete remote cleanup separately.

MDK owns trust, pairing and the roster. Keep one controller per [protected account session](src/services/local.ts). While Chats is disconnected, keep local actions available and pause reads that would restart its worker. Continue observing native unlink even when locked. On unlink, retire the session, media leases and windows before reopening startup.

```sh
bun test tests/mdk-device-controller.test.ts tests/mdk-device-contract.test.ts
```

### Account and transfer boundaries

- Follow the [MDK integration guide](modules/boop-marmot/MDK.md) for upgrades, patches, migrations and relay access. Upgrades are forward-only. Use disposable copies, never a live account, for migration tests.
- The [outgoing queue](src/core/marmot/outgoing-queue.ts) owns sealed work until MDK accepts durable responsibility. Keep the same client token across retries and ambiguous acknowledgements. Only an explicit rejection permits a new token. Test cancellation while admission is in flight.
- Browsing or filtering media must never start a download. Check explicit acquisition, verification, lease expiry, pause and resume, account replacement and App Lock. A filtered history page can be empty and still have a continuation.
- Set Media3 once in [app.json](app.json) under `with-android-media`. For player changes, test seeking and scrub thumbnails. Close the managed `boop-media` source when the lease ends. Leaving playback should keep an explicitly started transfer running.
- For voice notes, verify local transcription, word timings, playback and clearing storage in English and Hebrew. For Open Later, test due messages on chat open and when paging back. The [vendored tlock archive](vendor/) comes from [drand/tlock-js#52](https://github.com/drand/tlock-js/pull/52), commit `b311ee25c26dcf86f347049e37d05fed0394889e`, SHA-256 `25fd6819942da96832adc8c6470e2c253783e7c6d8b1c0bd96e5082adf0b159d`.

### Optional plugins

Register first-party plugins in the [catalog](src/plugins/catalog.ts). Follow the [contracts](src/core/plugins/contracts.ts) for stable IDs, per-account preferences, settings and capabilities. Keep descriptors available for download recovery and erasure after deactivation. Plugins share the app’s privileges.

Use `authorize` for work tied to an accepted message and `renderFiles` to offer files. An assessment may inspect a filename, type and an existing verified local file. Never download a file to assess it. Guardian Angel runs locally. A low-risk result cannot establish that a file is safe.

Add native adapters to the [feature registry](extensions/registry.json) and use the [shared Gradle build](extensions/android-feature.gradle). Test account revocation, background transfers, download recovery and verified playback. Run these checks from the root, then `./gradlew :boop-plugins:connectedDebugAndroidTest` from `android` with controlled fixtures.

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

Run `cargo audit --file <path-to-Cargo.lock>` for each extension and the Social SDK before distribution.

## Reset a development database

**Clearing storage destroys local data.** Save the identity key and messaging history separately under **Settings → Identity keys**. Remove registered credentials through **Settings → Devices** if needed. Clear the test installation’s storage, reopen Boop, then create a new identity or restore one and check its public address.

Generate schema changes with `bun run db:generate`. Check them with `bunx drizzle-kit check`. Keep the [generated migrations](src/db/migrations/), journal and `PRAGMA user_version` guard in [the database initializer](src/db/index.ts) consistent.

## Build a local Android release

1. Advance `expo.android.versionCode` in `app.json` past the highest code used in Play Console. Build all configured ABIs.
2. Run `bunx expo prebuild --clean --platform android --no-install` from the root.
3. Set `BOOP_ANDROID_UPLOAD_STORE_FILE`, `BOOP_ANDROID_UPLOAD_KEY_ALIAS`, and `BOOP_ANDROID_UPLOAD_STORE_PASSWORD` in the build shell. Use the existing Play upload PKCS#12 key and load the password privately. All three variables are required for upload signing. With them unset, Gradle uses the debug key.
4. From `android`, run `./gradlew :app:bundleRelease`. The output is `app/build/outputs/bundle/release/app-release.aab`.
5. Run `jarsigner -verify` and compare `keytool -printcert -jarfile <bundle>` with the Play upload certificate. Run `bundletool validate` and inspect the package, version, SDKs, and on-demand feature manifest. Check `PAGE_ALIGNMENT_16K` in `bundletool dump config`, ELF load alignment with `llvm-readelf -lW`, and split APK alignment with `zipalign -c -P 16 -v 4`. Verify the JNI methods of every feature in [the registry](extensions/registry.json) survive R8.

[Android app signing](https://developer.android.com/studio/publish/app-signing) · [16 KiB page sizes](https://developer.android.com/guide/practices/page-sizes)

Verify first launch and account access in a minified build. Keep the UniFFI API and checksum interfaces in `marmot.pro`. Review [third-party notices](THIRD-PARTY-NOTICES.md) and [Social redistribution](packages/boop-social/docs.md#redistribution), including the NostrDB licensing discrepancy and corresponding source obligations.

Before a public Social rollout, publish [the rules](website/content/docs/social-policy.mdx) and [privacy policy](website/content/docs/privacy.mdx). Check signed public post and profile reports against a controlled relay. Verify blocking and local moderation, and review [Google Play’s UGC policy](https://support.google.com/googleplay/android-developer/answer/9876937) and [child safety standards](https://support.google.com/googleplay/android-developer/answer/14747720).

### Windows build troubleshooting

Install Visual Studio C++ tools, native Windows Perl and MSYS2 `make` and `perl`. Put native Perl before MSYS2 on PATH. Set `_CL_=/FS` for shared MSVC program databases. If SDK discovery selects the wrong NDK, set `ANDROID_NDK_HOME`.

Use short, checkout-specific build paths if Ninja or Cargo hits a Windows path limit. For example, from `android` with CMake 3.31.6 installed, run

```powershell
$env:CARGO_TARGET_DIR = 'D:\tmp\boop-mdk'
.\gradlew.bat :app:bundleRelease '-Pboop.cmakeStagingDir=D:/boop-cxx' '-Pboop.cmakeVersion=3.31.6'
```

Reuse those paths between attempts. To isolate the messaging build, run `bun scripts/fetch-marmotkit.ts android x86_64` from the root.

### Test local feature delivery

From `android`, build the debug bundle for the emulator ABI. Substitute the path to bundletool and select the intended device.

```sh
./gradlew :app:bundleDebug -PreactNativeArchitectures=x86_64
java -jar bundletool.jar build-apks --bundle=app/build/outputs/bundle/debug/app-debug.aab --output=boop-local.apks --local-testing --connected-device --ks=app/debug.keystore --ks-key-alias=androiddebugkey --ks-pass=pass:android --key-pass=pass:android
java -jar bundletool.jar install-apks --apks=boop-local.apks
```

Confirm that `libboop_torrent.so` and `libboop_guardian_angel.so` appear only in their own feature ABI splits. Install each in **Settings → Plugins** and exercise the first native operation without restarting. Check eligibility, confirmation and deferred removal separately on a Play-installed build.
