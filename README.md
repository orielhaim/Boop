<h1 align="center">
  <a href="https://boop.orielhaim.com"><img src="screenshots/boop.png" alt="Boop — Mind your own business." width="100%"></a>
</h1>
<p align="center">
  <strong>A private, open-source messenger for chats, groups and calls.</strong><br>
  No phone number. No email. No sign-up.
</p>
<p align="center">
  <a href="#try-boop">Android closed beta</a> ·
  <a href="https://boop.orielhaim.com">Website</a> ·
  <a href="https://boop.orielhaim.com/privacy">Privacy</a> ·
  <a href="#under-the-hood">How it works</a> ·
  <a href="CONTRIBUTING.md">Contribute</a>
</p>

You meet someone at a gig. They ask for the photos. Somehow, this has become a reason to give a stranger your phone number.

With Boop, show them your QR code. They scan it. Now you can send the photos, start a group for the next gig or call to work out where everyone went.

## Screenshots

<p align="center">
  <a href="screenshots/android/chat.png"><img width="24%" src="screenshots/android/chat.png" alt="Noa sends Maya a photo of Miso packed in a suitcase"></a>
  <a href="screenshots/android/group-poll.png"><img width="24%" src="screenshots/android/group-poll.png" alt="Five friends vote on where to meet for coffee"></a>
  <a href="screenshots/android/open-later.png"><img width="24%" src="screenshots/android/open-later.png" alt="A surprise for Nia stays locked until midnight"></a>
  <a href="screenshots/android/call.png"><img width="24%" src="screenshots/android/call.png" alt="A voice call with Maya, with the camera off"></a>
</p>

Captured on Android with fictional conversations and simulated calls. [See both sides of the chat, dark mode and Hebrew →](screenshots/README.md)

## Try Boop

**Boop is in closed testing on Google Play for Android 14 and up.** If you have an invitation, open its opt-in link with the Google account that was invited. There’s no public download yet. You can [build the Android app from source](DEVELOPMENT.md#run-on-android). The project also targets iOS 18+, but there’s no public iOS download yet.

1. Tap **Create Account** and choose a public name. A nickname works. Your phone creates a local identity. There’s no account to register with Boop. **Sign In** lets you bring an existing Nostr key or encrypted key backup.
2. Finish setup. Tap your avatar in the dock and choose **Show my QR code**. Your friend can scan it from **Chats → New conversation**, or paste your public address.
3. Open **Settings → Identity keys** and back up your identity key. **Messaging backup** is separate. Your key restores your address, but chat history depends on a linked device or an available messaging backup. I can’t recover a lost key or passphrase.

Try holding **Send** on a text and choosing **Open Later**. The message goes out locked. Boop checks whether it can open when you visit the conversation. Useful for a birthday at midnight, especially if you plan to be asleep.

## What stays private

- **Chats and groups** use end-to-end encryption. Send photos, files and voice notes, reply, react or run a poll. Other people in the conversation can see your vote. Received attachments wait for you to tap **Download**.
- **Transcription and translation** run on your phone. Read a saved voice note on a noisy train or translate a message in the chat. Available languages depend on your device and downloaded models.
- **Calls** connect up to six people directly. You decide when to share video. Peers can learn your IP address. Some networks block direct connections.
- **Your profile is public.** Your address, published name and bio can travel beyond Boop. Social is off by default. If you enable it, anyone can see your public posts and the reports you publish.
- **You choose who gets through.** Anyone can call or message you at first. In **Settings → Privacy & security**, [limit calls to contacts or review first messages](screenshots/android/privacy.png). You’ll also find link previews and App Lock there.

This is beta software. There’s no remote push service, so don’t rely on a closed app to ring or alert you. Keep Boop open if you’re expecting a call.

## Under the hood

Your identity is a Nostr key pair. [MarmotKit](modules/boop-marmot/MDK.md) manages devices, group membership and Messaging Layer Security (MLS). I run Boopy, the default Nostr relay at `wss://boopy.orielhaim.com`. You can change relays in **Settings → Connections**.

Relays can store encrypted events and observe connection metadata. Encrypted attachments go to media servers. [Call setup](src/core/calling/signaling-service.ts) uses encrypted signaling, and WebRTC carries the audio and video between peers. The [privacy policy](website/content/docs/privacy.mdx) explains what each service can see and what deletion can and can’t do.

## Help make it better

Found something odd? [Tell me how to reproduce it](https://github.com/orielhaim/Boop/issues/new/choose), using demo data. Send [security reports privately](SECURITY.md).

[Contributing](CONTRIBUTING.md) · [Development](DEVELOPMENT.md) · [Design system](DESIGN-SYSTEM.md) · [GPL-3.0](LICENSE) · [Third-party notices](THIRD-PARTY-NOTICES.md)

The [Boop Social SDK](packages/boop-social/README.md) source has its own [Apache 2.0 license](packages/boop-social/LICENSE).

The name? I'm terrible at naming things, so Boop was just the first word that came to mind. It stuck.

If Boop sounds like something you’d use, a star helps other people find it.
