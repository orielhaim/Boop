# Contributing to Boop

You can help without compiling anything. Tell me where setup stopped making sense, point out a misleading privacy claim or improve a Hebrew translation. A good report describes what you tried, what happened, and what you expected.

[Open an issue](https://github.com/orielhaim/Boop/issues/new/choose) for ordinary bugs and feature ideas. [Report security issues privately](SECURITY.md). Use fictional names and fresh test conversations in examples. Check the corners of every screenshot for addresses, notifications and QR codes.

## Pick a starting point

| If you’re working on…                      | Start here                                                                            |
| ------------------------------------------ | ------------------------------------------------------------------------------------- |
| Android or the website                     | [Development](DEVELOPMENT.md)                                                         |
| Layout, motion or text                     | [Design system](DESIGN-SYSTEM.md) and [English and Hebrew strings](src/i18n/locales/) |
| Identities, linked devices or chat history | [MarmotKit integration](modules/boop-marmot/MDK.md)                                   |
| The optional public feed                   | [Boop Social SDK](packages/boop-social/README.md)                                     |
| Product imagery                            | [Screenshot library](screenshots/README.md)                                           |

## Send a change

1. Fork the repository and branch from `main`. For a new protocol, permission or external service, explain the use case and what would leave the device before doing a large rewrite.
2. Keep the diff focused. Add a regression test for a bug. For app copy, update English and Hebrew together and check both reading directions. For a new data flow, update the [privacy policy](website/content/docs/privacy.mdx).
3. Run the [checks for your change](DEVELOPMENT.md#validate-changes). In the pull request, say what changed, what you actually tested and what remains unverified. Include before and after images for visual changes.

Keep local credentials, generated native projects and signing files out of the diff. The [app license](LICENSE) and [Social SDK license](packages/boop-social/LICENSE) are separate.
