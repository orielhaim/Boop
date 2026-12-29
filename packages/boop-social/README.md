# Boop Social SDK

Boop Social is an open-source, offline-first Rust SDK for building apps on public Nostr relays. It can be used directly from Rust or through generated Kotlin bindings on Android and Swift bindings on iOS.

- Read feeds, follow conversations, and browse profiles. Live updates can surface a new-content indicator without moving the reader's position.
- Publish posts, replies, reactions, and polls. Save encrypted local drafts and resume pending publications after a restart.
- Find people and posts through the social graph and search. Manage lists, bookmarks, moderation, and notifications.
- Attach and download public media with Blossom support.

The SDK reads from the local cache while offline and synchronizes with relays as needed. The host app controls identity and signing and keeps custody of its keys. Implement the host identity callbacks for profiles, follows, relay lists and mutes. The SDK owns Social event validation, feed routing and storage. Relay coverage and publication results are reported explicitly.

See the [developer guide](docs.md) for integration and builds.

## License

The SDK source is available under the [Apache License 2.0](LICENSE). Linked builds also carry [dependency licensing obligations](docs.md#redistribution).
